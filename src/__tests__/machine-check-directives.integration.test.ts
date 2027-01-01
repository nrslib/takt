import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineCheckEvidence, ResolvedMachineCheck, WorkflowStep } from '../core/models/index.js';
import { InstructionBuilder } from '../core/workflow/instruction/InstructionBuilder.js';
import { ReportInstructionBuilder } from '../core/workflow/instruction/ReportInstructionBuilder.js';
import { MACHINE_CHECK_RESULTS_TAG } from '../core/workflow/machine-checks/review-results.js';
import {
  readMachineCheckEvidenceHistory,
  reserveMachineCheckAttempt,
  writeMachineCheckEvidence,
  writeMachineCheckInput,
} from '../core/workflow/machine-checks/evidence.js';
import { resolveRefListWithSource, resolveRefToContent, resolveRefToContentWithSource, type FacetResolutionContext } from '../infra/config/loaders/resource-resolver.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { findMachineCheckReviewResultsBlock, parseMachineCheckReviewResults } from './helpers/machine-check-review-results.js';
import { makeInstructionContext, makeStep } from './test-helpers.js';

const roots: string[] = [];
let projectDir: string;

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), 'takt-machine-check-directives-'));
  roots.push(projectDir);
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeFacet(facetType: 'policies' | 'output-contracts', content: string): void {
  const directory = join(projectDir, '.takt', 'facets', facetType);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'review.md'), content);
}

function context(lang: 'en' | 'ja', assertMachineCheckExists?: FacetResolutionContext['assertMachineCheckExists']): FacetResolutionContext {
  return { projectDir, lang, ...(assertMachineCheckExists === undefined ? {} : { assertMachineCheckExists }) };
}

