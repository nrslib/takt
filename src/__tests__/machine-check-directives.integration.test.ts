import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineCheckEvidence, ResolvedMachineCheck } from '../core/models/index.js';
import { InstructionBuilder } from '../core/workflow/instruction/InstructionBuilder.js';
import { ReportInstructionBuilder } from '../core/workflow/instruction/ReportInstructionBuilder.js';
import {
  readMachineCheckEvidenceHistory,
  reserveMachineCheckAttempt,
  writeMachineCheckEvidence,
} from '../core/workflow/machine-checks/evidence.js';
import { resolveRefToContent, resolveRefToContentWithSource, type FacetResolutionContext } from '../infra/config/loaders/resource-resolver.js';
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

function context(lang: 'en' | 'ja', assertMachineCheckExists?: (uses: string) => void): FacetResolutionContext {
  return { projectDir, lang, ...(assertMachineCheckExists === undefined ? {} : { assertMachineCheckExists }) };
}

describe('machine check facet directives', () => {
  it.each(['en', 'ja'] as const)('%s: keeps the rule body and expands a known section directive', (lang) => {
    writeFacet('policies', 'Always review this rule.\n\n{{machine_check:custom/check}}\n');
    const assertKnown = vi.fn();

    const content = resolveRefToContent('review', undefined, projectDir, 'policies', context(lang, assertKnown));

    expect(content).toContain('Always review this rule.');
    expect(content).not.toContain('{{machine_check:');
    expect(content).toContain(lang === 'ja' ? '未実行' : 'NOT RUN');
    expect(content).toContain(lang === 'ja' ? '対象外構文' : 'unsupported syntax');
    expect(assertKnown).toHaveBeenCalledExactlyOnceWith('custom/check');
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
  previous_results: MachineCheckEvidence[];
}

function reviewerView(instruction: string): MachineCheckReviewView {
  const section = instruction.split('## Machine check results\n\n')[1]!;
  const jsonStart = section.indexOf('{');
  const nextHeading = section.indexOf('\n\n## ', jsonStart);
  return JSON.parse(section.slice(jsonStart, nextHeading)) as MachineCheckReviewView;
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
  const { resultPath, stdoutPath, stderrPath, summaryPath } = reserveMachineCheckAttempt({
    ...location, stepName, uses, artifactSequence, entrySequence,
  });
  const saved = writeMachineCheckEvidence({
    ...location,
    reservedStepName: stepName,
    evidence,
    executor: { type: 'builtin', check: 'redundant_optional_call' },
    cwd: projectDir,
    history: readMachineCheckEvidenceHistory(location),
  });
  expect(saved).toMatchObject({ status: evidence.status, resultPath, stdoutPath, stderrPath, summaryPath });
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
  it.each(['en', 'ja'] as const)('%s: passes structured evidence outside the facet body and marks missing results NOT RUN', (lang) => {
    writeFacet('policies', 'Rule body\n{{machine_check:custom/check}}\n');
    const facet = resolveRefToContentWithSource(
      'review', undefined, projectDir, 'policies', context(lang, vi.fn()),
    )!;
    const evidence = reviewerEvidence();
    const step = makeStep({ name: 'edit', policyContents: [facet] });
    const instructionContext = makeInstructionContext({
      language: lang,
      machineCheckEntrySequence: 1,
    });
    const withEvidence = new InstructionBuilder(step, {
      ...instructionContext,
      machineCheckEvidence: [evidence],
    }).build();
    const withoutEvidence = new InstructionBuilder(step, instructionContext).build();

    expect(facet.content).not.toContain(evidence.resultPath);
    const view = reviewerView(withEvidence);
    expect(view.current_results).toMatchObject([
      { check_id: 'custom/check', status: 'FAIL', latest_result: { resultPath: evidence.resultPath, findings: evidence.findings } },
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

  it('keeps unrelated previous-step evidence out of current results in both work and report instructions', () => {
    const previous = reviewerEvidence({ status: 'PASS', enforcement: 'required', findings: [] });
    const step = makeStep({
      name: 'review',
      outputContracts: [{ name: 'report.md', format: 'Findings' }],
    });
    const context = makeInstructionContext({ stepIteration: 1, machineCheckEntrySequence: 2, machineCheckEvidence: [previous] });

    const work = new InstructionBuilder(step, context).build();
    const report = new ReportInstructionBuilder(step, { ...context, reportDir: projectDir }).build();

    for (const view of [reviewerView(work), reviewerView(report)]) {
      expect(view.current_results).toEqual([]);
      expect(view.previous_results).toEqual([previous]);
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

  it('selects current NOT_APPLICABLE after re-entry without mixing in the previous PASS', () => {
    const previous = reviewerEvidence({ status: 'PASS', enforcement: 'required', findings: [] });
    const current = reviewerEvidence({
      status: 'NOT_APPLICABLE', enforcement: 'required', entrySequence: 2,
      attempt: 1, artifactSequence: 2, findings: [],
    });
    const step = makeStep({ name: 'edit', machineChecks: [resolvedReviewerCheck()] });

    const instruction = new InstructionBuilder(step, makeInstructionContext({
      stepIteration: 2,
      machineCheckEntrySequence: 2,
      machineCheckEvidence: [previous, current],
    })).build();

    const view = reviewerView(instruction);
    expect(view.current_results[0]?.status).toBe('NOT_APPLICABLE');
    expect(view.current_results[0]?.attempts).toEqual([current]);
    expect(view.current_results[0]?.latest_result).toEqual(current);
    expect(view.previous_results).toEqual([previous]);
  });
});
