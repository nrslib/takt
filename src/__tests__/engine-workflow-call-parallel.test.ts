import { writePhaseReportFixture } from './helpers/phase-report-fixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

vi.mock('../core/workflow/evaluation/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/workflow/evaluation/index.js')>();
  const { MockRuleEvaluator } = await import('./rule-evaluator-test-double.js');
  return {
    ...actual,
    RuleEvaluator: MockRuleEvaluator,
  };
});

vi.mock('../core/workflow/phase-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/workflow/phase-runner.js')>()),
  runReportPhase: vi.fn(),
  runStatusJudgmentPhase: vi.fn(),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  generateReportDir: vi.fn().mockReturnValue('test-report-dir'),
}));

import { WorkflowEngine } from '../core/workflow/index.js';
import { runAgent } from '../agents/runner.js';
import { ReportPhaseGenerationError, runReportPhase } from '../core/workflow/phase-runner.js';
import {
  invalidateAllResolvedConfigCache,
  invalidateGlobalConfigCache,
} from '../infra/config/index.js';
import { getWorkflowReference } from '../core/workflow/workflow-reference.js';
import { buildWorkflowCallSiteIdentity } from '../core/workflow/workflow-call-site-identity.js';
import { buildScopedStepIterationIdentity } from '../core/workflow/step-iteration-identity.js';
import {
  buildWorkflowCallNamespaceSegment,
} from '../core/workflow/workflow-call-namespace.js';
import {
  applyDefaultMocks,
  cleanupWorkflowEngine,
  createTestTmpDir,
  makeRule,
  makeResponse,
  mockRuleEvaluationSequence,
  mockRunAgentSequence,
} from './engine-test-helpers.js';
import { mockRuleEvaluation } from './rule-evaluator-test-double.js';
import type {
  WorkflowConfig,
} from '../core/models/index.js';
import { resetAnalyticsWriter } from '../features/analytics/writer.js';

import {
  createParentWorkflow,
  createWorkflowCallOptions,
  loadWorkflowOrThrow,
  writeWorkflow,
} from './helpers/engine-workflow-call-shared.js';

function expectedWorkflowCallNamespace(
  parentConfig: WorkflowConfig,
  stepName: string,
  occurrence: number,
  childConfig: WorkflowConfig,
): string[] {
  const runPathSegment = buildWorkflowCallSiteIdentity({
    stack: [{
      workflow: parentConfig.name,
      workflow_ref: getWorkflowReference(parentConfig),
      step: stepName,
      kind: 'workflow_call',
      occurrence,
    }],
    childWorkflow: childConfig,
  }).runPathSegment;
  return ['subworkflows', runPathSegment];
}