describe('machine check facet directives', () => {
  it.each(['./review-file.md', 'file'])('expands a normal policy file referenced as %s without a loader context', (ref) => {
    const checkId = 'ai-antipattern/redundant-optional-call';
    const inline = 'Example {{machine_check:missing/check}}';
    writeFileSync(join(projectDir, 'review-file.md'), `Review the source.\n\n{{machine_check:${checkId}}}\n`);
    writeFacet('policies', '{{machine_check:missing/check}}\n');

    const workflow = normalizeWorkflowConfig({
      name: 'review-workflow',
      policies: { file: './review-file.md', inline },
      steps: [{ name: 'review', instruction: 'Review the source.', policy: [ref, 'inline', 'review'] }],
    }, projectDir);

    const [policy, inlinePolicy, bareRef] = workflow.steps[0]!.policyContents!;
    expect(policy?.machineCheckIds).toEqual([checkId]);
    expect(policy?.content).toContain('Review the source.');
    expect(policy?.content).not.toContain('{{machine_check:');
    expect(inlinePolicy).toMatchObject({ content: inline });
    expect(inlinePolicy?.machineCheckIds).toBeUndefined();
    expect(bareRef).toMatchObject({ content: 'review' });
  });

  it('rejects an unknown normal policy directive without a loader context', () => {
    writeFileSync(join(projectDir, 'review-file.md'), '{{machine_check:missing/check}}\n');

    expect(() => normalizeWorkflowConfig({
      name: 'review-workflow',
      steps: [{ name: 'review', instruction: 'Review the source.', policy: './review-file.md' }],
    }, projectDir)).toThrow(/Unknown machine check "missing\/check"/);
  });

  it('expands an inline facet pool policy directive without a workflow loader context', () => {
    const checkId = 'ai-antipattern/redundant-optional-call';
    const rule = 'Review the source.';
    writeFileSync(join(projectDir, 'review.md'), `${rule}\n\n{{machine_check:${checkId}}}\n`);

    const workflow = normalizeWorkflowConfig({
      name: 'review-workflow',
      facet_pools: {
        review: {
          candidates: [{ id: 'review', description: 'Review with machine checks', policy: './review.md' }],
        },
      },
      steps: [{ name: 'review', instruction: 'Review the source.', dynamic_facets: { pool: 'review' } }],
    }, projectDir);

    const policy = workflow.facetPools?.review?.candidates[0]?.resolvedPolicyContents[0];
    expect(policy?.machineCheckIds).toEqual([checkId]);
    expect(policy?.content).toContain(rule);
    expect(policy?.content).not.toContain('{{machine_check:');
  });

  it.each(['en', 'ja'] as const)('%s: keeps the rule body and records a known check reference', (lang) => {
    writeFacet('policies', 'Always review this rule.\n\n{{machine_check:custom/check}}\n');
    const assertKnown = vi.fn();

    const facet = resolveRefToContentWithSource('review', undefined, projectDir, 'policies', context(lang, assertKnown));

    expect(facet?.content).toContain('Always review this rule.');
    expect(facet?.content).not.toContain('{{machine_check:');
    expect(facet?.content).not.toContain('custom/check');
    expect(facet?.machineCheckIds).toEqual(['custom/check']);
    expect(assertKnown).toHaveBeenCalledExactlyOnceWith('custom/check');
  });

  it('keeps both check references when two policy bodies are identical', () => {
    const ids = ['custom/first', 'custom/second'];
    for (const [index, id] of ids.entries()) {
      writeFileSync(join(projectDir, `review-${index}.md`), `Review.\n{{machine_check:${id}}}\n`);
    }
    const policies = resolveRefListWithSource(
      ['./review-0.md', './review-1.md'], undefined, projectDir, 'policies', context('en', vi.fn()),
    );

    expect(policies).toEqual([expect.objectContaining({ machineCheckIds: ids })]);
  });

  it('rejects an unknown check ID at facet resolution', () => {
    writeFacet('policies', '{{machine_check:missing/check}}\n');

    expect(() => resolveRefToContent('review', undefined, projectDir, 'policies', context('en', (uses) => {
      throw new Error(`Unknown machine check "${uses}"`);
    }))).toThrow('Unknown machine check');
  });

  it('rejects a directive embedded in prose instead of its own section line', () => {
    writeFacet('policies', 'Review {{machine_check:custom/check}} normally.\n');

    expect(() => resolveRefToContent('review', undefined, projectDir, 'policies', context('en', vi.fn())))
      .toThrow('on their own line');
  });

  it('preserves inline policy examples and non-policy report pseudo-directives', () => {
    const inline = resolveRefToContent(
      'review',
      { review: 'Example {{machine_check:custom/check}}' },
      projectDir,
      'policies',
      context('en'),
    );
    writeFacet('output-contracts', 'Example {{machine_check:custom/check}}');
    const report = resolveRefToContent('review', undefined, projectDir, 'output-contracts', context('en'));

    expect(inline).toBe('Example {{machine_check:custom/check}}');
    expect(report).toBe('Example {{machine_check:custom/check}}');
  });
});

interface MachineCheckReviewView {
  current_results: Array<{
    check_id: string;
    status: string;
    attempts: MachineCheckEvidence[];
    latest_result?: MachineCheckEvidence;
  }>;
  upstream_results?: MachineCheckReviewView['current_results'];
  previous_results: MachineCheckEvidence[];
}

function reviewerView(instruction: string): MachineCheckReviewView {
  const view = parseMachineCheckReviewResults(instruction);
  if (typeof view !== 'object' || view === null) throw new Error('Expected machine check results object');
  if (!('current_results' in view) || !Array.isArray(view.current_results)) {
    throw new Error('Expected current_results array');
  }
  if (!('previous_results' in view) || !Array.isArray(view.previous_results)) {
    throw new Error('Expected previous_results array');
  }
  return view as MachineCheckReviewView;
}

function reviewerEvidence(overrides: Partial<MachineCheckEvidence> = {}): MachineCheckEvidence {
  const evidence: MachineCheckEvidence = {
    uses: 'custom/check',
    stepName: 'edit',
    entrySequence: 1,
    enforcement: 'advisory',
    onExhausted: 'abort',
    status: 'FAIL',
    attempt: 1,
    artifactSequence: 1,
    maxAttempts: 3,
    exhausted: false,
    continuedAfterExhaustion: false,
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
    findings: [{ message: 'still failing' }],
    ...overrides,
  };
  const location = { projectRoot: projectDir, runRoot: join(projectDir, '.takt', 'runs', 'run') };
  const { stepName, uses, artifactSequence, entrySequence } = evidence;
  const reservation = { ...location, stepName, uses, artifactSequence, entrySequence };
  const { resultPath, stdoutPath, stderrPath, summaryPath } = reserveMachineCheckAttempt(reservation);
  const { inputPath } = writeMachineCheckInput({
    ...reservation, repositoryRoot: projectDir, changedFiles: ['src/input.ts'],
  });
  const saved = writeMachineCheckEvidence({
    ...location,
    reservedStepName: stepName,
    evidence: { ...evidence, inputPath },
    executor: { type: 'builtin', check: 'redundant_optional_call' },
    cwd: projectDir,
    history: readMachineCheckEvidenceHistory(location),
  });
  expect(saved).toMatchObject({ status: evidence.status, inputPath, resultPath, stdoutPath, stderrPath, summaryPath });
  return saved;
}

function resolvedReviewerCheck(): ResolvedMachineCheck {
  return {
    uses: 'custom/check',
    enforcement: 'required',
    maxAttempts: 3,
    onExhausted: 'abort',
    definition: {
      name: 'custom/check',
      source: 'project',
      sourcePath: join(projectDir, '.takt', 'checks', 'custom', 'check.yaml'),
      executor: { type: 'builtin', check: 'redundant_optional_call' },
      applicability: {},
      defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 3, onExhausted: 'abort' },
    },
  };
}