describe('WorkflowEngine workflow_call parallel execution', () => {
  let tmpDir: string;
  let cleanupDirs: string[];
  let engine: WorkflowEngine | null = null;
  const originalTaktConfigDir = process.env.TAKT_CONFIG_DIR;

  beforeEach(() => {
    vi.resetAllMocks();
    applyDefaultMocks();
    tmpDir = createTestTmpDir();
    execFileSync('git', ['init', '--quiet'], { cwd: tmpDir });
    execFileSync('git', [
      '-c', 'user.email=test@example.com',
      '-c', 'user.name=Test',
      'commit', '--quiet', '--allow-empty', '-m', 'baseline',
    ], { cwd: tmpDir });
    cleanupDirs = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalTaktConfigDir === undefined) {
      delete process.env.TAKT_CONFIG_DIR;
    } else {
      process.env.TAKT_CONFIG_DIR = originalTaktConfigDir;
    }
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
    resetAnalyticsWriter();
    if (engine) {
      cleanupWorkflowEngine(engine);
      engine = null;
    }
    for (const dir of cleanupDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parallel 内 workflow_call は child workflow 実行結果を親 parallel 集約へ渡す', async () => {
    writeWorkflow(tmpDir, 'shared/review.yaml', `name: shared/review
subworkflow:
  callable: true
initial_step: child-review
steps:
  - name: child-review
    persona: child-reviewer
    instruction: "Review through child workflow"
    rules:
      - condition: done
        next: COMPLETE
`);

    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'reviewers',
      max_steps: 3,
      steps: [
        {
          name: 'reviewers',
          instruction: 'Run reviewers',
          parallel: [
            {
              name: 'delegate-review',
              kind: 'workflow_call',
              call: 'shared/review',
              rules: [
                { condition: 'COMPLETE', next: 'COMPLETE' },
                { condition: 'ABORT', next: 'ABORT' },
              ],
            },
            {
              name: 'local-review',
              persona: 'local-reviewer',
              instruction: 'Review locally',
              rules: [
                { condition: 'COMPLETE', next: 'COMPLETE' },
              ],
            },
          ],
          rules: [
            { condition: 'all("COMPLETE")', next: 'COMPLETE' },
          ],
        },
      ],
    });
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: prompt,
      });
      if (persona === 'child-reviewer') {
        return makeResponse({ persona, content: 'Child review complete' });
      }
      if (persona === 'local-reviewer') {
        return makeResponse({ persona, content: 'Local review complete' });
      }
      throw new Error(`Unexpected persona: ${String(persona)}`);
    });
    mockRuleEvaluationSequence([
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'aggregate' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Run delegated parallel review', createWorkflowCallOptions(tmpDir));

    const state = await engine.run();
    const delegatedOutput = state.stepOutputs.get('delegate-review');
    const parentOutput = state.stepOutputs.get('reviewers');

    expect(state.status).toBe('completed');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    expect(delegatedOutput?.content).toBe('Child review complete');
    expect(parentOutput?.content).toContain('Child review complete');
    expect(parentOutput?.content).toContain('Local review complete');
  });

  it('supplies completed remediation reports to follow-up parallel reviewers only', async () => {
    writeWorkflow(tmpDir, 'shared/remediation.yaml', `name: shared/remediation
subworkflow:
  callable: true
initial_step: fix
steps:
  - name: fix
    persona: fixer
    instruction: "Fix findings"
    output_contracts:
      report:
        - name: fix-plan.md
          format: "Repair plan"
        - name: fix-report.md
          format: "Repair result"
    rules:
      - condition: done
        next: COMPLETE
`);
    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'initial-reviewers',
      max_steps: 8,
      steps: [{
        name: 'initial-reviewers',
        instruction: 'Initial review',
        parallel: [{
          name: 'initial-review',
          persona: 'initial-reviewer',
          instruction: 'Review initially',
          rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
        }],
        rules: [{ condition: 'all("COMPLETE")', next: 'remediation' }],
      }, {
        name: 'remediation',
        kind: 'workflow_call',
        call: 'shared/remediation',
        rules: [{ condition: 'COMPLETE', next: 'reviewers' }],
      }, {
        name: 'reviewers',
        instruction: 'Follow-up review',
        input_reports: { from_step: 'remediation', reports: ['fix-plan.md', 'fix-report.md'] },
        parallel: [{
          name: 'follow-up-review',
          persona: 'follow-up-reviewer',
          instruction: 'Plan:\n{report:fix-plan.md}\nResult:\n{report:fix-report.md}',
          rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
        }],
        rules: [{ condition: 'all("COMPLETE")', next: 'COMPLETE' }],
      }],
    });
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context, onReportWritten) => {
      if (step.name !== 'fix') return;
      mkdirSync(context.reportDir, { recursive: true });
      for (const report of step.outputContracts ?? []) {
        writePhaseReportFixture(context, report.name, `REPAIR_EVIDENCE_${report.name}`);
        onReportWritten?.(report.name);
      }
    });
    const prompts = new Map<string, string>();
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      prompts.set(String(persona), prompt);
      return makeResponse({ persona: String(persona), content: 'done' });
    });
    mockRuleEvaluationSequence([
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'aggregate' },
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'aggregate' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Review and repair', createWorkflowCallOptions(tmpDir));
    const resolvedReports = vi.fn();
    engine.on('report:resolved', resolvedReports);

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(prompts.get('initial-reviewer')).not.toContain('REPAIR_EVIDENCE_');
    expect(prompts.get('follow-up-reviewer')).toContain('Plan:\nREPAIR_EVIDENCE_fix-plan.md\nResult:\nREPAIR_EVIDENCE_fix-report.md');
    expect(prompts.get('follow-up-reviewer')).not.toContain('## Declared report inputs');
    expect(resolvedReports).toHaveBeenCalledWith(expect.objectContaining({
      reports: [
        { reference: 'fix-plan.md', scope: 'declared-producer', producer: 'remediation' },
        { reference: 'fix-report.md', scope: 'declared-producer', producer: 'remediation' },
      ],
    }));
  });

  it.each([
    { replacement: 'alpha', reportName: 'repair-alpha.md' },
    { replacement: 'beta', reportName: 'repair-beta.md' },
  ])('uses the selected replacement workflow and its $reportName contract', async ({ replacement, reportName }) => {
    writeWorkflow(tmpDir, 'shared/selected.yaml', `name: shared/${replacement}
subworkflow:
  callable: true
initial_step: repair
steps:
  - name: repair
    persona: repairer
    instruction: "Repair through ${replacement}"
    output_contracts:
      report:
        - name: ${reportName}
          format: "Repair evidence"
    rules:
      - condition: done
        next: COMPLETE
`);
    const config = createParentWorkflow(tmpDir, {
      name: 'parent', initial_step: 'source', max_steps: 4,
      steps: [{
        name: 'source', kind: 'workflow_call', call: 'shared/selected',
        rules: [{ condition: 'COMPLETE', next: 'consume' }],
      }, {
        name: 'consume', persona: 'consumer',
        input_reports: { from_step: 'source', reports: 'all' },
        instruction: `Selected repair:\n{report:${reportName}}`,
        rules: [{ condition: 'done', next: 'COMPLETE' }],
      }],
    });
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context, onReportWritten) => {
      if (step.name !== 'repair') return;
      mkdirSync(context.reportDir, { recursive: true });
      writePhaseReportFixture(context, reportName, `CURRENT-${replacement}`);
      onReportWritten?.(reportName);
      const rootReports = context.reportDir.split('/subworkflows/')[0]!;
      mkdirSync(rootReports, { recursive: true });
      writeFileSync(join(rootReports, reportName), 'UNRELATED-SAME-NAME');
    });
    const prompts = new Map<string, string>();
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      prompts.set(String(persona), prompt);
      return makeResponse({ persona: String(persona), content: 'done' });
    });
    mockRuleEvaluationSequence([
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'phase3_tag' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Review a replaced producer', createWorkflowCallOptions(tmpDir));
    const resolvedReports = vi.fn();
    engine.on('report:resolved', resolvedReports);

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(prompts.get('consumer')).toContain(`Selected repair:\nCURRENT-${replacement}`);
    expect(prompts.get('consumer')).not.toContain('UNRELATED-SAME-NAME');
    expect(prompts.get('consumer')).not.toContain('## Declared report inputs');
    expect(resolvedReports).toHaveBeenCalledWith(expect.objectContaining({
      reports: [{ reference: reportName, scope: 'declared-producer', producer: 'source' }],
    }));
  });

  it.each([false, true])('keeps two same-name parallel call reports when no single reference is requested (inline=%s)', async (inline) => {
    for (const id of ['alpha', 'beta']) {
      writeWorkflow(tmpDir, `shared/${id}.yaml`, `name: shared/${id}
subworkflow:
  callable: true
initial_step: review-${id}
steps:
  - name: review-${id}
    persona: reviewer-${id}
    instruction: Review ${id}
    output_contracts:
      report:
        - name: review.md
          format: Review report
    rules:
      - condition: done
        next: COMPLETE
`);
    }
    const config = createParentWorkflow(tmpDir, {
      name: 'parent', initial_step: 'reviewers', max_steps: 6,
      steps: [{
        name: 'reviewers', instruction: 'Run both reviews',
        parallel: ['alpha', 'beta'].map((id) => ({
          name: id, kind: 'workflow_call', call: `shared/${id}`,
          rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
        })),
        rules: [{ condition: 'all("COMPLETE")', next: 'consumer' }],
      }, {
        name: 'consumer', persona: 'consumer',
        input_reports: { from_step: 'reviewers', reports: 'all' },
        instruction: inline ? 'One review: {report:review.md}' : 'Compare both reviews.',
        output_contracts: { report: [{ name: 'summary.md', format: 'Summary' }] },
        rules: [{ condition: 'done', next: 'COMPLETE' }],
      }],
    });
    const consumerPrompts: string[] = [];
    const phase2Reports: Array<readonly { reference: string; content: string; producer?: string }[]> = [];
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      if (persona === 'consumer') consumerPrompts.push(prompt);
      return makeResponse({ persona: String(persona), content: 'done' });
    });
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context, onReportWritten) => {
      if (step.name === 'consumer') {
        phase2Reports.push(context.injectedReports ?? []);
        mkdirSync(context.reportDir, { recursive: true });
        writePhaseReportFixture(context, 'summary.md', 'SUMMARY');
        onReportWritten?.('summary.md');
        return;
      }
      if (step.name !== 'review-alpha' && step.name !== 'review-beta') return;
      mkdirSync(context.reportDir, { recursive: true });
      writePhaseReportFixture(context, 'review.md', `REVIEW_${step.name}`);
      onReportWritten?.('review.md');
      const rootReports = context.reportDir.split('/subworkflows/')[0]!;
      writeFileSync(join(rootReports, 'review.md'), 'UNRELATED_REVIEW');
    });
    vi.mocked(mockRuleEvaluation).mockImplementation((step) => ({
      index: 0, method: step.parallel === undefined ? 'phase3_tag' : 'aggregate',
    }));
    engine = new WorkflowEngine(config, tmpDir, 'Compare reviews', createWorkflowCallOptions(tmpDir));
    const abort = vi.fn();
    engine.on('workflow:abort', abort);

    const state = await engine.run();

    if (inline) {
      expect(state.status).toBe('aborted');
      expect(consumerPrompts).toEqual([]);
      expect(abort.mock.calls[0]?.[1]).toMatch(/ambiguous declared inputs/);
    } else {
      expect(state.status).toBe('completed');
      expect(consumerPrompts).toHaveLength(1);
      expect(consumerPrompts[0]).toContain('### reviewers / alpha: review.md\nREVIEW_review-alpha');
      expect(consumerPrompts[0]).toContain('### reviewers / beta: review.md\nREVIEW_review-beta');
      expect(consumerPrompts[0]).not.toContain('UNRELATED_REVIEW');
      expect(phase2Reports).toEqual([[
        expect.objectContaining({ reference: 'review.md', content: 'REVIEW_review-alpha', producer: 'reviewers / alpha' }),
        expect.objectContaining({ reference: 'review.md', content: 'REVIEW_review-beta', producer: 'reviewers / beta' }),
      ]]);
    }
  });

  it.each([false, true])('distinguishes nested calls with the same step name in report inputs (inline=%s)', async (inline) => {
    writeWorkflow(tmpDir, 'shared/inner.yaml', `name: shared/inner
subworkflow:
  callable: true
initial_step: write-inner
steps:
  - name: write-inner
    persona: inner-writer
    instruction: Write inner review
    output_contracts:
      report:
        - name: review.md
          format: Review
    rules:
      - condition: done
        next: COMPLETE
`);
    writeWorkflow(tmpDir, 'shared/outer.yaml', `name: shared/outer
subworkflow:
  callable: true
initial_step: write-outer
steps:
  - name: write-outer
    persona: outer-writer
    instruction: Write outer review
    output_contracts:
      report:
        - name: review.md
          format: Review
    rules:
      - condition: done
        next: repair
  - name: repair
    kind: workflow_call
    call: shared/inner
    rules:
      - condition: COMPLETE
        next: COMPLETE
`);
    const config = createParentWorkflow(tmpDir, {
      name: 'parent', initial_step: 'repair', max_steps: 8,
      steps: [{
        name: 'repair', kind: 'workflow_call', call: 'shared/outer',
        rules: [{ condition: 'COMPLETE', next: 'consumer' }],
      }, {
        name: 'consumer', persona: 'consumer',
        input_reports: { from_step: 'repair', reports: 'all' },
        instruction: inline ? 'One review: {report:review.md}' : 'Compare both reviews.',
        rules: [{ condition: 'done', next: 'COMPLETE' }],
      }],
    });
    const consumerPrompts: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      if (persona === 'consumer') consumerPrompts.push(prompt);
      return makeResponse({ persona: String(persona), content: 'done' });
    });
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context, onReportWritten) => {
      if (step.name !== 'write-outer' && step.name !== 'write-inner') return;
      mkdirSync(context.reportDir, { recursive: true });
      writePhaseReportFixture(context, 'review.md', step.name === 'write-outer' ? 'OUTER_REVIEW' : 'INNER_REVIEW');
      onReportWritten?.('review.md');
    });
    vi.mocked(mockRuleEvaluation).mockImplementation(() => ({ index: 0, method: 'phase3_tag' }));
    engine = new WorkflowEngine(config, tmpDir, 'Compare nested reviews', createWorkflowCallOptions(tmpDir));
    const abort = vi.fn();
    engine.on('workflow:abort', abort);
    const resolvedReports = vi.fn();
    engine.on('report:resolved', resolvedReports);

    const state = await engine.run();

    if (inline) {
      expect(state.status).toBe('aborted');
      expect(consumerPrompts).toEqual([]);
      expect(abort.mock.calls[0]?.[1]).toMatch(/ambiguous declared inputs/);
    } else {
      expect(state.status).toBe('completed');
      expect(consumerPrompts).toHaveLength(1);
      expect(consumerPrompts[0]?.match(/^### .*: review\.md$/gm)).toEqual([
        '### repair: review.md',
        '### repair / repair: review.md',
      ]);
      expect(consumerPrompts[0]).toContain('OUTER_REVIEW');
      expect(consumerPrompts[0]).toContain('INNER_REVIEW');
      expect(resolvedReports).toHaveBeenCalledWith(expect.objectContaining({
        reports: [
          { reference: 'review.md', scope: 'declared-producer', producer: 'repair' },
          { reference: 'review.md', scope: 'declared-producer', producer: 'repair / repair' },
        ],
      }));
    }
  });

  it.each([
    { childOverride: false, expected: 'PRIMARY_PLAN', rejected: 'ALTERNATE_PLAN' },
    { childOverride: true, expected: 'ALTERNATE_PLAN', rejected: 'PRIMARY_PLAN' },
  ])('passes parallel parent reports through nested workflow calls and honors child override ($childOverride)', async ({ childOverride, expected, rejected }) => {
    for (const id of ['primary', 'alternate']) {
      writeWorkflow(tmpDir, `shared/${id}.yaml`, `name: shared/${id}
subworkflow:
  callable: true
initial_step: ${id}-plan
steps:
  - name: ${id}-plan
    persona: ${id}-writer
    instruction: Write ${id} plan
    output_contracts:
      report:
        - name: fix-plan.md
          format: Repair plan
    rules:
      - condition: done
        next: COMPLETE
`);
    }
    writeWorkflow(tmpDir, 'shared/leaf.yaml', `name: shared/leaf
subworkflow:
  callable: true
initial_step: read-plan
steps:
  - name: read-plan
    persona: leaf-reader
    instruction: 'Selected plan: {report:fix-plan.md}'
    rules:
      - condition: done
        next: COMPLETE
`);
    writeWorkflow(tmpDir, 'shared/middle.yaml', `name: shared/middle
subworkflow:
  callable: true
initial_step: delegate-leaf
steps:
  - name: delegate-leaf
    kind: workflow_call
    call: shared/leaf
    rules:
      - condition: COMPLETE
        next: COMPLETE
`);
    const config = createParentWorkflow(tmpDir, {
      name: 'parent', initial_step: 'primary', max_steps: 10,
      steps: [{
        name: 'primary', kind: 'workflow_call', call: 'shared/primary',
        rules: [{ condition: 'COMPLETE', next: 'alternate' }],
      }, {
        name: 'alternate', kind: 'workflow_call', call: 'shared/alternate',
        rules: [{ condition: 'COMPLETE', next: 'reviewers' }],
      }, {
        name: 'reviewers', instruction: 'Review the plan',
        input_reports: { from_step: 'primary', reports: ['fix-plan.md'] },
        parallel: [{
          name: 'delegate', kind: 'workflow_call', call: 'shared/middle',
          ...(childOverride ? { input_reports: { from_step: 'alternate', reports: ['fix-plan.md'] } } : {}),
          rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
        }],
        rules: [{ condition: 'all("COMPLETE")', next: 'COMPLETE' }],
      }],
    });
    const leafPrompts: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      if (persona === 'leaf-reader') leafPrompts.push(prompt);
      return makeResponse({ persona: String(persona), content: 'done' });
    });
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context, onReportWritten) => {
      if (step.name !== 'primary-plan' && step.name !== 'alternate-plan') return;
      mkdirSync(context.reportDir, { recursive: true });
      writePhaseReportFixture(context, 'fix-plan.md', step.name === 'primary-plan' ? 'PRIMARY_PLAN' : 'ALTERNATE_PLAN');
      onReportWritten?.('fix-plan.md');
      const rootReports = context.reportDir.split('/subworkflows/')[0]!;
      writeFileSync(join(rootReports, 'fix-plan.md'), 'UNRELATED_PLAN');
    });
    vi.mocked(mockRuleEvaluation).mockImplementation((step) => ({
      index: 0, method: step.parallel === undefined ? 'phase3_tag' : 'aggregate',
    }));
    engine = new WorkflowEngine(config, tmpDir, 'Review repair plan', createWorkflowCallOptions(tmpDir));
    const abort = vi.fn();
    engine.on('workflow:abort', abort);

    const state = await engine.run();

    expect(state.status, String(abort.mock.calls[0]?.[1])).toBe('completed');
    expect(leafPrompts).toHaveLength(1);
    expect(leafPrompts[0]).toContain(`Selected plan: ${expected}`);
    expect(leafPrompts[0]).not.toContain(rejected);
    expect(leafPrompts[0]).not.toContain('UNRELATED_PLAN');
  });

  it.each([
    ['success', false],
    ['incomplete', true],
  ] as const)('repeated static parallel workflow_call %s uses only the current child report', async (_label, failSecondReport) => {
    writeWorkflow(tmpDir, 'shared/review.yaml', `name: shared/review
subworkflow:
  callable: true
initial_step: review
steps:
  - name: review
    persona: child-reviewer
    instruction: "Review"
    output_contracts:
      report:
        - name: review.md
          format: "Report findings"
    rules:
      - condition: done
        next: COMPLETE
`);
    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'reviewers',
      max_steps: 10,
      steps: [{
        name: 'reviewers',
        instruction: 'Run review',
        parallel: [{
          name: 'delegate-review',
          kind: 'workflow_call',
          call: 'shared/review',
          rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
        }],
        rules: [
          { condition: 'all("COMPLETE")', next: 'again' },
          { condition: 'all("COMPLETE")', next: 'consume' },
        ],
      }, {
        name: 'again',
        persona: 'coordinator',
        instruction: 'Run another review',
        rules: [{ condition: 'done', next: 'reviewers' }],
      }, {
        name: 'consume',
        persona: 'consumer',
        instruction: 'Current review:\n{report:review.md}',
        input_reports: { from_step: 'reviewers', reports: 'all' },
        rules: [{ condition: 'done', next: 'COMPLETE' }],
      }],
    });
    let reportAttempt = 0;
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context, onReportWritten) => {
      if (step.name !== 'review') return;
      reportAttempt += 1;
      if (reportAttempt === 2 && failSecondReport) {
        throw new ReportPhaseGenerationError('report failed', 'provider_error', {
          requiresFreshPhase1: false,
          failureReasons: ['provider_error'],
        });
      }
      mkdirSync(context.reportDir, { recursive: true });
      writePhaseReportFixture(context, 'review.md', `review from attempt ${reportAttempt}`);
      onReportWritten?.('review.md');
    });
    const consumerPrompts: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      if (persona === 'consumer') consumerPrompts.push(prompt);
      return makeResponse({ persona: String(persona), content: 'done' });
    });
    mockRuleEvaluationSequence([
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'aggregate' },
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'phase3_tag' },
      { index: 1, method: 'aggregate' },
      { index: 0, method: 'phase3_tag' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Review twice', createWorkflowCallOptions(tmpDir));
    const abort = vi.fn();
    engine.on('workflow:abort', abort);

    const state = await engine.run();

    expect(reportAttempt).toBe(2);
    if (failSecondReport) {
      expect(state.status).toBe('aborted');
      expect(consumerPrompts).toEqual([]);
      expect(abort.mock.calls[0]?.[1]).toMatch(/workflow_report_input_not_produced:review:review\.md/);
    } else {
      expect(state.status).toBe('completed');
      expect(abort).not.toHaveBeenCalled();
      expect(consumerPrompts).toHaveLength(1);
      expect(consumerPrompts[0]).toContain('Current review:\nreview from attempt 2');
      expect(consumerPrompts[0]).not.toContain('review from attempt 1');
    }
  });

  it('workflow_call vars は parallel caller から nested reviewer instruction まで継承される', async () => {
    writeWorkflow(tmpDir, 'shared/nested-review.yaml', `name: shared/nested-review
subworkflow:
  callable: true
initial_step: review
steps:
  - name: review
    persona: nested-reviewer
    instruction: "mode={var:review_mode}; domain={var:domain}"
    rules:
      - condition: done
        next: COMPLETE
`);
    writeWorkflow(tmpDir, 'shared/review.yaml', `name: shared/review
subworkflow:
  callable: true
initial_step: nested-review
steps:
  - name: nested-review
    kind: workflow_call
    call: shared/nested-review
    vars:
      domain: frontend
    rules:
      - condition: COMPLETE
        next: COMPLETE
`);

    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'reviewers',
      max_steps: 4,
      steps: [{
        name: 'reviewers',
        instruction: 'Run reviewers',
        parallel: [{
          name: 'delegate-review',
          kind: 'workflow_call',
          call: 'shared/review',
          vars: {
            review_mode: 'follow_up',
            domain: 'base',
          },
          rules: [
            { condition: 'COMPLETE', next: 'COMPLETE' },
            { condition: 'ABORT', next: 'ABORT' },
          ],
        }, {
          name: 'local-review',
          persona: 'local-reviewer',
          instruction: 'Review locally; mode={var:review_mode}',
          rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
        }],
        rules: [{ condition: 'all("COMPLETE")', next: 'COMPLETE' }],
      }],
    });
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: prompt,
      });
      if (persona === 'nested-reviewer' || persona === 'local-reviewer') {
        return makeResponse({ persona, content: 'Review complete' });
      }
      throw new Error(`Unexpected persona: ${String(persona)}`);
    });
    mockRuleEvaluationSequence([
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'aggregate' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Run nested review', createWorkflowCallOptions(tmpDir));

    const state = await engine.run();
    const nestedPrompt = vi.mocked(runAgent).mock.calls.find(([persona]) => (
      persona === 'nested-reviewer'
    ))?.[1];
    const localPrompt = vi.mocked(runAgent).mock.calls.find(([persona]) => (
      persona === 'local-reviewer'
    ))?.[1];

    expect(state.status).toBe('completed');
    expect(nestedPrompt).toContain('mode=follow_up; domain=frontend');
    expect(nestedPrompt).not.toContain('{var:');
    expect(localPrompt).toContain('mode=unspecified');
  });

  it('initial review の後は follow-up review だけを再実行する', async () => {
    writeWorkflow(tmpDir, 'shared/round-review.yaml', `name: shared/round-review
subworkflow:
  callable: true
  returns:
    - needs_fix
initial_step: review
steps:
  - name: review
    persona: round-reviewer
    instruction: "mode={var:review_mode}"
    rules:
      - condition: needs_fix
        return: needs_fix
      - condition: done
        next: COMPLETE
`);
    const config = createParentWorkflow(tmpDir, {
      name: 'review-do-while',
      initial_step: 'initial-review',
      max_steps: 20,
      steps: [{
        name: 'initial-review',
        kind: 'workflow_call',
        call: 'shared/round-review',
        vars: { review_mode: 'initial' },
        rules: [{ condition: 'COMPLETE', next: 'fix' }],
      }, {
        name: 'fix',
        persona: 'fixer',
        instruction: 'Fix the current findings',
        rules: [{ condition: 'fixed', next: 'follow-up-review' }],
      }, {
        name: 'follow-up-review',
        kind: 'workflow_call',
        call: 'shared/round-review',
        vars: { review_mode: 'follow_up' },
        rules: [
          { condition: 'needs_fix', next: 'fix' },
          { condition: 'COMPLETE', next: 'COMPLETE' },
        ],
      }],
    });
    const reviewPrompts: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: prompt,
      });
      if (persona === 'round-reviewer') {
        reviewPrompts.push(prompt);
        return makeResponse({ persona, content: 'Review complete' });
      }
      if (persona === 'fixer') {
        return makeResponse({ persona, content: 'Fix complete' });
      }
      throw new Error(`Unexpected persona: ${String(persona)}`);
    });
    mockRuleEvaluationSequence([
      { index: 1, method: 'phase3_tag' },
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'phase3_tag' },
      { index: 1, method: 'phase3_tag' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Review until complete', createWorkflowCallOptions(tmpDir));

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(reviewPrompts.map((prompt) => (
      prompt.match(/mode=(initial|follow_up)/)?.[1]
    ))).toEqual(['initial', 'follow_up', 'follow_up']);
  });

  it('non-interactive parallel workflow_call の no-match は親 fallback rule より先に中断する', async () => {
    writeWorkflow(tmpDir, 'shared/review.yaml', `name: shared/review
subworkflow:
  callable: true
initial_step: child-review
max_steps: 3
steps:
  - name: child-review
    persona: child-reviewer
    instruction: "Review through child workflow"
    rules:
      - condition: done
        next: COMPLETE
`);

    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'reviewers',
      max_steps: 3,
      steps: [
        {
          name: 'reviewers',
          instruction: 'Run reviewers',
          parallel: [
            {
              name: 'delegate-review',
              kind: 'workflow_call',
              call: 'shared/review',
              rules: [
                {
                  condition: 'COMPLETE',
                  next: 'COMPLETE',
                  interactive_only: true,
                },
              ],
            },
          ],
          rules: [
            { condition: 'when(true)', next: 'finish' },
          ],
        },
        {
          name: 'finish',
          persona: 'finisher',
          instruction: 'Finish after parent fallback',
          rules: [{ condition: 'done', next: 'COMPLETE' }],
        },
      ],
    });
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: prompt,
      });
      return makeResponse({ persona: String(persona), content: 'done' });
    });
    mockRuleEvaluationSequence([
      { index: 0, method: 'auto_select' },
      { index: 0, method: 'auto_select' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Reject parallel workflow call no-match', createWorkflowCallOptions(tmpDir, {
      interactive: false,
    }));
    const abortFn = vi.fn();
    engine.on('workflow:abort', abortFn);

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(abortFn).toHaveBeenCalledWith(
      expect.anything(),
      'rule_no_match',
      'rule_no_match',
      {
        kind: 'rule_no_match',
        step: 'delegate-review',
        reason: 'rule_no_match',
        error: 'rule_no_match',
      },
    );
    expect(vi.mocked(runAgent).mock.calls.map(([persona]) => persona)).toEqual(['child-reviewer']);
  });

  it('parallel 内 workflow_call 後は親 parallel step の resume point に戻す', async () => {
    writeWorkflow(tmpDir, 'shared/review.yaml', `name: shared/review
subworkflow:
  callable: true
initial_step: child-review
steps:
  - name: child-review
    persona: child-reviewer
    instruction: "Review through child workflow"
    rules:
      - condition: done
        next: COMPLETE
`);

    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'reviewers',
      max_steps: 3,
      steps: [
        {
          name: 'reviewers',
          instruction: 'Run reviewers',
          parallel: [
            {
              name: 'delegate-review',
              kind: 'workflow_call',
              call: 'shared/review',
              rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
            },
          ],
          rules: [
            { condition: 'all("COMPLETE")', next: 'COMPLETE' },
          ],
        },
      ],
    });
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: prompt,
      });
      if (persona === 'child-reviewer') {
        return makeResponse({ persona, content: 'Child review complete' });
      }
      throw new Error(`Unexpected persona: ${String(persona)}`);
    });
    mockRuleEvaluationSequence([
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'aggregate' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Run delegated parallel review', createWorkflowCallOptions(tmpDir));

    const state = await engine.run();
    const resumePoint = engine.getResumePoint();

    expect(state.status).toBe('completed');
    expect(resumePoint?.stack).toHaveLength(1);
    expect(resumePoint?.stack[0]).toEqual(expect.objectContaining({
      workflow: 'parent',
      step: 'reviewers',
    }));
  });

  it('parallel 内 workflow_call の iteration limit 延長を親 workflow に同期する', async () => {
    writeWorkflow(tmpDir, 'shared/two-step-review.yaml', `name: shared/two-step-review
subworkflow:
  callable: true
initial_step: child-first
max_steps: 10
steps:
  - name: child-first
    persona: child-reviewer
    instruction: "First child step"
    rules:
      - condition: done
        next: child-second
  - name: child-second
    persona: child-reviewer
    instruction: "Second child step"
    rules:
      - condition: done
        next: COMPLETE
`);

    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'reviewers',
      max_steps: 2,
      steps: [
        {
          name: 'reviewers',
          instruction: 'Run reviewers',
          parallel: [
            {
              name: 'delegate-review',
              kind: 'workflow_call',
              call: 'shared/two-step-review',
              rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
            },
          ],
          rules: [
            { condition: 'all("COMPLETE")', next: 'finish' },
          ],
        },
        {
          name: 'finish',
          persona: 'finisher',
          instruction: 'Finish parent workflow',
          rules: [{ condition: 'done', next: 'COMPLETE' }],
        },
      ],
    });
    const onIterationLimit = vi.fn().mockResolvedValueOnce(3);
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: prompt,
      });
      if (prompt.includes('First child step')) {
        return makeResponse({ persona: String(persona), content: 'First child complete' });
      }
      if (prompt.includes('Second child step')) {
        return makeResponse({ persona: String(persona), content: 'Second child complete' });
      }
      if (persona === 'finisher') {
        return makeResponse({ persona, content: 'Parent finish complete' });
      }
      throw new Error(`Unexpected prompt: ${prompt}`);
    });
    mockRuleEvaluationSequence([
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'aggregate' },
      { index: 0, method: 'phase3_tag' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Run delegated parallel review', createWorkflowCallOptions(tmpDir, {
      onIterationLimit,
    }));

    const state = await engine.run();

    expect(onIterationLimit).toHaveBeenCalledWith({
      currentIteration: 2,
      maxSteps: 2,
      currentStep: 'child-second',
    });
    expect(state.status).toBe('completed');
    expect(state.lastOutput?.content).toBe('Parent finish complete');
    expect(state.iteration).toBe(4);
  });

  it('parallel fallback retry は結論済みの workflow_call を再実行しない', async () => {
    writeWorkflow(tmpDir, 'shared/review.yaml', `name: shared/review
subworkflow:
  callable: true
initial_step: child-review
max_steps: 3
steps:
  - name: child-review
    persona: child-reviewer
    instruction: "Review through child workflow"
    rules:
      - condition: done
        next: COMPLETE
`);

    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'reviewers',
      max_steps: 4,
      steps: [
        {
          name: 'reviewers',
          instruction: 'Run reviewers',
          parallel: [
            {
              name: 'delegate-review',
              kind: 'workflow_call',
              call: 'shared/review',
              rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
            },
            {
              name: 'local-review',
              persona: 'local-reviewer',
              instruction: 'Review locally',
              rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
            },
          ],
          rules: [
            { condition: 'all("COMPLETE")', next: 'COMPLETE' },
          ],
        },
      ],
    });
    const childProviderCalls: Array<{ resolvedProvider: string | undefined; resolvedModel: string | undefined }> = [];
    let localAttempts = 0;
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: prompt,
      });
      if (persona === 'child-reviewer') {
        childProviderCalls.push({
          resolvedProvider: options?.resolvedProvider,
          resolvedModel: options?.resolvedModel,
        });
        return makeResponse({ persona, content: 'Child review complete' });
      }
      if (persona === 'local-reviewer') {
        localAttempts += 1;
        if (localAttempts === 1) {
          return makeResponse({
            persona,
            status: 'rate_limited',
            content: '',
            error: 'Rate limit exceeded. Please try again later.',
            errorKind: 'rate_limit',
            rateLimitInfo: {
              provider: 'mock',
              detectedAt: new Date('2026-05-13T03:00:00.000Z'),
              source: 'sdk_error',
            },
          } as Partial<ReturnType<typeof makeResponse>>);
        }
        return makeResponse({ persona, content: 'Local review complete' });
      }
      throw new Error(`Unexpected persona: ${String(persona)}`);
    });
    mockRuleEvaluationSequence([
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'aggregate' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Run delegated parallel review', createWorkflowCallOptions(tmpDir, {
      rateLimitFallback: {
        switchChain: [{ provider: 'codex', model: 'gpt-5' }],
      },
    }));

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(localAttempts).toBe(2);
    expect(childProviderCalls).toEqual([
      { resolvedProvider: 'mock', resolvedModel: 'parent-model' },
    ]);
    expect(state.stepIterations.get(buildScopedStepIterationIdentity('delegate-review', ['reviewers']))).toBe(1);
    expect(state.stepIterations.get(buildScopedStepIterationIdentity('local-review', ['reviewers']))).toBe(1);
  });

  it('fallback で再利用した sub-step のレポートを、workflow_call を from_step にする親の後続 step が解決する', async () => {
    writeWorkflow(tmpDir, 'shared/review.yaml', `name: shared/review
subworkflow:
  callable: true
initial_step: reviewers
max_steps: 3
steps:
  - name: reviewers
    instruction: "Run reviewers"
    parallel:
      - name: arch
        persona: arch-reviewer
        instruction: "Review architecture"
        output_contracts:
          report:
            - name: arch.md
              format: "Architecture review"
        rules:
          - condition: done
            next: COMPLETE
      - name: security
        persona: security-reviewer
        instruction: "Review security"
        output_contracts:
          report:
            - name: security.md
              format: "Security review"
        rules:
          - condition: done
            next: COMPLETE
    rules:
      - condition: all("done")
        next: COMPLETE
`);
    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'review',
      max_steps: 4,
      steps: [{
        name: 'review',
        kind: 'workflow_call',
        call: 'shared/review',
        rules: [{ condition: 'COMPLETE', next: 'consume' }],
      }, {
        name: 'consume',
        persona: 'consumer',
        instruction: 'Compare the reviews',
        input_reports: { from_step: 'review', reports: 'all' },
        rules: [{ condition: 'done', next: 'COMPLETE' }],
      }],
    });
    const callsByPersona = new Map<string, number>();
    const consumerPrompts: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      const name = String(persona);
      const call = (callsByPersona.get(name) ?? 0) + 1;
      callsByPersona.set(name, call);
      if (name === 'arch-reviewer' && call === 1) {
        return makeResponse({
          persona: name,
          status: 'rate_limited',
          content: '',
          error: 'Rate limit exceeded. Please try again later.',
          errorKind: 'rate_limit',
          rateLimitInfo: {
            provider: 'mock',
            detectedAt: new Date('2026-05-13T03:00:00.000Z'),
            source: 'sdk_error',
          },
        } as Partial<ReturnType<typeof makeResponse>>);
      }
      if (name === 'consumer') consumerPrompts.push(prompt);
      return makeResponse({ persona: name, content: 'done' });
    });
    const reportPhaseCalls = new Map<string, number>();
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context, onReportWritten) => {
      const call = (reportPhaseCalls.get(step.name) ?? 0) + 1;
      reportPhaseCalls.set(step.name, call);
      for (const contract of step.outputContracts ?? []) {
        mkdirSync(context.reportDir, { recursive: true });
        writePhaseReportFixture(context, contract.name, `${step.name} report from report phase ${call}`);
        onReportWritten?.(contract.name);
      }
    });
    vi.mocked(mockRuleEvaluation).mockImplementation((step) => ({
      index: 0, method: step.parallel === undefined ? 'phase3_tag' : 'aggregate',
    }));
    engine = new WorkflowEngine(config, tmpDir, 'Run delegated parallel review', createWorkflowCallOptions(tmpDir, {
      rateLimitFallback: {
        switchChain: [{ provider: 'codex', model: 'gpt-5' }],
      },
    }));
    const abort = vi.fn();
    engine.on('workflow:abort', abort);

    const state = await engine.run();

    expect(abort.mock.calls.map((call) => call[1])).toEqual([]);
    expect(state.status).toBe('completed');
    expect(callsByPersona).toEqual(new Map([
      ['arch-reviewer', 2],
      ['security-reviewer', 1],
      ['consumer', 1],
    ]));
    expect(reportPhaseCalls).toEqual(new Map([
      ['security', 1],
      ['arch', 1],
    ]));
    expect(consumerPrompts).toHaveLength(1);
    expect(consumerPrompts[0]).toContain('security report from report phase 1');
    expect(consumerPrompts[0]).toContain('arch report from report phase 1');
  });

  it('fallback で再利用した workflow_call sub-step の子のレポートを、後続 step の input_reports が解決する', async () => {
    writeWorkflow(tmpDir, 'shared/review.yaml', `name: shared/review
subworkflow:
  callable: true
initial_step: child-review
max_steps: 3
steps:
  - name: child-review
    persona: child-reviewer
    instruction: "Review through child workflow"
    output_contracts:
      report:
        - name: review.md
          format: "Child review"
    rules:
      - condition: done
        next: COMPLETE
`);
    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'reviewers',
      max_steps: 4,
      steps: [{
        name: 'reviewers',
        instruction: 'Run reviewers',
        parallel: [{
          name: 'delegate-review',
          kind: 'workflow_call',
          call: 'shared/review',
          rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
        }, {
          name: 'local-review',
          persona: 'local-reviewer',
          instruction: 'Review locally',
          rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
        }],
        rules: [{ condition: 'all("COMPLETE")', next: 'consume' }],
      }, {
        name: 'consume',
        persona: 'consumer',
        instruction: 'Read the delegated review',
        input_reports: { from_step: 'reviewers', reports: 'all' },
        rules: [{ condition: 'done', next: 'COMPLETE' }],
      }],
    });
    const callsByPersona = new Map<string, number>();
    const consumerPrompts: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: String(persona), userInstruction: prompt });
      const name = String(persona);
      const call = (callsByPersona.get(name) ?? 0) + 1;
      callsByPersona.set(name, call);
      if (name === 'local-reviewer' && call === 1) {
        return makeResponse({
          persona: name,
          status: 'rate_limited',
          content: '',
          error: 'Rate limit exceeded. Please try again later.',
          errorKind: 'rate_limit',
          rateLimitInfo: {
            provider: 'mock',
            detectedAt: new Date('2026-05-13T03:00:00.000Z'),
            source: 'sdk_error',
          },
        } as Partial<ReturnType<typeof makeResponse>>);
      }
      if (name === 'consumer') consumerPrompts.push(prompt);
      return makeResponse({ persona: name, content: 'done' });
    });
    let childReportPhaseCalls = 0;
    vi.mocked(runReportPhase).mockImplementation(async (step, _iteration, context, onReportWritten) => {
      if (step.name !== 'child-review') return;
      childReportPhaseCalls += 1;
      mkdirSync(context.reportDir, { recursive: true });
      writePhaseReportFixture(context, 'review.md', `child review from report phase ${childReportPhaseCalls}`);
      onReportWritten?.('review.md');
    });
    vi.mocked(mockRuleEvaluation).mockImplementation((step) => ({
      index: 0, method: step.parallel === undefined ? 'phase3_tag' : 'aggregate',
    }));
    engine = new WorkflowEngine(config, tmpDir, 'Run delegated parallel review', createWorkflowCallOptions(tmpDir, {
      rateLimitFallback: {
        switchChain: [{ provider: 'codex', model: 'gpt-5' }],
      },
    }));
    const abort = vi.fn();
    engine.on('workflow:abort', abort);

    const state = await engine.run();

    expect(abort.mock.calls.map((call) => call[1])).toEqual([]);
    expect(state.status).toBe('completed');
    expect(callsByPersona).toEqual(new Map([
      ['child-reviewer', 1],
      ['local-reviewer', 2],
      ['consumer', 1],
    ]));
    expect(childReportPhaseCalls).toBe(1);
    expect(consumerPrompts).toHaveLength(1);
    expect(consumerPrompts[0]).toContain('child review from report phase 1');
  });

  it('parallel 内 workflow_call の解決失敗は parent parallel の error として集約する', async () => {
    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'reviewers',
      max_steps: 3,
      steps: [
        {
          name: 'reviewers',
          instruction: 'Run reviewers',
          parallel: [
            {
              name: 'delegate-review',
              kind: 'workflow_call',
              call: 'missing/review',
              rules: [
                { condition: 'COMPLETE', next: 'COMPLETE' },
              ],
            },
            {
              name: 'local-review',
              persona: 'local-reviewer',
              instruction: 'Review locally',
              rules: [
                { condition: 'COMPLETE', next: 'COMPLETE' },
              ],
            },
          ],
          rules: [
            { condition: 'all("COMPLETE")', next: 'COMPLETE' },
          ],
        },
      ],
    });
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: prompt,
      });
      if (persona === 'local-reviewer') {
        return makeResponse({ persona, content: 'Local review complete' });
      }
      throw new Error(`Unexpected persona: ${String(persona)}`);
    });
    mockRuleEvaluationSequence([
      { index: 0, method: 'phase3_tag' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Run delegated parallel review', createWorkflowCallOptions(tmpDir));

    const state = await engine.run();
    const delegatedOutput = state.stepOutputs.get('delegate-review');
    const parentOutput = state.stepOutputs.get('reviewers');

    expect(state.status).toBe('aborted');
    expect(vi.mocked(runAgent)).toHaveBeenCalledOnce();
    expect(delegatedOutput?.status).toBe('error');
    expect(delegatedOutput?.error).toContain('references unknown workflow "missing/review"');
    expect(parentOutput?.status).toBe('error');
    expect(parentOutput?.content).toContain('delegate-review');
    expect(parentOutput?.content).toContain('references unknown workflow "missing/review"');
  });

  it('parallel 内 workflow_call は更新していない inherited child session を merge しない', async () => {
    writeWorkflow(tmpDir, 'shared/update-session.yaml', `name: shared/update-session
subworkflow:
  callable: true
initial_step: child-review
steps:
  - name: child-review
    persona: child-reviewer
    instruction: "Update inherited session"
    rules:
      - condition: done
        next: COMPLETE
`);
    writeWorkflow(tmpDir, 'shared/inherit-session.yaml', `name: shared/inherit-session
subworkflow:
  callable: true
initial_step: child-review
steps:
  - name: child-review
    persona: child-reviewer
    instruction: "Use inherited session"
    rules:
      - condition: done
        next: COMPLETE
`);

    const config = createParentWorkflow(tmpDir, {
      name: 'parent',
      initial_step: 'reviewers',
      max_steps: 3,
      steps: [
        {
          name: 'reviewers',
          instruction: 'Run reviewers',
          parallel: [
            {
              name: 'update-delegate',
              kind: 'workflow_call',
              call: 'shared/update-session',
              rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
            },
            {
              name: 'inherit-delegate',
              kind: 'workflow_call',
              call: 'shared/inherit-session',
              rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
            },
          ],
          rules: [
            { condition: 'all("COMPLETE")', next: 'COMPLETE' },
          ],
        },
      ],
    });
    const sessionUpdates = vi.fn();
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({
        systemPrompt: typeof persona === 'string' ? persona : '',
        userInstruction: prompt,
      });
      if (prompt.includes('Update inherited session')) {
        return makeResponse({ persona: String(persona), content: 'Session updated', sessionId: 'updated-session' });
      }
      if (prompt.includes('Use inherited session')) {
        return makeResponse({ persona: String(persona), content: 'Inherited session used', sessionId: undefined });
      }
      throw new Error(`Unexpected prompt: ${prompt}`);
    });
    mockRuleEvaluationSequence([
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'phase3_tag' },
      { index: 0, method: 'aggregate' },
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Run delegated parallel reviews', createWorkflowCallOptions(tmpDir, {
      initialSessions: {
        '["child-reviewer","mock","parent-model"]': 'initial-session',
      },
      onSessionUpdate: sessionUpdates,
    }));

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(state.stepOutputs.get('update-delegate')?.content).toBe('Session updated');
    expect(state.stepOutputs.get('inherit-delegate')?.content).toBe('Inherited session used');
    expect(state.personaSessions.get('["child-reviewer","mock","parent-model"]')).toBe('updated-session');
    expect(sessionUpdates).toHaveBeenCalledOnce();
    expect(sessionUpdates).toHaveBeenCalledWith('["child-reviewer","mock","parent-model"]', 'updated-session');
  });

  it('workflow_call の実 child Engine が commit した selection を親の run-local state に保持する', async () => {
    writeWorkflow(tmpDir, 'shared/dynamic.yaml', `name: shared/dynamic
subworkflow:
  callable: true
initial_step: reviewers
steps:
  - name: reviewers
    parallel:
      fixed:
        - name: architecture
          persona: architecture
          instruction: Review architecture
          rules:
            - condition: approved
      pool:
        - name: frontend
          persona: frontend
          description: Review frontend changes
          instruction: Review frontend
          rules:
            - condition: approved
    rules:
      - condition: all("approved")
        next: COMPLETE
`);
    const config = createParentWorkflow(tmpDir, {
      name: 'parent-dynamic-selection',
      initial_step: 'delegate',
      max_steps: 5,
      steps: [{
        name: 'delegate',
        kind: 'workflow_call',
        call: 'shared/dynamic',
        rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
      }],
    });
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: typeof persona === 'string' ? persona : '', userInstruction: prompt });
      return makeResponse({
        persona: typeof persona === 'string' ? persona : 'selector',
        content: 'approved',
        ...(options?.outputSchema === undefined
          ? {}
          : { structuredOutput: { selected_ids: ['frontend'], rationale: 'Frontend review is required.' } }),
      });
    });
    vi.mocked(mockRuleEvaluation).mockImplementation((_step, selection) => ({
      index: 0,
      method: selection === undefined ? 'aggregate' : 'phase3_tag',
    }));
    engine = new WorkflowEngine(config, tmpDir, 'Review frontend changes', createWorkflowCallOptions(tmpDir, {
      selectorProvider: { provider: 'mock', providerOptions: {} },
    }));

    const state = await engine.run();
    const selections = [...state.dynamicParallelSelections.values()];

    expect(state.status, state.lastOutput?.content).toBe('completed');
    expect(selections).toHaveLength(1);
    expect(selections[0]).toMatchObject({
      selected_pool_ids: ['frontend'],
      effective_selection_ids: ['architecture', 'frontend'],
    });
  });

  it('workflow_call の resumed child Engine が現在の pool で selector を再実行する', async () => {
    const writeDynamicChild = (poolId: string) => writeWorkflow(tmpDir, 'shared/dynamic-resume.yaml', `name: shared/dynamic-resume
subworkflow:
  callable: true
initial_step: reviewers
max_steps: 3
steps:
  - name: reviewers
    parallel:
      fixed:
        - name: architecture
          persona: architecture
          instruction: Review architecture
          rules:
            - condition: approved
      pool:
        - name: ${poolId}
          persona: ${poolId}
          description: Review ${poolId} changes
          instruction: Review ${poolId}
          rules:
            - condition: approved
    rules:
      - condition: all("approved")
        next: COMPLETE
`);
    writeDynamicChild('frontend');
    const config = createParentWorkflow(tmpDir, {
      name: 'parent-dynamic-resume',
      initial_step: 'delegate',
      max_steps: 5,
      steps: [{
        name: 'delegate',
        kind: 'workflow_call',
        call: 'shared/dynamic-resume',
        rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
      }],
    });
    const selectorProvider = { provider: 'mock', providerOptions: {} };
    vi.mocked(mockRuleEvaluation).mockImplementation((_step, selection) => ({
      index: 0,
      method: selection === undefined ? 'aggregate' : 'phase3_tag',
    }));
    mockRunAgentSequence([
      makeResponse({
        content: '',
        structuredOutput: { selected_ids: ['frontend'], rationale: 'Use frontend before interruption.' },
      }),
      makeResponse({ persona: 'architecture', content: 'approved' }),
      makeResponse({ persona: 'frontend', status: 'error', content: 'interrupted after selection' }),
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Resume nested dynamic selection', createWorkflowCallOptions(tmpDir, {
      selectorProvider,
    }));

    const firstState = await engine.run();
    const firstResumePoint = engine.getResumePoint();
    expect(firstState.status).toBe('aborted');
    expect(firstResumePoint?.stack.map((entry) => entry.step)).toEqual(['delegate', 'reviewers']);

    cleanupWorkflowEngine(engine);
    engine = null;
    writeDynamicChild('backend');
    vi.resetAllMocks();
    applyDefaultMocks();
    vi.mocked(mockRuleEvaluation).mockImplementation((_step, selection) => ({
      index: 0,
      method: selection === undefined ? 'aggregate' : 'phase3_tag',
    }));
    mockRunAgentSequence([
      makeResponse({
        content: '',
        structuredOutput: { selected_ids: ['backend'], rationale: 'Use the current pool after resume.' },
      }),
      makeResponse({ persona: 'architecture', content: 'approved' }),
      makeResponse({ persona: 'backend', content: 'approved' }),
    ]);
    engine = new WorkflowEngine(config, tmpDir, 'Resume nested dynamic selection', createWorkflowCallOptions(tmpDir, {
      initialIteration: firstState.iteration,
      startStep: 'delegate',
      resumePoint: firstResumePoint,
      selectorProvider,
    }));

    const resumedState = await engine.run();
    const resumedSelections = [...resumedState.dynamicParallelSelections.values()];
    const calledPersonas = vi.mocked(runAgent).mock.calls.map(([persona]) => persona);

    expect(resumedState.status, resumedState.lastOutput?.content).toBe('completed');
    expect(calledPersonas).toEqual([undefined, 'architecture', 'backend']);
    expect(resumedSelections).toHaveLength(1);
    expect(resumedSelections[0]).toMatchObject({
      selected_pool_ids: ['backend'],
      effective_selection_ids: ['architecture', 'backend'],
    });
  });

  it('parallel sibling workflow_call child Engines retain both canonical selections in run-local state', async () => {
    const writeDynamicChild = (name: string, selectedPoolId: string) => writeWorkflow(tmpDir, `shared/${name}.yaml`, `name: shared/${name}
subworkflow:
  callable: true
initial_step: reviewers
steps:
  - name: reviewers
    parallel:
      fixed:
        - name: architecture
          persona: architecture-${name}
          instruction: Review architecture
          rules:
            - condition: approved
      pool:
        - name: ${selectedPoolId}
          persona: ${selectedPoolId}
          description: Review ${selectedPoolId} changes
          instruction: Review ${selectedPoolId}
          rules:
            - condition: approved
    rules:
      - condition: all("approved")
        next: COMPLETE
`);
    writeDynamicChild('left', 'frontend');
    writeDynamicChild('right', 'backend');
    const config = createParentWorkflow(tmpDir, {
      name: 'parent-parallel-dynamic-selections',
      initial_step: 'delegates',
      max_steps: 5,
      steps: [{
        name: 'delegates',
        parallel: [
          { name: 'left-call', kind: 'workflow_call', call: 'shared/left', rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }] },
          { name: 'right-call', kind: 'workflow_call', call: 'shared/right', rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }] },
        ],
        rules: [{ condition: 'all("COMPLETE")', next: 'COMPLETE' }],
      }],
    });
    vi.mocked(runAgent).mockImplementation(async (persona, prompt, options) => {
      options?.onPromptResolved?.({ systemPrompt: typeof persona === 'string' ? persona : '', userInstruction: prompt });
      const selectedId = options?.outputSchema !== undefined
        && JSON.stringify(options.outputSchema).includes('backend')
        ? 'backend'
        : 'frontend';
      return makeResponse({
        persona: typeof persona === 'string' ? persona : 'selector',
        content: 'approved',
        ...(options?.outputSchema === undefined
          ? {}
          : { structuredOutput: { selected_ids: [selectedId], rationale: 'Required review.' } }),
      });
    });
    vi.mocked(mockRuleEvaluation).mockImplementation((_step, selection) => ({
      index: 0,
      method: selection === undefined ? 'aggregate' : 'phase3_tag',
    }));
    engine = new WorkflowEngine(config, tmpDir, 'Review frontend and backend changes', createWorkflowCallOptions(tmpDir, {
      selectorProvider: { provider: 'mock', providerOptions: {} },
    }));
    const state = await engine.run();
    const selections = [...state.dynamicParallelSelections.values()];

    expect(state.status, state.lastOutput?.content).toBe('completed');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(6);
    expect(selections.map((selection) => selection.selected_pool_ids)).toEqual(expect.arrayContaining([
      ['frontend'],
      ['backend'],
    ]));
    expect(new Set(selections.map((selection) => selection.identity)).size).toBe(2);
  });

});