describe('machine check reviewer results', () => {
  const resultsBlock = (json: string) => `<${MACHINE_CHECK_RESULTS_TAG}>\n${json}\n</${MACHINE_CHECK_RESULTS_TAG}>`;
  const reviewRequest = 'Review the changes.';
  const taskWithResultsBlock = `${reviewRequest}\n\n## Machine check results\n\n`
    + resultsBlock('{"current_results":[],"previous_results":[]}');

  it.each(['work', 'work with {task}', 'report'] as const)('reads the generated %s results when the user request contains a results block', (phase) => {
    const check = resolvedReviewerCheck();
    const step = makeStep({
      name: 'review',
      instruction: phase === 'work with {task}' ? 'Review the source.\n\n{task}' : 'Review the source.',
      machineChecks: [check],
      outputContracts: [{ name: 'review.md', format: 'Findings' }],
    });
    const instructionContext = makeInstructionContext({ task: taskWithResultsBlock, machineCheckEntrySequence: 1 });
    const prompt = phase === 'report'
      ? new ReportInstructionBuilder(step, { ...instructionContext, reportDir: projectDir }).build()
      : new InstructionBuilder(step, instructionContext).build();

    expect(prompt).toContain(reviewRequest);
    expect(reviewerView(prompt).current_results).toEqual([
      { check_id: check.uses, status: 'NOT_RUN', attempts: [] },
    ]);
  });

  it.each(['work', 'report'] as const)('rejects a %s results block supplied only by the user request', (phase) => {
    const step = makeStep({
      name: 'review',
      instruction: 'Review the source.',
      outputContracts: [{ name: 'review.md', format: 'Findings' }],
    });
    const instructionContext = makeInstructionContext({ task: taskWithResultsBlock, machineCheckEntrySequence: 1 });
    const prompt = phase === 'work'
      ? new InstructionBuilder(step, instructionContext).build()
      : new ReportInstructionBuilder(step, { ...instructionContext, reportDir: projectDir }).build();

    expect(() => reviewerView(prompt)).toThrow('Missing machine check results block');
  });

  it.each([
    { json: '{"previous_results":[]}', field: 'current_results' },
    { json: '{"current_results":[]}', field: 'previous_results' },
    { json: '{"current_results":{},"previous_results":[]}', field: 'current_results' },
    { json: '{"current_results":[],"previous_results":null}', field: 'previous_results' },
  ])('rejects invalid $field in $json', ({ json, field }) => {
    expect(() => reviewerView(resultsBlock(json))).toThrow(field);
  });

  it.each([0, 2])('reads only the results object with JSON indentation %i', (indent) => {
    const expected: MachineCheckReviewView = {
      current_results: [{ check_id: 'custom/check', status: 'NOT_RUN', attempts: [] }],
      previous_results: [reviewerEvidence({ reason: 'Unexpected "}" after C:\\temp\\' })],
    };
    const instruction = [
      '## Context',
      '{"other":"context"}',
      '## Machine check results',
      'Use the structured results.',
      resultsBlock(JSON.stringify(expected, null, indent)),
      'Use {example} as a placeholder in the report.',
      '## Output',
      '{"other":"output"}',
    ].join('\n\n');

    expect(reviewerView(instruction)).toEqual(expected);
  });

  it.each([
    { lang: 'en', placement: 'as rendered' },
    { lang: 'ja', placement: 'as rendered' },
    { lang: 'en', placement: 'after the policy' },
    { lang: 'ja', placement: 'after the policy' },
  ] as const)('$lang: isolates evidence $placement and marks missing results NOT RUN', ({ lang, placement }) => {
    writeFacet('policies', 'Rule body\n{{machine_check:custom/check}}\nEnd of fixture policy.\n');
    const facet = resolveRefToContentWithSource(
      'review', undefined, projectDir, 'policies', context(lang, vi.fn()),
    )!;
    const evidence = reviewerEvidence();
    const step = makeStep({ name: 'edit', instruction: 'Review the fixture.', policyContents: [facet] });
    const instructionContext = makeInstructionContext({
      language: lang,
      machineCheckEntrySequence: 1,
    });
    const rendered = new InstructionBuilder(step, {
      ...instructionContext,
      machineCheckEvidence: [evidence],
    }).build();
    const results = findMachineCheckReviewResultsBlock(rendered);
    if (results === undefined) throw new Error('Expected the rendered results block');
    const withEvidence = placement === 'after the policy'
      ? `${rendered.replace(results.text, '').trimEnd()}\n\n${results.text}`
      : rendered;
    const withoutEvidence = new InstructionBuilder(step, instructionContext).build();

    const promptOutsideResults = withEvidence.replace(results.text, '');
    const { inputPath, resultPath, stdoutPath, stderrPath, summaryPath } = evidence;
    for (const [name, path] of Object.entries({ inputPath, resultPath, stdoutPath, stderrPath, summaryPath })) {
      if (path === undefined) throw new Error(`Expected a saved machine check ${name}`);
      expect(promptOutsideResults, name).not.toContain(path);
      expect(promptOutsideResults, name).not.toContain(JSON.stringify(path).slice(1, -1));
    }
    expect(promptOutsideResults).not.toMatch(/"(?:resultPath|findings)"\s*:/i);
    for (const finding of evidence.findings) expect(promptOutsideResults).not.toContain(finding.message);
    const view = reviewerView(withEvidence);
    expect(view.current_results).toMatchObject([
      {
        check_id: 'custom/check', status: 'FAIL', latest_result: {
          inputPath, resultPath, findings: evidence.findings, stdoutPath, stderrPath, summaryPath,
        },
      },
    ]);
    expect(view.previous_results).toEqual([]);
    expect(reviewerView(withoutEvidence).current_results).toMatchObject([
      { check_id: 'custom/check', status: 'NOT_RUN', attempts: [] },
    ]);
  });

  it('creates a check-specific NOT_RUN result from a directive when no check has ever run', () => {
    writeFacet('policies', 'Rule body\n{{machine_check:custom/check}}\n');
    const facet = resolveRefToContentWithSource(
      'review', undefined, projectDir, 'policies', context('en', vi.fn()),
    )!;
    const step = makeStep({ name: 'review', policyContents: [facet] });

    const instruction = new InstructionBuilder(step, makeInstructionContext({ stepIteration: 1, machineCheckEntrySequence: 1 })).build();

    expect(reviewerView(instruction).current_results).toEqual([
      expect.objectContaining({ check_id: 'custom/check', status: 'NOT_RUN', attempts: [] }),
    ]);
  });

  it('reports the empty catch check as not run without attaching detector guidance', () => {
    const checkId = 'ai-antipattern/empty-catch';
    writeFileSync(join(projectDir, 'review.md'), `{{machine_check:${checkId}}}\n`);
    const workflow = normalizeWorkflowConfig({
      name: 'review-workflow',
      steps: [{ name: 'review', edit: false, instruction: 'Review the source.', policy: './review.md' }],
    }, projectDir);

    const instruction = new InstructionBuilder(
      workflow.steps[0]!, makeInstructionContext({ stepIteration: 1, machineCheckEntrySequence: 1 }),
    ).build();

    const evidence = reviewerView(instruction);
    expect(evidence.current_results).toMatchObject([{ check_id: checkId, status: 'NOT_RUN', attempts: [] }]);
    expect(evidence).not.toHaveProperty('upstream_results');
    const guidanceIds = [...instruction.matchAll(/^### [^\r\n]+ \((?:upstream_results|current_results|policy_reference)\): ([^\r\n]+)\r?$/gm)]
      .map(([, id]) => id);
    expect(guidanceIds).not.toContain(checkId);
  });

  it('uses the Phase 1 effective policy directives in the report built from the original step', () => {
    const fixedId = 'custom/fixed';
    const selectedId = 'custom/check';
    const selectedAlias = `~${'A'.repeat(64)}`;
    const step = makeStep({
      name: 'edit',
      policyContents: [{ content: 'Fixed rule', machineCheckIds: [fixedId] }],
      outputContracts: [{ name: 'report.md', format: 'Findings' }],
    });
    const instructionContext = makeInstructionContext({
      machineCheckEntrySequence: 1,
      machineCheckDisplayId: (id) => id === selectedId ? selectedAlias : id,
    });
    const work = new InstructionBuilder(step, {
      ...instructionContext,
      policyContents: [...step.policyContents!, { content: 'Selected rule', machineCheckIds: [selectedId] }],
    }).prepare();
    expect(reviewerView(work.text).current_results).toEqual([
      { check_id: fixedId, status: 'NOT_RUN', attempts: [] },
      { check_id: selectedAlias, status: 'NOT_RUN', attempts: [] },
    ]);

    const report = new ReportInstructionBuilder(step, {
      ...instructionContext,
      reportDir: projectDir,
      reportInputs: work.reportInputs,
      machineCheckEvidence: [reviewerEvidence(), reviewerEvidence({ uses: 'custom/unrelated' })],
    }).build();

    expect(reviewerView(report).current_results).toEqual([
      { check_id: fixedId, status: 'NOT_RUN', attempts: [] },
      expect.objectContaining({
        check_id: selectedAlias,
        status: 'FAIL',
        latest_result: expect.objectContaining({ uses: selectedAlias, status: 'FAIL' }),
      }),
    ]);
  });

  it.each<WorkflowStep>([
    makeStep({ name: 'implement', edit: true, outputContracts: [{ name: 'report.md', format: 'Changes' }] }),
    makeStep({ name: 'review', edit: false, outputContracts: [{ name: 'report.md', format: 'Findings' }] }),
    { kind: 'system', name: 'system', personaDisplayName: 'system', instruction: '' },
    { kind: 'workflow_call', name: 'call', call: 'child', personaDisplayName: 'call', instruction: '' },
  ])(
    'omits the machine-check section from unrelated $name prompts even after a check has run',
    (step) => {
      const previous = reviewerEvidence({ status: 'PASS', enforcement: 'required', findings: [] });
      const context = makeInstructionContext({ stepIteration: 1, machineCheckEntrySequence: 2, machineCheckEvidence: [previous] });

      const prompts = [new InstructionBuilder(step, context).build()];
      if (step.outputContracts !== undefined) {
        prompts.push(new ReportInstructionBuilder(step, { ...context, reportDir: projectDir }).build());
      }

      for (const prompt of prompts) {
        expect(findMachineCheckReviewResultsBlock(prompt)).toBeUndefined();
        expect(prompt).not.toContain(previous.resultPath);
      }
    },
  );

  it.each([false, true])('hands off the newest earlier occurrence of the policy check with binding=%s', (bound) => {
    const previous = reviewerEvidence({ status: 'PASS', enforcement: 'required', findings: [] });
    const failed = reviewerEvidence({ entrySequence: 2, artifactSequence: 2, enforcement: 'required' });
    const latest = reviewerEvidence({
      entrySequence: 2, attempt: 2, artifactSequence: 3, enforcement: 'required', status: 'PASS', findings: [],
    });
    const unrelated = reviewerEvidence({ uses: 'custom/unrelated', stepName: 'setup', entrySequence: 3 });
    const later = reviewerEvidence({ entrySequence: 5, artifactSequence: 4 });
    writeFacet('policies', '{{machine_check:custom/check}}\n');
    const facet = resolveRefToContentWithSource(
      'review', undefined, projectDir, 'policies', context('en', vi.fn()),
    )!;
    const step = makeStep({
      name: 'review',
      policyContents: [facet],
      ...(bound ? { machineChecks: [resolvedReviewerCheck()] } : {}),
      outputContracts: [{ name: 'report.md', format: 'Findings' }],
    });
    const earlierEvidence = [previous, failed, latest, unrelated, later];
    const instructionContext = makeInstructionContext({
      stepIteration: 1, machineCheckEntrySequence: 4,
      machineCheckEvidence: earlierEvidence,
    });

    const work = new InstructionBuilder(step, instructionContext).build();
    const current = bound
      ? reviewerEvidence({ stepName: step.name, entrySequence: 4, enforcement: 'required' })
      : undefined;
    const report = new ReportInstructionBuilder(step, {
      ...instructionContext,
      machineCheckEvidence: current === undefined ? earlierEvidence : [...earlierEvidence, current],
      reportDir: projectDir,
    }).build();

    const workView = reviewerView(work);
    const reportView = reviewerView(report);
    expect(workView.current_results).toEqual([{ check_id: 'custom/check', status: 'NOT_RUN', attempts: [] }]);
    expect(reportView.current_results).toEqual(current === undefined ? workView.current_results : [{
      check_id: 'custom/check', status: 'FAIL', attempts: [current], latest_result: current,
    }]);
    for (const view of [workView, reportView]) {
      expect(view.upstream_results).toEqual([{
        check_id: 'custom/check', status: 'PASS', attempts: [failed, latest], latest_result: latest,
      }]);
      expect(view.previous_results).toEqual([previous]);
    }
  });

  it.each(['en', 'ja'] as const)('%s: renders Phase 1 and Phase 2 machine check results only for a relevant check', (lang) => {
    const reviewRule = lang === 'ja' ? '境界条件を確認する' : 'Review the boundary conditions';
    writeFacet('policies', `${reviewRule}\n\n{{machine_check:custom/check}}\n`);
    const facet = resolveRefToContentWithSource(
      'review', undefined, projectDir, 'policies', context(lang, vi.fn()),
    )!;
    const reportFormat = lang === 'ja' ? 'レビューの所見' : 'Review findings';
    const stepOptions = {
      name: 'review',
      outputContracts: [{ name: 'report.md', format: reportFormat }],
    };
    const upstream = reviewerEvidence();
    const unrelatedFinding = 'Unrelated setup check found a stale cache';
    const unrelatedReason = 'Unrelated setup check skipped the warmup directory';
    const unrelated = reviewerEvidence({
      uses: 'custom/unrelated', findings: [{ message: unrelatedFinding }],
      reason: unrelatedReason,
    });
    const instructionContext = makeInstructionContext({
      language: lang, machineCheckEntrySequence: 2, machineCheckEvidence: [upstream, unrelated], reportDir: projectDir,
    });
    const relevant = makeStep({ ...stepOptions, policyContents: [facet] });
    const ordinary = makeStep({ ...stepOptions, policyContents: [{ content: reviewRule }] });

    const work = new InstructionBuilder(relevant, instructionContext).build();
    const report = new ReportInstructionBuilder(relevant, { ...instructionContext, reportDir: projectDir }).build();
    const ordinaryWork = new InstructionBuilder(ordinary, instructionContext).build();
    const ordinaryReport = new ReportInstructionBuilder(ordinary, { ...instructionContext, reportDir: projectDir }).build();
    const evidenceReferences = {
      stepName: upstream.stepName,
      inputPath: upstream.inputPath,
      resultPath: upstream.resultPath,
      stdoutPath: upstream.stdoutPath,
      stderrPath: upstream.stderrPath,
      summaryPath: upstream.summaryPath,
      findings: upstream.findings,
    };
    for (const prompt of [work, report]) {
      const view = reviewerView(prompt);
      expect(view.current_results).toEqual([{ check_id: 'custom/check', status: 'NOT_RUN', attempts: [] }]);
      expect(view.upstream_results).toMatchObject([{
        check_id: 'custom/check', status: 'FAIL', attempts: [evidenceReferences], latest_result: evidenceReferences,
      }]);
      expect(view.previous_results).toEqual([]);
    }

    for (const prompt of [work, ordinaryWork]) expect(prompt).toContain(reviewRule);
    for (const prompt of [report, ordinaryReport]) expect(prompt).toContain(reportFormat);
    const unrelatedReferences = [
      unrelated.uses, unrelated.inputPath!, unrelated.resultPath!, unrelated.stdoutPath!, unrelated.stderrPath!,
      unrelatedFinding, unrelatedReason,
    ];
    for (const [output, prompt] of Object.entries({ work, report, ordinaryWork, ordinaryReport })) {
      const results = findMachineCheckReviewResultsBlock(prompt);
      const sections = results === undefined
        ? { supplemental: prompt }
        : { results: results.text, supplemental: prompt.replace(results.text, '') };
      for (const [section, text] of Object.entries(sections)) {
        const location = `${output} ${section}`;
        const jsonStrings = Array.from(
          text.matchAll(/"(?:[^"\\\p{Cc}]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/gu),
          ([literal]) => JSON.parse(literal) as string,
        );
        const references = section === 'supplemental'
          ? [...unrelatedReferences, upstream.summaryPath!]
          : unrelatedReferences;
        for (const reference of references) {
          expect(text, location).not.toContain(reference);
          expect(text, location).not.toContain(JSON.stringify(reference).slice(1, -1));
          expect(jsonStrings.find((value) => value.includes(reference)), location).toBeUndefined();
        }
      }
    }
    for (const prompt of [ordinaryWork, ordinaryReport]) {
      expect(findMachineCheckReviewResultsBlock(prompt)).toBeUndefined();
      expect(prompt).not.toMatch(/\b(?:current_results|upstream_results|previous_results|NOT_RUN)\b/);
    }
  });

  it('keeps every required retry in the current entry and selects only its latest result', () => {
    const failed = reviewerEvidence({ enforcement: 'required', status: 'FAIL' });
    const passed = reviewerEvidence({
      enforcement: 'required', status: 'PASS', attempt: 2, artifactSequence: 2, findings: [],
    });
    const step = makeStep({ name: 'edit', machineChecks: [resolvedReviewerCheck()] });

    const instruction = new InstructionBuilder(step, makeInstructionContext({
      stepIteration: 1,
      machineCheckEntrySequence: 1,
      machineCheckEvidence: [failed, passed],
    })).build();

    const view = reviewerView(instruction);
    expect(view.current_results).toEqual([{
      check_id: 'custom/check',
      status: 'PASS',
      attempts: [failed, passed],
      latest_result: passed,
    }]);
    expect(view.previous_results).toEqual([]);
    expect([failed, passed].map(({ resultPath }) => basename(dirname(resultPath!)))).toEqual(['001', '002']);
  });

  it('bounds earlier attempts in the prompt while keeping all current and latest upstream attempts', () => {
    const beforeUpstream = Array.from({ length: 40 }, (_, index) => reviewerEvidence({
      entrySequence: index + 1, artifactSequence: index + 1,
    }));
    const upstreamFailure = reviewerEvidence({ enforcement: 'required', entrySequence: 41, artifactSequence: 41 });
    const upstreamPass = reviewerEvidence({
      enforcement: 'required', entrySequence: 41, attempt: 2, artifactSequence: 42, status: 'PASS', findings: [],
    });
    const currentFailure = reviewerEvidence({ enforcement: 'required', entrySequence: 42, artifactSequence: 43 });
    const currentPass = reviewerEvidence({
      enforcement: 'required', entrySequence: 42, attempt: 2, artifactSequence: 44, status: 'PASS', findings: [],
    });
    const step = makeStep({
      name: 'edit',
      machineChecks: [resolvedReviewerCheck()],
      policyContents: [{ content: 'Review the source.', machineCheckIds: [currentPass.uses] }],
    });

    const instruction = new InstructionBuilder(step, makeInstructionContext({
      machineCheckEntrySequence: 42,
      machineCheckEvidence: [...beforeUpstream, upstreamFailure, upstreamPass, currentFailure, currentPass],
    })).build();

    const view = reviewerView(instruction);
    expect(view.previous_results).toEqual(beforeUpstream.slice(20));
    expect(view.current_results).toEqual([
      { check_id: currentPass.uses, status: 'PASS', attempts: [currentFailure, currentPass], latest_result: currentPass },
    ]);
    expect(view.upstream_results).toEqual([
      { check_id: upstreamPass.uses, status: 'PASS', attempts: [upstreamFailure, upstreamPass], latest_result: upstreamPass },
    ]);
  });

  it('selects current NOT_APPLICABLE after re-entry without mixing in the previous PASS', () => {
    const previous = reviewerEvidence({ status: 'PASS', enforcement: 'required', findings: [] });
    const current = reviewerEvidence({
      status: 'NOT_APPLICABLE', enforcement: 'required', entrySequence: 2,
      attempt: 1, artifactSequence: 2, findings: [],
    });
    const step = makeStep({ name: 'edit', machineChecks: [resolvedReviewerCheck()] });
    const context = makeInstructionContext({
      stepIteration: 2,
      machineCheckEntrySequence: 2,
    });

    const before = new InstructionBuilder(step, { ...context, machineCheckEvidence: [previous] }).build();
    const instruction = new InstructionBuilder(step, { ...context, machineCheckEvidence: [previous, current] }).build();

    expect(reviewerView(before).current_results).toEqual([{ check_id: 'custom/check', status: 'NOT_RUN', attempts: [] }]);
    expect(reviewerView(before).upstream_results).toBeUndefined();
    const view = reviewerView(instruction);
    expect(view.current_results).toEqual([{
      check_id: 'custom/check', status: 'NOT_APPLICABLE', attempts: [current], latest_result: current,
    }]);
    expect(view.previous_results).toEqual([previous]);
  });
});
