import { WorkflowStepRawSchema, LoopMonitorJudgeSchema } from '../core/models/index.js';
import { doctorWorkflowCommand } from '../features/workflowAuthoring/doctor.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { resolveDeclaredReportInputs } from '../core/workflow/instruction/declared-report-inputs.js';
import { WorkflowCallInvocationIndex } from '../core/workflow/workflow-call-invocation-index.js';
import { WorkflowStepParticipationIndex } from '../core/workflow/workflow-step-participation-index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadWorkflowFromFile } from '../infra/config/loaders/workflowFileLoader.js';
import { resolveWorkflowCallTarget } from '../infra/config/loaders/workflowCallResolver.js';
import { getAllParallelSubSteps, type WorkflowConfig, type WorkflowStep } from '../core/models/types.js';
import { getBuiltinWorkflowsDir } from '../infra/config/paths.js';
import { invalidateAllResolvedConfigCache, invalidateGlobalConfigCache } from '../infra/config/index.js';
import { InstructionBuilder } from '../core/workflow/instruction/InstructionBuilder.js';
import { ReportInstructionBuilder } from '../core/workflow/instruction/ReportInstructionBuilder.js';
import { makeInstructionContext, makeStep } from './test-helpers.js';
import { ReportExecutionStore } from '../core/workflow/report-execution-store.js';
import { readFileSync, statSync } from 'node:fs';
import { buildWorkflowStepParticipationIdentity } from '../core/workflow/workflow-step-participation-index.js';
import { getWorkflowReference } from '../core/workflow/workflow-reference.js';
import { reportInputNames } from '../core/workflow/report-input-contract.js';
import type { WorkflowCallResolver } from '../core/workflow/types.js';
import { buildWorkflowCallNamespaceSegment } from '../core/workflow/workflow-call-namespace.js';
import { reportInputEntries } from '../core/models/workflow-report-input.js';

describe('builtin implementation report input contracts', () => {
  let root: string;
  let originalConfigDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-report-contracts-'));
    originalConfigDir = process.env.TAKT_CONFIG_DIR;
    process.env.TAKT_CONFIG_DIR = join(root, 'global');
    mkdirSync(join(root, '.takt'));
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
  });

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.TAKT_CONFIG_DIR;
    else process.env.TAKT_CONFIG_DIR = originalConfigDir;
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  for (const language of ['ja', 'en'] as const) {
    it('passes the actual parent decision and its history into the builtin fix plan (' + language + ')', () => {
      writeFileSync(join(root, '.takt', 'config.yaml'), `language: ${language}\n`);
      const workflow = loadWorkflowFromFile(join(getBuiltinWorkflowsDir(language), 'peer-review.yaml'), root);
      const call = workflow.steps.find((step) => step.name === 'remediation')!;
      expect(call.kind).toBe('workflow_call');
      if (call.kind !== 'workflow_call') throw new Error('Expected remediation call');
      const child = resolveWorkflowCallTarget(workflow, call, root)!;
      const planner = child.steps.find((step) => step.name === 'fix-plan')!;
      const state = createInitialState(workflow, { projectCwd: root });
      const participation = new WorkflowStepParticipationIndex(new Map());
      const store = new ReportExecutionStore(root);
      const identity = buildWorkflowStepParticipationIdentity(getWorkflowReference(workflow), 'review-adjudication', []);
      for (const content of ['PRIOR-DECISION-ONLY', 'CURRENT-DECISION-ONLY']) {
        const id = store.begin(identity, 'review-adjudication', root, ['review-resolution.md']);
        writeFileSync(join(root, 'review-resolution.md'), content);
        store.capture(root, 'review-resolution.md', content);
        store.finish(id, true);
      }
      participation.record(workflow, 'review-adjudication', [], ['review-resolution.md']);
      state.stepOutputs.set('review-adjudication', { persona: 'review-adjudication', status: 'done', content: 'done', timestamp: new Date(0) });
      const inputs = resolveDeclaredReportInputs(call, {
        workflow, state, projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
        sharedRuntime: { startedAtMs: 0, reportExecutions: store, workflowStepParticipationIndex: participation,
          workflowCallInvocationEvidence: { kind: 'exact', index: new WorkflowCallInvocationIndex(new Map()) } },
      })!;
      const prepared = new InstructionBuilder(planner, makeInstructionContext({ reportDir: root, language, declaredReportInputs: [inputs] })).prepare();
      expect(prepared.text).toContain('CURRENT-DECISION-ONLY');
      expect(prepared.text).not.toContain('PRIOR-DECISION-ONLY');
      expect(prepared.text).toContain(`execution=${inputs.reports[0]!.execution!.id}`);
      expect(prepared.text).toContain('producer start=3; producer completion=4');
      const history = prepared.injectedReports.find((report) => report.kind === 'history')!;
      expect(history.reference).toBe('review-resolution.md');
      expect(history.content).toContain(store.executions(identity)[0]!.id);
      const pinned = join(root, store.executions(identity)[0]!.reports['review-resolution.md']!);
      expect(history.content).toContain(pinned);
      expect(readFileSync(pinned, 'utf8')).toBe('PRIOR-DECISION-ONLY');
    });

    it('passes the decision that triggered each repair to both the planner and follow-up reviewer (' + language + ')', () => {
      writeFileSync(join(root, '.takt', 'config.yaml'), `language: ${language}\n`);
      const workflow = loadWorkflowFromFile(join(getBuiltinWorkflowsDir(language), 'peer-review.yaml'), root);
      const call = workflow.steps.find((step) => step.name === 'remediation')!;
      if (call.kind !== 'workflow_call') throw new Error('Expected remediation call');
      const planner = resolveWorkflowCallTarget(workflow, call, root)!.steps.find((step) => step.name === 'fix-plan')!;
      const state = createInitialState(workflow, { projectCwd: root });
      const participation = new WorkflowStepParticipationIndex(new Map());
      const store = new ReportExecutionStore(root);
      const record = (producer: string, content: string) => {
        const identity = buildWorkflowStepParticipationIdentity(getWorkflowReference(workflow), producer, []);
        const names = producer === 'final-gate' ? ['review-resolution.md', 'summary.md'] : ['review-resolution.md'];
        const id = store.begin(identity, producer, root, names);
        for (const name of names) {
          const body = name === 'summary.md' ? 'GATE_SUMMARY' : content;
          writeFileSync(join(root, name), body);
          store.capture(root, name, body);
        }
        store.finish(id, true);
        participation.record(workflow, producer, [], names);
        state.stepOutputs.set(producer, { persona: producer, status: 'done', content, timestamp: new Date(0) });
      };
      const followUp = workflow.steps.find((step) => step.name === 'reviewers')!;
      if (followUp.kind !== 'workflow_call') throw new Error('Expected follow-up reviewer call');
      const suite = resolveWorkflowCallTarget(workflow, followUp, root)!;
      const reviewer = suite.steps.flatMap((step) => step.parallel ? getAllParallelSubSteps(step.parallel) : [])
        .find((step) => step.name === 'coding-review')!;
      expect(reviewer).toBeDefined();
      const decision = reportInputEntries(followUp.inputReports)
        .find((entry) => entry.fromStep === 'review-adjudication')!;
      const prepare = (consumer: WorkflowStep, step: WorkflowStep) => {
        const inputs = resolveDeclaredReportInputs(consumer, {
          workflow, state, projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
          sharedRuntime: { startedAtMs: 0, reportExecutions: store, workflowStepParticipationIndex: participation,
            workflowCallInvocationEvidence: { kind: 'exact', index: new WorkflowCallInvocationIndex(new Map()) } },
        })!;
        const text = new InstructionBuilder(step, makeInstructionContext({
          reportDir: root, language, declaredReportInputs: [inputs],
        })).prepare().text;
        expect(text).toContain(`execution=${inputs.reports[0]!.execution!.id}`);
        return text;
      };
      const plan = () => prepare(call, planner);
      const review = () => prepare({ ...followUp, inputReports: [decision] }, reviewer);
      const declined = '# Previous decision\nDeclined guarantee: literal path match\nSource: human review\nReason: two-message usage\nScope: human-turn directory registration';
      record('review-adjudication', declined);
      expect(review()).toContain(declined);
      record('final-gate', 'REJECT_FOUR_FINDINGS');
      const followUpPrompt = review();
      expect(followUpPrompt).toContain('REJECT_FOUR_FINDINGS');
      expect(followUpPrompt).toContain(declined);
      expect(followUpPrompt).not.toContain('GATE_SUMMARY');
      const rejection = plan();
      expect(rejection).toContain('REJECT_FOUR_FINDINGS');
      expect(rejection).toContain(declined);
      expect(rejection).toContain('review-adjudication/review-resolution.md');
      expect(rejection).not.toContain('GATE_SUMMARY');
      const judge = workflow.loopMonitors!.find((monitor) => monitor.cycle.includes('final-gate'))!.judge;
      expect(reportInputEntries(judge.inputReports).find((entry) => entry.fromStep === 'review-adjudication'))
        .toEqual(reportInputEntries(call.inputReports)[0]);

      record('review-adjudication', 'NEXT_ROUND_FINDING');
      const nextReview = review();
      expect(nextReview).toContain('NEXT_ROUND_FINDING');
      expect(nextReview).not.toContain('REJECT_FOUR_FINDINGS');
      const next = plan();
      expect(next).toContain('NEXT_ROUND_FINDING');
      expect(next).not.toContain('REJECT_FOUR_FINDINGS');

      const gate = buildWorkflowStepParticipationIdentity(getWorkflowReference(workflow), 'final-gate', []);
      store.begin(gate, 'final-gate', root, ['review-resolution.md']);
      expect(plan).toThrow(/incomplete/);
      expect(review).toThrow(/incomplete/);
    });

    it('resolves builtin report input declarations (' + language + ')', () => {
      writeFileSync(join(root, '.takt', 'config.yaml'), `language: ${language}\n`);
      const resolver: WorkflowCallResolver = ({ parentWorkflow, step }) => resolveWorkflowCallTarget(parentWorkflow, step, root);
      const context = { projectCwd: root, lookupCwd: root, workflowCallResolver: resolver };
      for (const name of ['simple', 'simple-core', 'simple-mini', 'peer-review', 'review-fix-backend', 'review-fix-backend-cqrs', 'review-fix-dual', 'review-fix-dual-cqrs', 'review-fix-frontend', 'development-remediation', 'development-remediation-dynamic', 'review-remediation', 'mini-core', 'workflow-maker']) {
        const workflow = loadWorkflowFromFile(join(getBuiltinWorkflowsDir(language), `${name}.yaml`), root);
        for (const step of workflow.steps) expect(() => reportInputNames(workflow, step, context)).not.toThrow();
        for (const monitor of workflow.loopMonitors ?? []) {
          expect(() => reportInputNames(workflow, { name: '_judge', inputReports: monitor.judge.inputReports }, context)).not.toThrow();
        }
      }
    });

    it.each(['default', 'simple', 'simple-mini', 'frontend-mini', 'maintenance', 'takt-default-team'])
      ('shares the evidence format between work and reports for %s (' + language + ')', (name) => {
        writeFileSync(join(root, '.takt', 'config.yaml'), `language: ${language}\n`);
        const workflow = loadWorkflowFromFile(join(getBuiltinWorkflowsDir(language), `${name}.yaml`), root);
        const workflows: WorkflowConfig[] = [];
        const pending = [workflow];
        const visited = new Set<string>();
        while (pending.length > 0) {
          const current = pending.pop()!;
          if (visited.has(current.name)) continue;
          visited.add(current.name);
          workflows.push(current);
          for (const step of current.steps) {
            if (step.kind !== 'workflow_call') continue;
            const child = resolveWorkflowCallTarget(current, step, root);
            expect(child).not.toBeNull();
            if (child) pending.push(child);
          }
        }
        const implementationSteps = workflows.flatMap((entry) => entry.steps)
          .filter((step) => step.outputContracts?.some((entry) => entry.name === 'implementation-report.md'));
        expect(implementationSteps.length).toBeGreaterThan(0);
        for (const step of implementationSteps) {
          const contract = step.outputContracts!.find((entry) => entry.name === 'implementation-report.md')!;
          expect(contract.format).toBeTruthy();
          expect(contract.order).toBeTruthy();
          const context = makeInstructionContext({
            cwd: root, projectCwd: root, language, reportDir: join(root, 'reports'),
            userInputs: ['Withdraw the obsolete obligation.'],
          });
          const prepared = new InstructionBuilder(step, context).prepare();
          const report = new ReportInstructionBuilder(step, {
            cwd: root, language, reportDir: context.reportDir!, stepIteration: 1,
            targetFile: 'implementation-report.md', reportInputs: prepared.reportInputs,
          }).build();
          expect(prepared.text).toContain(contract.format);
          expect(prepared.text).toContain(contract.order!);
          expect(report).toContain(contract.format);
          expect(report).toContain(contract.order!);
          expect(report).toContain(JSON.stringify(context.userInputs));
        }
      });
  }
});

describe('multiple report input declarations', () => {
  let root: string;
  let originalConfigDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-multiple-report-inputs-'));
    originalConfigDir = process.env.TAKT_CONFIG_DIR;
    process.env.TAKT_CONFIG_DIR = join(root, 'global');
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
  });

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.TAKT_CONFIG_DIR;
    else process.env.TAKT_CONFIG_DIR = originalConfigDir;
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  function declaration(fromStep: string, reports: string[] | 'all', optional = false) {
    return { from_step: fromStep, reports, ...(optional ? { optional_if_unrun: true } : {}) };
  }

  function rawWorkflow(inputs: unknown) {
    return {
      name: 'multiple-inputs', initial_step: 'remediation', max_steps: 10,
      steps: [
        { name: 'remediation', output_contracts: { report: [{ name: 'fix-plan.md', format: '# Plan\nWrite the plan.' }] },
          rules: [{ condition: 'done', next: 'adjudicate' }] },
        { name: 'adjudicate', output_contracts: { report: [{ name: 'resolution.md', format: '# Resolution\nWrite the resolution.' }] },
          rules: [{ condition: 'done', next: 'consumer' }] },
        { name: 'consumer', input_reports: inputs,
          instruction: 'PLAN-BEGIN\n{report:fix-plan.md}\nPLAN-END\nRESOLUTION-BEGIN\n{report:resolution.md}\nRESOLUTION-END',
          rules: [{ condition: 'done', next: 'COMPLETE' }] },
      ],
    };
  }

  function saveWorkflow(raw: unknown): string {
    const path = join(root, 'workflow.yaml');
    writeFileSync(path, JSON.stringify(raw));
    return path;
  }

  function runtime(inputs: unknown, executed: readonly string[]) {
    const config = loadWorkflowFromFile(saveWorkflow(rawWorkflow(inputs)), root);
    const state = createInitialState(config, { projectCwd: root });
    const participation = new WorkflowStepParticipationIndex(new Map());
    for (const name of executed) {
      const file = name === 'remediation' ? 'fix-plan.md' : 'resolution.md';
      participation.record(config, name, [], [file]);
      state.stepOutputs.set(name, { persona: name, status: 'done', content: 'done', timestamp: new Date(0) });
      writeFileSync(join(root, file), `BODY-${name}`);
    }
    const consumer = config.steps.find((step) => step.name === 'consumer')!;
    const resolve = () => resolveDeclaredReportInputs(consumer, {
      workflow: config, state,
      sharedRuntime: {
        startedAtMs: 0,
        workflowCallInvocationEvidence: { kind: 'exact', index: new WorkflowCallInvocationIndex(new Map()) },
        workflowStepParticipationIndex: participation,
      },
      projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
    });
    return { consumer, resolve };
  }

  it.each(['agent', 'workflow_call', 'parallel child'] as const)('accepts array inputs with per-source history on a %s', (kind) => {
    const input = [
      { ...declaration('remediation', ['fix-plan.md']), history: { previous: 2 } },
      declaration('adjudicate', ['resolution.md'], true),
    ];
    const common = { name: 'consumer', input_reports: input, rules: [{ condition: 'done', next: 'COMPLETE' }] };
    const raw = kind === 'workflow_call'
      ? { ...common, kind: 'workflow_call', call: 'child', rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }] }
      : kind === 'parallel child'
        ? { name: 'parallel', parallel: [common], rules: [{ condition: 'all("done")', next: 'COMPLETE' }] }
        : common;
    expect(WorkflowStepRawSchema.safeParse(raw).success).toBe(true);
    const normalized = loadWorkflowFromFile(saveWorkflow({ name: 'normalize-inputs', steps: [raw] }), root).steps[0]!;
    const target = kind === 'parallel child' && Array.isArray(normalized.parallel) ? normalized.parallel[0] : normalized;
    expect(target).toMatchObject({ inputReports: [
      { fromStep: 'remediation', reports: ['fix-plan.md'], history: { previous: 2 } },
      { fromStep: 'adjudicate', reports: ['resolution.md'], optionalIfUnrun: true },
    ] });
  });

  it.each([
    { kind: 'empty', inputs: [] },
    { kind: 'negative previous', inputs: [{ ...declaration('remediation', ['fix-plan.md']), history: { previous: -1 } }] },
    { kind: 'fractional previous', inputs: [{ ...declaration('remediation', ['fix-plan.md']), history: { previous: 1.5 } }] },
    { kind: 'unknown history key', inputs: [{ ...declaration('remediation', ['fix-plan.md']), history: { previous: 2, limit: 8000 } }] },
  ])
    ('rejects an invalid input array: $kind', ({ inputs }) => {
      expect(WorkflowStepRawSchema.safeParse({ name: 'consumer', input_reports: inputs }).success).toBe(false);
    });

  it('normalizes a single source with history and preserves the legacy single source', () => {
    for (const history of [undefined, { previous: 0 }, { previous: 2 }]) {
      const raw = declaration('remediation', ['fix-plan.md'], true);
      const config = loadWorkflowFromFile(saveWorkflow(rawWorkflow({ ...raw, ...(history ? { history } : {}) })), root);
      expect(config.steps[2]?.inputReports).toEqual({
        fromStep: 'remediation', reports: ['fix-plan.md'], optionalIfUnrun: true,
        ...(history ? { history } : {}),
      });
    }
  });

  it('selects one completed reviewer execution and exposes its fixed report version', () => {
    const raw = {
      name: 'review-handoff', initial_step: 'initial', max_steps: 10,
      steps: [
        { name: 'initial', output_contracts: { report: [{ name: 'review.md', format: '# Review' }] },
          rules: [{ condition: 'done', next: 'adjudicate' }] },
        { name: 'follow-up', output_contracts: { report: [{ name: 'review.md', format: '# Review' }] },
          rules: [{ condition: 'done', next: 'adjudicate' }] },
        { name: 'adjudicate', input_reports: { from_step: 'follow-up', fallback_from_step: 'initial',
          reports: ['review.md'], optional_if_unrun: true },
          rules: [{ condition: 'done', next: 'follow-up' }] },
      ],
    };
    const workflow = loadWorkflowFromFile(saveWorkflow(raw), root);
    const state = createInitialState(workflow, { projectCwd: root });
    const participation = new WorkflowStepParticipationIndex(new Map());
    const store = new ReportExecutionStore(root);
    const resolve = () => resolveDeclaredReportInputs(workflow.steps[2]!, {
      workflow, state, projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
      sharedRuntime: { startedAtMs: 0, reportExecutions: store, workflowStepParticipationIndex: participation,
        workflowCallInvocationEvidence: { kind: 'exact', index: new WorkflowCallInvocationIndex(new Map()) } },
    })!;
    const complete = (stepName: string, body: string) => {
      const identity = buildWorkflowStepParticipationIdentity(getWorkflowReference(workflow), stepName, []);
      const execution = store.begin(identity, stepName, root, ['review.md']);
      writeFileSync(join(root, 'review.md'), body);
      store.capture(root, 'review.md', body);
      store.finish(execution, true);
      participation.record(workflow, stepName, [], ['review.md']);
      state.stepOutputs.set(stepName, { persona: stepName, status: 'done', content: body, timestamp: new Date(0) });
    };

    complete('initial', 'INITIAL-FINDING');
    rmSync(join(root, 'review.md'));
    const first = resolve().reports[0]!;
    expect(first).toMatchObject({ producer: 'initial', content: 'INITIAL-FINDING' });
    expect(readFileSync(first.path!, 'utf8')).toBe('INITIAL-FINDING');

    state.stepOutputs.set('follow-up', { persona: 'follow-up', status: 'done', content: 'started', timestamp: new Date(0) });
    expect(resolve).toThrow(/incomplete/);

    complete('follow-up', 'CURRENT-FINDING');
    const second = resolve().reports[0]!;
    expect(second).toMatchObject({ producer: 'follow-up', content: 'CURRENT-FINDING' });
    expect(readFileSync(second.path!, 'utf8')).toBe('CURRENT-FINDING');
    const prompt = new InstructionBuilder(workflow.steps[2]!, makeInstructionContext({
      reportDir: root, declaredReportInputs: [resolve()],
    })).prepare().text;
    expect(prompt).toContain(second.path);
    expect(prompt).toContain(`execution=${second.execution!.id}`);
  });

  it('compares full fallback contracts for an unrun nested optional source with a partial selection', () => {
    const contracts = [{ name: 'review.md', format: '# Review' }, { name: 'summary.md', format: '# Summary' }];
    writeFileSync(join(root, 'child.yaml'), JSON.stringify({
      name: 'child', subworkflow: { callable: true }, initial_step: 'write',
      steps: [{ name: 'write', output_contracts: { report: contracts },
        rules: [{ condition: 'done', next: 'COMPLETE' }] }],
    }));
    const workflow = loadWorkflowFromFile(saveWorkflow({
      name: 'partial-fallback', initial_step: 'primary', max_steps: 10,
      steps: [
        { name: 'primary', kind: 'workflow_call', call: './child.yaml',
          rules: [{ condition: 'COMPLETE', next: 'fallback' }] },
        { name: 'fallback', output_contracts: { report: contracts },
          rules: [{ condition: 'done', next: 'consume' }] },
        { name: 'consume', input_reports: { from_step: 'primary', fallback_from_step: 'fallback',
          reports: ['review.md'], optional_if_unrun: true },
          rules: [{ condition: 'done', next: 'COMPLETE' }] },
      ],
    }), root);
    const state = createInitialState(workflow, { projectCwd: root });
    const participation = new WorkflowStepParticipationIndex(new Map());
    const store = new ReportExecutionStore(root);
    const identity = buildWorkflowStepParticipationIdentity(getWorkflowReference(workflow), 'fallback', []);
    const execution = store.begin(identity, 'fallback', root, ['review.md', 'summary.md']);
    for (const name of ['review.md', 'summary.md']) {
      writeFileSync(join(root, name), `FALLBACK-${name}`);
      store.capture(root, name, `FALLBACK-${name}`);
    }
    store.finish(execution, true);
    participation.record(workflow, 'fallback', [], ['review.md', 'summary.md']);
    state.stepOutputs.set('fallback', { persona: 'fallback', status: 'done', content: 'done', timestamp: new Date(0) });
    const context = {
      workflow, state, projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
      workflowCallResolver: ({ parentWorkflow, step }: Parameters<WorkflowCallResolver>[0]) =>
        resolveWorkflowCallTarget(parentWorkflow, step, root),
      sharedRuntime: { startedAtMs: 0, reportExecutions: store, workflowStepParticipationIndex: participation,
        workflowCallInvocationEvidence: { kind: 'exact' as const, index: new WorkflowCallInvocationIndex(new Map()) } },
    };
    const selected = resolveDeclaredReportInputs(workflow.steps[2]!, context)!;
    expect(selected.declaredNames).toEqual(['review.md']);
    expect(selected.reports[0]).toMatchObject({ producer: 'fallback', content: 'FALLBACK-review.md' });
    const all = resolveDeclaredReportInputs({ name: 'consume-all', inputReports: {
      fromStep: 'primary', fallbackFromStep: 'fallback', reports: 'all', optionalIfUnrun: true,
    } }, context)!;
    expect(all.declaredNames).toEqual(['review.md', 'summary.md']);
    expect(all.reports.map((entry) => entry.content)).toEqual(['FALLBACK-review.md', 'FALLBACK-summary.md']);

    writeFileSync(join(root, 'short-child.yaml'), JSON.stringify({
      name: 'short-child', subworkflow: { callable: true }, initial_step: 'write',
      steps: [{ name: 'write', output_contracts: { report: [contracts[0]] },
        rules: [{ condition: 'done', next: 'COMPLETE' }] }],
    }));
    const mismatched = loadWorkflowFromFile(saveWorkflow({
      name: 'mismatched-fallback', initial_step: 'primary', max_steps: 10,
      steps: [
        { name: 'primary', kind: 'workflow_call', call: './short-child.yaml', rules: [{ condition: 'COMPLETE', next: 'consume' }] },
        { name: 'fallback', output_contracts: { report: contracts }, rules: [{ condition: 'done', next: 'consume' }] },
        { name: 'consume', input_reports: { from_step: 'primary', fallback_from_step: 'fallback',
          reports: ['review.md'], optional_if_unrun: true }, rules: [{ condition: 'done', next: 'COMPLETE' }] },
      ],
    }), root);
    expect(() => reportInputNames(mismatched, mismatched.steps[2]!, context)).toThrow(/different report contract/);
  });

  it('supplies only the preceding completed decision as a fixed history reference', () => {
    const raw = {
      name: 'decision-handoff', initial_step: 'adjudicate', max_steps: 10,
      steps: [{ name: 'adjudicate', input_reports: { from_step: 'adjudicate', reports: ['resolution.md'],
        previous_only: true, history: { previous: 1 } },
        output_contracts: { report: [{ name: 'resolution.md', format: '# Resolution' }] },
        rules: [{ condition: 'done', next: 'COMPLETE' }] }],
    };
    const workflow = loadWorkflowFromFile(saveWorkflow(raw), root);
    const store = new ReportExecutionStore(root);
    const state = createInitialState(workflow, { projectCwd: root });
    const participation = new WorkflowStepParticipationIndex(new Map());
    const identity = buildWorkflowStepParticipationIdentity(getWorkflowReference(workflow), 'adjudicate', []);
    const resolve = () => resolveDeclaredReportInputs(workflow.steps[0]!, {
      workflow, state, projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
      sharedRuntime: { startedAtMs: 0, reportExecutions: store, workflowStepParticipationIndex: participation,
        workflowCallInvocationEvidence: { kind: 'exact', index: new WorkflowCallInvocationIndex(new Map()) } },
    })!;
    expect(resolve().reports[0]?.content).toContain('0 / 1');
    const prior = store.begin(identity, 'adjudicate', root, ['resolution.md']);
    store.capture(root, 'resolution.md', 'PRIOR-DECISION');
    store.finish(prior, true);
    const active = store.begin(identity, 'adjudicate', root, ['resolution.md']);
    store.capture(root, 'resolution.md', 'UNFINISHED-DECISION');
    const result = resolve().reports[0]!;
    expect(result.content).toContain(prior);
    expect(result.content).toContain('path=');
    expect(result.content).not.toContain(active);
    expect(result.content).not.toContain('UNFINISHED-DECISION');
  });

  it('resolves a nested self-reference from its latest completed execution only', () => {
    writeFileSync(join(root, 'child.yaml'), JSON.stringify({
      name: 'child', subworkflow: { callable: true }, initial_step: 'write',
      steps: [{ name: 'write', output_contracts: { report: [{ name: 'review.md', format: '# Review' }] },
        rules: [{ condition: 'done', next: 'COMPLETE' }] }],
    }));
    const workflow = loadWorkflowFromFile(saveWorkflow({
      name: 'nested-decision', initial_step: 'adjudicate', max_steps: 10,
      steps: [{ name: 'adjudicate', kind: 'workflow_call', call: './child.yaml',
        input_reports: { from_step: 'adjudicate', reports: ['review.md'], previous_only: true },
        rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }] }],
    }), root);
    const store = new ReportExecutionStore(root);
    const identity = buildWorkflowStepParticipationIdentity(getWorkflowReference(workflow), 'adjudicate', []);
    const resolve = () => resolveDeclaredReportInputs(workflow.steps[0]!, {
      workflow, state: createInitialState(workflow, { projectCwd: root }),
      projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
      workflowCallResolver: ({ parentWorkflow, step }) => resolveWorkflowCallTarget(parentWorkflow, step, root),
      sharedRuntime: { startedAtMs: 0, reportExecutions: store,
        workflowStepParticipationIndex: new WorkflowStepParticipationIndex(new Map()),
        workflowCallInvocationEvidence: { kind: 'exact', index: new WorkflowCallInvocationIndex(new Map()) } },
    })!;
    const childReportDir = (occurrence: number) => join(root, 'subworkflows',
      buildWorkflowCallNamespaceSegment('adjudicate', 'child', occurrence));
    const previous = store.begin(identity, 'adjudicate', root, ['review.md']);
    store.capture(childReportDir(1), 'review.md', 'PREVIOUS-NESTED-REVIEW');
    store.finish(previous, true);
    const unfinished = store.begin(identity, 'adjudicate', root, ['review.md']);
    store.capture(childReportDir(2), 'review.md', 'UNFINISHED-NESTED-REVIEW');
    const selected = resolve().reports[0]!;
    expect(selected.content).toContain('PREVIOUS-NESTED-REVIEW');
    expect(selected.content).not.toContain('UNFINISHED-NESTED-REVIEW');
    expect(selected.execution?.id).toContain(previous);
    expect(selected.execution?.id).not.toContain(unfinished);
    expect(readFileSync(selected.path!, 'utf8')).toBe('PREVIOUS-NESTED-REVIEW');

    const ambiguous = store.begin(identity, 'adjudicate', root, ['review.md']);
    store.capture(childReportDir(3), 'review.md', 'THIRD-NESTED-REVIEW');
    store.capture(join(root, 'subworkflows', buildWorkflowCallNamespaceSegment('other', 'child', 3)),
      'review.md', 'OTHER-NESTED-REVIEW');
    store.finish(ambiguous, true);
    expect(resolve).toThrow(/ambiguous/);
  });

  it('does not fill a missing report in the latest completed decision from an older execution', () => {
    const raw = {
      name: 'decision-pair', initial_step: 'adjudicate', max_steps: 10,
      steps: [{ name: 'adjudicate', input_reports: { from_step: 'adjudicate',
        reports: ['a.md', 'b.md'], previous_only: true },
        output_contracts: { report: [{ name: 'a.md', format: '# A' }, { name: 'b.md', format: '# B' }] },
        rules: [{ condition: 'done', next: 'COMPLETE' }] }],
    };
    const workflow = loadWorkflowFromFile(saveWorkflow(raw), root);
    const store = new ReportExecutionStore(root);
    const identity = buildWorkflowStepParticipationIdentity(getWorkflowReference(workflow), 'adjudicate', []);
    const first = store.begin(identity, 'adjudicate', root, ['a.md', 'b.md']);
    store.capture(root, 'a.md', 'FIRST-A');
    store.capture(root, 'b.md', 'FIRST-B');
    store.finish(first, true);
    const second = store.begin(identity, 'adjudicate', root, ['a.md', 'b.md']);
    store.capture(root, 'a.md', 'SECOND-A');
    store.finish(second, true);
    expect(() => resolveDeclaredReportInputs(workflow.steps[0]!, {
      workflow, state: createInitialState(workflow, { projectCwd: root }),
      projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
      sharedRuntime: { startedAtMs: 0, reportExecutions: store,
        workflowStepParticipationIndex: new WorkflowStepParticipationIndex(new Map()),
        workflowCallInvocationEvidence: { kind: 'exact', index: new WorkflowCallInvocationIndex(new Map()) } },
    })).toThrow(/Current report "b.md" is missing from execution/);
  });

  it('passes both producer bodies into their own positions in the complete prompt', () => {
    const f = runtime([declaration('remediation', ['fix-plan.md']), declaration('adjudicate', ['resolution.md'])],
      ['remediation', 'adjudicate']);
    const text = new InstructionBuilder(f.consumer, makeInstructionContext({
      reportDir: root, declaredReportInputs: [f.resolve()!],
    })).prepare().text;
    expect(text).toContain('PLAN-BEGIN\nBODY-remediation\nPLAN-END');
    expect(text).toContain('RESOLUTION-BEGIN\nBODY-adjudicate\nRESOLUTION-END');
  });

  it('omits only an unrun optional producer and retains the mandatory producer', () => {
    const f = runtime([declaration('remediation', ['fix-plan.md'], true), declaration('adjudicate', ['resolution.md'])],
      ['adjudicate']);
    expect(f.resolve()?.reports.map(({ reference, content }) => ({ reference, content })))
      .toEqual([{ reference: 'resolution.md', content: 'BODY-adjudicate' }]);
  });

  it('does not let an optional producer suppress an unrun mandatory producer', () => {
    const f = runtime([declaration('remediation', ['fix-plan.md'], true), declaration('adjudicate', ['resolution.md'])], []);
    expect(f.resolve).toThrow();
  });

  it('does not treat an executed optional producer with a missing report as unrun', () => {
    const f = runtime([declaration('remediation', ['fix-plan.md'], true), declaration('adjudicate', ['resolution.md'])],
      ['remediation', 'adjudicate']);
    rmSync(join(root, 'fix-plan.md'));
    expect(f.resolve).toThrow();
  });

  it('accepts non-overlapping producer declarations through workflow doctor', async () => {
    const file = saveWorkflow(rawWorkflow([declaration('remediation', ['fix-plan.md']), declaration('adjudicate', ['resolution.md'])]));
    await expect(doctorWorkflowCommand([file], root)).resolves.toBeUndefined();
  });

  it.each(['named', 'all', 'optional unrun'] as const)('rejects overlapping %s declarations in doctor and at runtime without a placeholder', async (mode) => {
    const inputs = [declaration('remediation', mode === 'all' ? 'all' : ['fix-plan.md'], mode === 'optional unrun'),
      declaration('adjudicate', mode === 'all' ? 'all' : ['fix-plan.md'])];
    const raw = rawWorkflow(inputs);
    raw.steps[1]!.output_contracts = { report: [{ name: 'fix-plan.md', format: '# Other plan\nWrite the plan.' }] };
    raw.steps[2]!.instruction = 'Consume the declared inputs';
    const file = saveWorkflow(raw);
    await expect(doctorWorkflowCommand([file], root)).rejects.toThrow();
    const config = loadWorkflowFromFile(file, root);
    const state = createInitialState(config, { projectCwd: root });
    const participation = new WorkflowStepParticipationIndex(new Map());
    for (const name of mode === 'optional unrun' ? ['adjudicate'] : ['remediation', 'adjudicate']) {
      participation.record(config, name, [], ['fix-plan.md']);
      state.stepOutputs.set(name, { persona: name, status: 'done', content: 'done', timestamp: new Date(0) });
    }
    writeFileSync(join(root, 'fix-plan.md'), 'SAME-NAME-BODY');
    expect(() => resolveDeclaredReportInputs(config.steps[2]!, {
      workflow: config, state, projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
      sharedRuntime: {
        startedAtMs: 0,
        workflowCallInvocationEvidence: { kind: 'exact', index: new WorkflowCallInvocationIndex(new Map()) },
        workflowStepParticipationIndex: participation,
      },
    })).toThrow();
  });

  it('rejects same public names from different parallel directories in doctor and complete prompt generation', async () => {
    const raw = {
      ...rawWorkflow([]),
      steps: [
        { name: 'remediation', parallel: [
          { name: 'left', output_contracts: { report: [{ name: 'left/review.md', format: '# Review\nWrite the review.' }] } },
          { name: 'right', output_contracts: { report: [{ name: 'right/review.md', format: '# Review\nWrite the review.' }] } },
        ], rules: [{ condition: 'all("done")', next: 'consumer' }] },
        { name: 'consumer', instruction: 'Consume the declared inputs', input_reports: declaration('remediation', 'all'),
          rules: [{ condition: 'done', next: 'COMPLETE' }] },
      ],
    };
    const file = saveWorkflow(raw);
    await expect(doctorWorkflowCommand([file], root)).rejects.toThrow();
    const config = loadWorkflowFromFile(file, root);
    const prepare = () => new InstructionBuilder(config.steps[1]!, makeInstructionContext({
      reportDir: root,
      declaredReportInputs: [resolveDeclaredReportInputs(config.steps[1]!, {
        workflow: config, state: createInitialState(config, { projectCwd: root }),
        projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
        sharedRuntime: {
          startedAtMs: 0,
          workflowCallInvocationEvidence: { kind: 'exact', index: new WorkflowCallInvocationIndex(new Map()) },
          workflowStepParticipationIndex: new WorkflowStepParticipationIndex(new Map()),
        },
      })!],
    })).prepare();
    expect(prepare).toThrow();
  });

  it.each(['step', 'parallel', 'nested workflow'] as const)('rejects duplicate contract paths for an explicitly selected report from a %s in doctor', async (kind) => {
    const contracts = ['left/review.md', 'right/review.md'].map((name) => ({ name, format: '# Review\nWrite the review.' }));
    if (kind === 'nested workflow') {
      writeFileSync(join(root, 'nested.yaml'), JSON.stringify({
        name: 'nested', subworkflow: { callable: true }, steps: [
          { name: 'left', output_contracts: { report: [contracts[0]!] }, rules: [{ condition: 'done', next: 'right' }] },
          { name: 'right', output_contracts: { report: [contracts[1]!] }, rules: [{ condition: 'done', next: 'COMPLETE' }] },
        ],
      }));
    }
    const sources = {
      step: { name: 'remediation', output_contracts: { report: contracts }, rules: [{ condition: 'done', next: 'consumer' }] },
      parallel: { name: 'remediation', parallel: [
        { name: 'left', output_contracts: { report: [contracts[0]!] } },
        { name: 'right', output_contracts: { report: [contracts[1]!] } },
      ], rules: [{ condition: 'all("done")', next: 'consumer' }] },
      'nested workflow': { name: 'remediation', kind: 'workflow_call', call: './nested.yaml', rules: [{ condition: 'COMPLETE', next: 'consumer' }] },
    };
    const raw = {
      ...rawWorkflow([]),
      steps: [sources[kind], { name: 'consumer', instruction: 'Consume the declared inputs',
        input_reports: declaration('remediation', ['review.md']), rules: [{ condition: 'done', next: 'COMPLETE' }] }],
    };
    await expect(doctorWorkflowCommand([saveWorkflow(raw)], root)).rejects.toThrow();
  });

  it('preserves array inputs and history when loading a judge declaration', () => {
    const input = [{ ...declaration('remediation', ['fix-plan.md']), history: { previous: 2 } }];
    const judge = { instruction: '{report:fix-plan.md}\n{report_history:fix-plan.md}', input_reports: input,
      rules: [{ condition: 'done', next: 'COMPLETE' }] };
    expect(LoopMonitorJudgeSchema.parse(judge)).toMatchObject({ input_reports: input });
    const raw = { ...rawWorkflow(declaration('remediation', ['fix-plan.md'])),
      loop_monitors: [{ cycle: ['remediation', 'adjudicate'], threshold: 2, judge }] };
    expect(loadWorkflowFromFile(saveWorkflow(raw), root).loopMonitors?.[0]?.judge).toMatchObject({
      inputReports: [{ fromStep: 'remediation', reports: ['fix-plan.md'], history: { previous: 2 } }],
    });
  });

  it.each([
    { kind: 'an undeclared name', reference: 'unknown.md' },
    { kind: 'a declaration without history', reference: 'fix-plan.md' },
  ])('rejects a step history reference to $kind through workflow doctor', async ({ reference }) => {
    const raw = rawWorkflow(declaration('remediation', ['fix-plan.md']));
    raw.steps[2]!.instruction = `Inspect the prior result\n{report_history:${reference}}`;
    await expect(doctorWorkflowCommand([saveWorkflow(raw)], root)).rejects.toThrow('Workflow validation failed');
  });

  it('rejects an invalid loop monitor judge history reference through workflow doctor', async () => {
    const input = declaration('remediation', ['fix-plan.md']);
    const raw = { ...rawWorkflow(input), loop_monitors: [{
      cycle: ['remediation', 'adjudicate'], threshold: 2,
      judge: { instruction: 'Inspect the prior result\n{report_history:fix-plan.md}', input_reports: input,
        rules: [{ condition: 'done', next: 'COMPLETE' }] },
    }] };
    await expect(doctorWorkflowCommand([saveWorkflow(raw)], root)).rejects.toThrow('Workflow validation failed');
  });

  it.each(['step', 'loop monitor judge'] as const)('accepts a declared history reference on a %s through workflow doctor', async (consumer) => {
    const input = { ...declaration('remediation', ['fix-plan.md']), history: { previous: 2 } };
    const instruction = '{report:fix-plan.md}\n{report_history:fix-plan.md}';
    const raw = {
      ...rawWorkflow(input),
      ...(consumer === 'loop monitor judge' ? { loop_monitors: [{
        cycle: ['remediation', 'adjudicate'], threshold: 2,
        judge: { instruction, input_reports: input, rules: [{ condition: 'done', next: 'COMPLETE' }] },
      }] } : {}),
    };
    raw.steps[2]!.instruction = instruction;
    await expect(doctorWorkflowCommand([saveWorkflow(raw)], root)).resolves.toBeUndefined();
  });

  it.each([false, true])('resolves nested producer report names in doctor (overlap=%s)', async (overlap) => {
    for (const [name, file] of [['first', 'fix-plan.md'], ['second', overlap ? 'fix-plan.md' : 'resolution.md']]) {
      writeFileSync(join(root, `${name}.yaml`), JSON.stringify({
        name, subworkflow: { callable: true }, steps: [{
          name: 'write', output_contracts: { report: [{ name: file, format: '# Report\nWrite the evidence.' }] },
          rules: [{ condition: 'done', next: 'COMPLETE' }],
        }],
      }));
    }
    const raw = {
      ...rawWorkflow([]),
      steps: [
        { name: 'remediation', kind: 'workflow_call', call: './first.yaml', rules: [{ condition: 'COMPLETE', next: 'adjudicate' }] },
        { name: 'adjudicate', kind: 'workflow_call', call: './second.yaml', rules: [{ condition: 'COMPLETE', next: 'consumer' }] },
        { name: 'consumer', instruction: 'Consume the supplied reports',
          input_reports: [declaration('remediation', 'all'), declaration('adjudicate', 'all')],
          rules: [{ condition: 'done', next: 'COMPLETE' }] },
      ],
    };
    const result = doctorWorkflowCommand([saveWorkflow(raw)], root);
    if (overlap) await expect(result).rejects.toThrow();
    else await expect(result).resolves.toBeUndefined();
  });

  it.each([false, true])('checks the alternate cycle boundary only for select_latest=%s', async (latest) => {
    const workflow = rawWorkflow(declaration('adjudicate', ['resolution.md']));
    workflow.steps[0]!.output_contracts!.report[0]!.name = 'resolution.md';
    workflow.steps[2]!.instruction = 'Read the decision\n{report:resolution.md}';
    const raw = { ...workflow, loop_monitors: [{
      cycle: ['adjudicate', 'consumer'], threshold: 2,
      judge: { instruction: 'Inspect progress', input_reports: {
        ...declaration('adjudicate', ['resolution.md']), fallback_from_step: 'remediation',
        ...(latest ? { select_latest: true } : {}),
      }, rules: [{ condition: 'done', next: 'COMPLETE' }] },
    }] };
    const result = doctorWorkflowCommand([saveWorkflow(raw)], root);
    if (latest) await expect(result).rejects.toThrow();
    else await expect(result).resolves.toBeUndefined();
  });

  it('rejects a judge source outside its cycle through workflow doctor', async () => {
    const raw = { ...rawWorkflow(declaration('remediation', ['fix-plan.md'])), loop_monitors: [{
      cycle: ['adjudicate', 'consumer'], threshold: 2,
      judge: { instruction: 'Inspect progress', input_reports: declaration('remediation', ['fix-plan.md']),
        rules: [{ condition: 'done', next: 'COMPLETE' }] },
    }] };
    await expect(doctorWorkflowCommand([saveWorkflow(raw)], root)).rejects.toThrow();
  });
});

describe('primary-first reviewer report selection', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'takt-latest-review-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function runtime() {
    const outputContracts = [{ name: 'review.md', format: 'Review' }];
    const workflow = { name: 'latest-review', initialStep: 'review', maxSteps: 20, steps: [
      makeStep({ name: 'review', outputContracts }),
      makeStep({ name: 'follow-up', outputContracts }),
    ] };
    const state = createInitialState(workflow, { projectCwd: root });
    const participation = new WorkflowStepParticipationIndex(new Map());
    const store = new ReportExecutionStore(root);
    const identity = (name: string) => buildWorkflowStepParticipationIdentity(getWorkflowReference(workflow), name, []);
    const inputReports = { fromStep: 'follow-up', fallbackFromStep: 'review', reports: ['review.md'] };
    const resolve = () => resolveDeclaredReportInputs({ name: 'consume', inputReports }, {
      workflow, state, projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
      sharedRuntime: { startedAtMs: 0, reportExecutions: store, workflowStepParticipationIndex: participation,
        workflowCallInvocationEvidence: { kind: 'exact', index: new WorkflowCallInvocationIndex(new Map()) } },
    })!;
    const record = (name: string, body: string | undefined) => {
      const id = store.begin(identity(name), name, root, ['review.md']);
      if (body !== undefined) {
        writeFileSync(join(root, 'review.md'), body);
        store.capture(root, 'review.md', body);
      }
      store.finish(id, true);
      participation.record(workflow, name, [], ['review.md']);
      state.stepOutputs.set(name, { persona: name, status: 'done', content: 'reviewed', timestamp: new Date(0) });
      return id;
    };
    return { workflow, state, participation, store, identity, resolve, record };
  }

  it('switches from the fallback to the latest primary version in the same run', () => {
    const fixture = runtime();
    fixture.record('review', 'INITIAL');
    expect(fixture.resolve().reports[0]).toMatchObject({ producer: 'review', content: 'INITIAL' });
    fixture.record('follow-up', 'FOLLOW-UP');
    expect(fixture.resolve().reports[0]).toMatchObject({ producer: 'follow-up', content: 'FOLLOW-UP' });
    const latest = fixture.record('follow-up', 'REPLANNED-FOLLOW-UP');
    const otherIdentity = buildWorkflowStepParticipationIdentity(getWorkflowReference(fixture.workflow), 'follow-up', [
      { workflow: 'parent', workflow_ref: 'parent', step: 'delegate', kind: 'workflow_call', occurrence: 2, call_instance: 2 },
    ]);
    const unrelated = fixture.store.begin(otherIdentity, 'follow-up', join(root, 'other'), ['review.md']);
    fixture.store.capture(join(root, 'other'), 'review.md', 'UNRELATED');
    fixture.store.finish(unrelated, true);
    const report = fixture.resolve().reports[0]!;
    expect(report).toMatchObject({ producer: 'follow-up', content: 'REPLANNED-FOLLOW-UP' });
    expect(report.execution?.id).toContain(latest);
    expect(readFileSync(report.path!, 'utf8')).toBe('REPLANNED-FOLLOW-UP');
  });

  it('keeps the primary report even when the fallback ran more recently', () => {
    const fixture = runtime();
    fixture.record('review', 'INITIAL');
    fixture.record('follow-up', 'PRIMARY');
    fixture.record('review', 'NEWER-FALLBACK');
    expect(fixture.resolve().reports[0]).toMatchObject({ producer: 'follow-up', content: 'PRIMARY' });
  });

  it('rejects a primary execution missing its report instead of selecting the fallback', () => {
    const fixture = runtime();
    fixture.record('review', 'OLD-REVIEW');
    fixture.record('follow-up', 'OLD-FOLLOW-UP');
    fixture.record('follow-up', undefined);
    expect(fixture.resolve).toThrow();
  });

  it('selects the inherited primary fixed version even when the saved fallback is newer', () => {
    const fixture = runtime();
    const producers = ['follow-up', 'review'].map((source) => {
      const savedIdentity = buildWorkflowStepParticipationIdentity('previous-definition', source, []);
      const id = fixture.store.begin(savedIdentity, source, root, ['review.md']);
      fixture.store.capture(root, 'review.md', source === 'review' ? 'LATEST-SAVED' : 'EARLIER-SAVED');
      fixture.store.finish(id, true);
      fixture.participation.record(fixture.workflow, source, [], ['review.md']);
      fixture.state.restoredStepIterationNames.add(source);
      return { identity: fixture.identity(source), savedIdentity, reportName: 'review.md', reportPath: 'review.md' };
    });
    fixture.store.restoreInheritedReports(producers);
    expect(fixture.resolve().reports[0]).toMatchObject({ producer: 'follow-up', content: 'EARLIER-SAVED' });
  });

  it.each(['review', 'follow-up'])('rejects duplicate basenames on either latest producer (%s)', (producer) => {
    const workflow = { name: 'latest-review', initialStep: 'review', maxSteps: 20,
      steps: ['review', 'follow-up'].map((name) => makeStep({ name,
        outputContracts: (name === producer ? ['left/review.md', 'right/review.md'] : ['review.md'])
          .map((path) => ({ name: path, format: 'Review' })),
      })) };
    expect(() => reportInputNames(workflow, { name: 'consume', inputReports: {
      fromStep: 'review', fallbackFromStep: 'follow-up', selectLatest: true, reports: ['review.md'],
    } }, { projectCwd: root, lookupCwd: root })).toThrow(/exactly one output/);
  });

  it.each(['review.md', 'decisions/review.md'])('resolves rebound latest producer for %s and rejects missing evidence', (reportName) => {
    const workflow = { name: 'latest-review', initialStep: 'review', maxSteps: 20,
      steps: ['review', 'gate'].map((name) => makeStep({ name, outputContracts: [{ name: reportName, format: 'Review' }] })) };
    const state = createInitialState(workflow, { projectCwd: root });
    const participation = new WorkflowStepParticipationIndex(new Map());
    const store = new ReportExecutionStore(root);
    const producers = ['review', 'gate'].map((name) => {
      const savedIdentity = buildWorkflowStepParticipationIdentity('old', name, []);
      const id = store.begin(savedIdentity, name, root, [reportName]);
      store.capture(root, reportName, name);
      store.finish(id, true);
      participation.record(workflow, name, [], [reportName]);
      state.restoredStepIterationNames.add(name);
      return { identity: buildWorkflowStepParticipationIdentity(getWorkflowReference(workflow), name, []),
        savedIdentity, reportName, reportPath: reportName };
    });
    const resolve = () => {
      const restored = new ReportExecutionStore(root);
      restored.restoreInheritedReports(producers);
      return resolveDeclaredReportInputs({ name: 'consume', inputReports: {
        fromStep: 'review', fallbackFromStep: 'gate', selectLatest: true, reports: ['review.md'],
      } }, { workflow, state, projectCwd: root, lookupCwd: root, reportDir: root, resumeStackPrefix: [],
        sharedRuntime: { startedAtMs: 0, reportExecutions: restored, workflowStepParticipationIndex: participation,
          workflowCallInvocationEvidence: { kind: 'exact', index: new WorkflowCallInvocationIndex(new Map()) } },
      })!;
    };
    expect(resolve().reports).toMatchObject([
      { reference: 'review.md', content: 'gate' },
      { reference: 'review/review.md', content: 'review' },
    ]);
    store.begin(producers[0]!.savedIdentity, 'review', root, [reportName]);
    const retried = store.begin(producers[1]!.savedIdentity, 'gate', root, [reportName]);
    store.capture(root, reportName, 'NEW_GATE');
    store.finish(retried, true);
    expect(resolve().reports).toMatchObject([{ reference: 'review.md', content: 'NEW_GATE' }]);

    const pending = store.begin(producers[1]!.savedIdentity, 'gate', root, [reportName]);
    expect(resolve).toThrow(/incomplete/);
    store.finish(pending, true);
    expect(resolve).toThrow(/Missing required report/);
  });

  it('selects an inherited child report when the workflow-call execution has no report body', () => {
    const child = { name: 'child', initialStep: 'child-review', maxSteps: 5, steps: [
      makeStep({ name: 'child-review', outputContracts: [{ name: 'review.md', format: 'Review' }] }),
    ] };
    const consumer = makeStep({ name: 'consume', inputReports: {
      fromStep: 'delegated-review', fallbackFromStep: 'review', reports: ['review.md'],
    } });
    const workflow = { name: 'latest-call-review', initialStep: 'review', maxSteps: 10, steps: [
      makeStep({ name: 'review', outputContracts: [{ name: 'review.md', format: 'Review' }] }),
      makeStep({ name: 'delegated-review', kind: 'workflow_call', call: 'child' }),
      consumer,
    ] };
    const state = createInitialState(workflow, { projectCwd: root });
    state.restoredStepIterationNames.add('review');
    const participation = new WorkflowStepParticipationIndex(new Map());
    const invocations = new WorkflowCallInvocationIndex(new Map());
    const namespace = buildWorkflowCallNamespaceSegment('delegated-review', child.name, 1);
    invocations.record(workflow, 'delegated-review', [], {
      call_instance: 1, report_namespace_segment: namespace, completed: true,
    });
    const callFrame = {
      workflow: workflow.name,
      workflow_ref: getWorkflowReference(workflow),
      step: 'delegated-review',
      kind: 'workflow_call' as const,
      occurrence: 1,
      call_instance: 1,
    };
    participation.record(child, 'child-review', [callFrame], ['review.md']);
    const store = new ReportExecutionStore(root);
    const savedReviewIdentity = buildWorkflowStepParticipationIdentity('saved-parent', 'review', []);
    const oldReview = store.begin(savedReviewIdentity, 'review', root, ['review.md']);
    store.capture(root, 'review.md', 'FALLBACK-REVIEW');
    store.finish(oldReview, true);
    const childReportDir = join(root, 'subworkflows', namespace);
    const savedChildFrame = { ...callFrame, workflow_ref: 'saved-parent' };
    const savedChildIdentity = buildWorkflowStepParticipationIdentity('saved-child', 'child-review', [savedChildFrame]);
    const childExecution = store.begin(savedChildIdentity, 'child-review', childReportDir, ['review.md']);
    store.capture(childReportDir, 'review.md', 'LATEST-CHILD-REVIEW');
    store.finish(childExecution, true);
    store.restoreInheritedReports([{
      identity: buildWorkflowStepParticipationIdentity(getWorkflowReference(child), 'child-review', [callFrame]),
      savedIdentity: savedChildIdentity,
      reportName: 'review.md',
      reportPath: `subworkflows/${namespace}/review.md`,
    }]);

    const inputs = resolveDeclaredReportInputs(consumer, {
      workflow,
      state,
      sharedRuntime: {
        startedAtMs: 0,
        reportExecutions: store,
        workflowStepParticipationIndex: participation,
        workflowCallInvocationEvidence: { kind: 'exact', index: invocations },
      },
      workflowCallResolver: () => child,
      projectCwd: root,
      lookupCwd: root,
      reportDir: root,
      resumeStackPrefix: [],
    });

    expect(inputs?.reports).toMatchObject([{ producer: 'delegated-review', content: 'LATEST-CHILD-REVIEW' }]);
  });
});

describe('report execution versions', () => {
  let root: string;
  let store: ReportExecutionStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-report-executions-'));
    store = new ReportExecutionStore(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('keeps selected fixed inputs after restart and excludes unfinished, overwritten and later output', () => {
    const identity = (step: string) => buildWorkflowStepParticipationIdentity('workflow', step, []);
    const saved = store.begin(identity('decision'), 'decision', root, ['decision.md']);
    store.capture(root, 'decision.md', 'ADOPTED-DECISION\nAPI_KEY=fixture-secret-key');
    store.finish(saved, true);
    const selected = store.current(identity('decision'), 'decision.md')!;
    const resumed = new ReportExecutionStore(root);
    const evidenceFor = resumed.enableReviewEvidence();
    const publish = (step: string, name: string, body: string, completed = true) => {
      const execution = resumed.begin(identity(step), step, root, [name]);
      resumed.capture(root, name, body, step);
      resumed.finish(execution, completed);
      return execution;
    };
    publish('plan', 'plan.md', 'SUPERSEDED-PLAN');
    publish('plan', 'plan.md', 'INCOMPLETE-PLAN', false);
    const verify = publish('verify', 'verification.md', 'VERIFIED-CONDITION');
    const later = publish('verify', 'verification.md', 'LATER-VERIFICATION');
    writeFileSync(join(root, 'verification.md'), 'OVERWRITTEN-PUBLIC-REPORT');
    const evidence = evidenceFor(resumed.prepareStepReportExecution(verify, [
      { ...selected, reference: 'decision.md', scope: 'declared-producer' },
      { reference: 'public.md', scope: 'declared-producer', content: 'UNVERSIONED-PUBLIC-REPORT', legacyPublicBody: true },
    ]));
    expect(evidence?.reportsAtCompletion).toEqual([expect.objectContaining({
      report: 'verification.md', excerpt: 'VERIFIED-CONDITION',
      execution: expect.objectContaining({ id: expect.stringContaining(verify), producer: 'verify', completionOrder: expect.any(Number) }),
    })]);
    expect(evidence?.reportsAtPreviousCompletion).toEqual([]);
    expect(evidence?.declaredInputs).toEqual([expect.objectContaining({
      report: 'decision.md', excerpt: expect.stringContaining('ADOPTED-DECISION'),
      execution: selected.origin,
    })]);
    const serialized = JSON.stringify(evidence);
    expect(serialized).not.toMatch(/fixture-secret-key|LATER-VERIFICATION|SUPERSEDED-PLAN|INCOMPLETE-PLAN|PUBLIC-REPORT/);
    expect(evidenceFor({ id: later })?.reportsAtPreviousCompletion.map(({ excerpt }) => excerpt))
      .toEqual([expect.stringContaining('ADOPTED-DECISION'), 'VERIFIED-CONDITION']);
  });

  it('uses a declared producer over a same-named output and rejects a producer blocked by a gate', () => {
    const evidenceFor = store.enableReviewEvidence();
    const identity = (step: string) => buildWorkflowStepParticipationIdentity('workflow', step, []);
    const publish = (step: string, report: string, body: string, pending?: true) => {
      const id = store.begin(identity(step), step, root, [report]);
      store.capture(root, report, body, step);
      store.finish(id, true, pending);
      return id;
    };
    publish('selected', 'plan.md', 'SELECTED-PLAN');
    publish('other', 'plan.md', 'DIFFERENT-PLAN');
    const blocked = publish('rejected', 'result.md', 'FAILED-GATE-RESULT', true);
    const id = publish('verify', 'verify.md', 'CHECK-REPORT');
    const evidence = evidenceFor(store.prepareStepReportExecution(id, [
      { ...store.current(identity('selected'), 'plan.md')!, scope: 'declared-producer', reference: 'plan.md' },
      { ...store.current(identity('rejected'), 'result.md')!, scope: 'declared-producer', reference: 'result.md' },
    ]));
    expect(evidence?.declaredInputs.map(({ excerpt }) => excerpt)).toEqual(['SELECTED-PLAN']);
    expect(evidence?.reportsAtCompletion.map(({ excerpt }) => excerpt)).toEqual(['CHECK-REPORT']);
    expect(evidenceFor({ id: blocked })).toBeUndefined();
  });

  it('keeps a rejected report origin ineligible after restoring a completed call for a restart', () => {
    const saved = buildWorkflowStepParticipationIdentity('old-workflow', 'review', []);
    const restart = buildWorkflowStepParticipationIdentity('edited-workflow', 'review', []);
    const leaf = buildWorkflowStepParticipationIdentity('child-workflow', 'adjudicate', []);
    const namespace = `subworkflows/${buildWorkflowCallNamespaceSegment('review', 'child-workflow', 1)}`;
    const reportName = `${namespace}/decision.md`;
    const call = store.begin(saved, 'review', root, []);
    const rejected = store.begin(leaf, 'adjudicate', join(root, namespace), ['decision.md']);
    store.capture(join(root, namespace), 'decision.md', 'REJECTED-BY-GATE', 'adjudicate');
    store.finish(rejected, true, true);
    store.finish(call, true);

    const restored = new ReportExecutionStore(root);
    restored.restoreInheritedReports([{ identity: restart, savedIdentity: saved, reportName, reportPath: reportName }]);
    const input = restored.readInherited(restart, reportName)!;
    expect(input.content).toBe('REJECTED-BY-GATE');
    expect(input.execution?.reviewGatePending).toBeUndefined();
    expect(input.origin).toMatchObject({ id: expect.stringContaining(rejected), reviewGatePending: true });

    const evidenceFor = restored.enableReviewEvidence();
    const consumer = buildWorkflowStepParticipationIdentity('edited-workflow', 'verify', []);
    const id = restored.begin(consumer, 'verify', root, ['verification.md']);
    restored.capture(root, 'verification.md', 'RESTART-CONSUMER', 'verify');
    restored.finish(id, true);
    const evidence = evidenceFor(restored.prepareStepReportExecution(id, [
      { ...input, scope: 'declared-producer', reference: 'decision.md' },
    ]));
    expect(evidence?.declaredInputs).toEqual([]);
    expect(evidence?.reportsAtCompletion.map(({ excerpt }) => excerpt)).toEqual(['RESTART-CONSUMER']);
  });

  it('compares the versions selected by each verification rather than the latest same-named outputs', () => {
    const evidenceFor = store.enableReviewEvidence();
    const prefix = [{
      workflow: 'parent-workflow', workflow_ref: 'parent-workflow', step: 'remediate',
      kind: 'workflow_call' as const, call_instance: 1, occurrence: 1,
    }];
    const identity = (name: string) => buildWorkflowStepParticipationIdentity('repair-workflow', name, prefix);
    const publish = (step: string, report: string, body: string) => {
      const id = store.begin(identity(step), step, root, [report]);
      store.capture(root, report, body, step);
      store.finish(id, true);
      return id;
    };
    const round = (number: number) => {
      publish('choose-plan', 'plan.md', `SELECTED-PLAN-${number}`);
      const plan = store.current(identity('choose-plan'), 'plan.md')!;
      publish('other-plan', 'plan.md', `UNSELECTED-PLAN-${number}`);
      publish('repair', 'result.md', `RESULT-${number}`);
      const result = store.current(identity('repair'), 'result.md')!;
      const id = publish('verify', 'check.md', `CHECK-${number}`);
      const completion = store.prepareStepReportExecution(id, [
        { ...plan, scope: 'declared-producer', reference: 'plan.md' },
        { ...result, scope: 'declared-producer', reference: 'result.md' },
      ]);
      return { completion, plan, result };
    };
    const first = round(1);
    const second = round(2);
    const evidence = evidenceFor(second.completion);
    expect(evidence?.declaredInputs.map(({ excerpt, execution }) => [excerpt, execution.id]))
      .toEqual([['SELECTED-PLAN-2', second.plan.origin.id], ['RESULT-2', second.result.origin.id]]);
    expect(evidence?.reportsAtPreviousCompletion).toEqual([
      expect.objectContaining({ excerpt: 'SELECTED-PLAN-1', execution: first.plan.origin }),
      expect.objectContaining({ excerpt: 'RESULT-1', execution: first.result.origin }),
      expect.objectContaining({ excerpt: 'CHECK-1' }),
    ]);
    expect(JSON.stringify(evidence)).not.toContain('UNSELECTED-PLAN');
  });

  it('finds the previous verified attempt across unfinished and late-completing attempts', () => {
    const evidenceFor = store.enableReviewEvidence();
    const identity = buildWorkflowStepParticipationIdentity('workflow', 'verify', []);
    const publish = (content: string) => {
      const id = store.begin(identity, 'verify', root, ['verification.md']);
      store.capture(root, 'verification.md', content, 'verify');
      return id;
    };
    const previous = publish('PREVIOUS-VERIFICATION');
    store.finish(previous, true);
    store.finish(publish('INTERRUPTED-VERIFICATION'), false);
    const overlapping = publish('LATE-VERIFICATION');
    const current = publish('CURRENT-VERIFICATION');
    store.finish(current, true);

    const precedingReports = () => evidenceFor({ id: current })?.reportsAtPreviousCompletion;
    const expected = [expect.objectContaining({
      excerpt: 'PREVIOUS-VERIFICATION',
      execution: expect.objectContaining({ id: expect.stringContaining(previous) }),
    })];
    expect(precedingReports()).toEqual(expected);
    store.finish(overlapping, true);
    expect(precedingReports()).toEqual(expected);
  });

  it('gives a parallel branch its own evidence and completed upstream context without sibling reports', () => {
    const evidenceFor = store.enableReviewEvidence();
    const add = (step: string, report: string, scope?: string) =>
      store.begin(buildWorkflowStepParticipationIdentity('workflow', step, [], scope), step, root, [report]);
    const plan = add('plan', 'plan.md');
    store.capture(root, 'plan.md', 'EARLIER-PLAN', 'plan');
    store.finish(plan, true);
    const sibling = add('other', 'other.md', 'parallel');
    const branch = add('verify', 'verification.md', 'parallel');
    store.capture(root, 'other.md', 'SIBLING-RESULT', 'other');
    store.finish(sibling, true);
    store.capture(root, 'verification.md', 'OWN-RESULT', 'verify');

    expect(evidenceFor({ id: branch })).toBeUndefined();
    store.finish(branch, true);
    expect(evidenceFor({ id: branch })?.reportsAtCompletion.map(({ excerpt }) => excerpt))
      .toEqual(['OWN-RESULT', 'EARLIER-PLAN']);
  });

  it('omits an unfinished primary when a later alternate completed', () => {
    const primary = buildWorkflowStepParticipationIdentity('current', 'review', []);
    const alternate = buildWorkflowStepParticipationIdentity('current', 'gate', []);
    store.begin(primary, 'review', root, ['review.md']);
    const gate = store.begin(alternate, 'gate', root, ['review.md']);
    store.capture(root, 'review.md', 'REJECT');
    store.finish(gate, true);
    expect(store.latestProducers(primary, alternate)).toEqual({ useAlternate: true, hasPrimary: false });
  });

  it('detects an interrupted first gate without inherited participation in a rebound workflow', () => {
    const saved = buildWorkflowStepParticipationIdentity('old', 'review', []);
    const review = store.begin(saved, 'review', root, ['review.md']);
    store.capture(root, 'review.md', 'REVIEW');
    store.finish(review, true);
    store.begin(buildWorkflowStepParticipationIdentity('old', 'gate', []), 'gate', root, ['review.md']);
    const primary = buildWorkflowStepParticipationIdentity('new', 'review', []);
    const alternate = buildWorkflowStepParticipationIdentity('new', 'gate', []);
    const restored = new ReportExecutionStore(root);
    restored.restoreInheritedReports([{ identity: primary, savedIdentity: saved, reportName: 'review.md', reportPath: 'review.md' }]);
    expect(() => restored.latestProducers(primary, alternate)).toThrow(/incomplete/);
  });

  it('reads the adopted fixed version and its history without requiring a public file', () => {
    const saved = buildWorkflowStepParticipationIdentity('old-definition', 'plan', []);
    const current = buildWorkflowStepParticipationIdentity('current-definition', 'plan', []);
    const first = store.begin(saved, 'plan', root, ['plan.md']);
    store.capture(root, 'plan.md', 'PREVIOUS');
    store.finish(first, true);
    const latest = store.begin(saved, 'plan', root, ['plan.md']);
    store.capture(root, 'plan.md', 'SAVED');
    store.finish(latest, true);
    const restored = new ReportExecutionStore(root);
    restored.restoreInheritedReports([{ identity: current, savedIdentity: saved, reportName: 'plan.md', reportPath: 'plan.md' }]);
    const report = restored.readInherited(current, 'plan.md', 1);
    expect(report?.content).toBe('SAVED');
    expect(report?.origin?.id).toContain(latest);
    expect(report?.history).toContain(first);
    expect(report?.history).toContain('1 / 1');
  });

  it.each([false, true])('reads the fixed body by producer and namespace after the saved participation identity was rebound (legacy parallel scope: %s)', (legacyParallel) => {
    const saved = buildWorkflowStepParticipationIdentity('old-definition', 'plan', [], legacyParallel ? 'reviews' : undefined);
    const rebound = buildWorkflowStepParticipationIdentity('new-definition', 'plan', [], legacyParallel ? 'reviews' : undefined);
    const participation = buildWorkflowStepParticipationIdentity('new-definition', 'plan', []);
    const id = store.begin(saved, 'plan', root, ['plan.md']);
    store.capture(root, 'plan.md', 'SAVED');
    store.finish(id, true);
    const restored = new ReportExecutionStore(root);
    restored.restoreInheritedReports([{ identity: rebound, savedIdentity: participation, reportName: 'plan.md', reportPath: 'plan.md' }]);
    const report = restored.readInherited(rebound, 'plan.md', 1);
    expect(report?.content).toBe('SAVED');
    expect(report?.origin?.id).toContain(id);
    expect(report?.history).not.toContain('execution history unavailable');
    expect(restored.executions(rebound)).toEqual([]);
  });

  it('preserves an adopted public body through parent execution and invalidates it when its producer starts', () => {
    const current = buildWorkflowStepParticipationIdentity('current-definition', 'plan', []);
    const saved = buildWorkflowStepParticipationIdentity('old-definition', 'plan', []);
    writeFileSync(join(root, 'plan.md'), 'PUBLIC');
    store.restoreInheritedReports([{ identity: current, savedIdentity: saved, reportName: 'plan.md', reportPath: 'plan.md' }]);
    const parent = store.begin('parent', 'remediation', root, []);
    store.finish(parent, true);
    expect(store.isInheritedProducer(current)).toBe(true);
    expect(store.readInherited(current, 'plan.md')).toEqual({ content: 'PUBLIC', path: join(root, 'plan.md') });
    store.begin(current, 'plan', root, ['plan.md']);
    expect(store.isInheritedProducer(current)).toBe(false);
    expect(store.readInherited(current, 'plan.md')).toBeUndefined();
    expect(() => store.current(current, 'plan.md')).toThrow('no completed execution');
  });

  it('does not adopt an incomplete saved producer even if its public body exists', () => {
    const saved = buildWorkflowStepParticipationIdentity('old-definition', 'plan', []);
    const current = buildWorkflowStepParticipationIdentity('current-definition', 'plan', []);
    store.begin(saved, 'plan', root, ['plan.md']);
    store.capture(root, 'plan.md', 'PARTIAL');
    writeFileSync(join(root, 'plan.md'), 'PARTIAL');
    const restored = new ReportExecutionStore(root);
    restored.restoreInheritedReports([{ identity: current, savedIdentity: saved, reportName: 'plan.md', reportPath: 'plan.md' }]);
    expect(restored.readInherited(current, 'plan.md')).toBeUndefined();
  });

  it.each(['unrecorded', 'missing-version', 'mismatched-version'] as const)(
    'distinguishes an inherited output that is %s from a missing public file', (condition) => {
      const saved = buildWorkflowStepParticipationIdentity('old-definition', 'plan', []);
      const current = buildWorkflowStepParticipationIdentity('current-definition', 'plan', []);
      const earlier = store.begin(saved, 'plan', root, ['plan.md']);
      store.capture(root, 'plan.md', 'EARLIER-PLAN');
      store.finish(earlier, true);
      const latest = store.begin(saved, 'plan', root, ['plan.md']);
      if (condition !== 'unrecorded') store.capture(root, 'plan.md', 'SAVED-PLAN');
      store.finish(latest, true);
      writeFileSync(join(root, 'plan.md'), condition === 'unrecorded'
        ? 'OLD-PLAN' : condition === 'mismatched-version' ? 'DIFFERENT-PLAN' : 'SAVED-PLAN');
      if (condition !== 'unrecorded') {
        rmSync(join(root, store.executions(saved).at(-1)!.reports['plan.md']!));
      }
      const restored = new ReportExecutionStore(root);
      restored.restoreInheritedReports([{ identity: current, savedIdentity: saved, reportName: 'plan.md', reportPath: 'plan.md' }]);
      if (condition === 'unrecorded') expect(restored.readInherited(current, 'plan.md')).toBeUndefined();
      else if (condition === 'missing-version') expect(restored.readInherited(current, 'plan.md')?.content).toBe('SAVED-PLAN');
      else expect(restored.readInherited(current, 'plan.md')).toBeUndefined();
    },
  );

  it.each(['namespace', 'parallel parent', 'step'] as const)('omits a missing adopted body instead of an indexed report from another %s', (difference) => {
    const directory = difference === 'namespace' ? join(root, 'elsewhere') : root;
    const wrongStep = difference === 'step' ? 'other-plan' : 'plan';
    const wrong = buildWorkflowStepParticipationIdentity('old-definition', wrongStep, [],
      difference === 'parallel parent' ? 'other-reviewers' : undefined);
    const current = buildWorkflowStepParticipationIdentity('current-definition', 'plan', [],
      difference === 'parallel parent' ? 'selected-reviewers' : undefined);
    const id = store.begin(wrong, wrongStep, directory, ['plan.md']);
    store.capture(directory, 'plan.md', 'UNRELATED');
    store.finish(id, true);
    store.restoreInheritedReports([{ identity: current, savedIdentity: current, reportName: 'plan.md', reportPath: 'plan.md' }]);
    expect(store.readInherited(current, 'plan.md')).toBeUndefined();
  });

  it('moves adopted references with a rebound call while retaining their saved body location', () => {
    const from = JSON.stringify({ workflow: 'root', step: 'delegate', calls: [] });
    const calls = (instance: number) => [{ workflow: 'root', step: 'delegate', kind: 'workflow_call' as const, instance }];
    const oldIdentity = JSON.stringify({ workflow: 'child', step: 'plan', calls: calls(4) });
    const newIdentity = JSON.stringify({ workflow: 'child', step: 'plan', calls: calls(1) });
    writeFileSync(join(root, 'plan.md'), 'SAVED');
    store.restoreInheritedReports([{ identity: oldIdentity, savedIdentity: oldIdentity, reportName: 'plan.md', reportPath: 'plan.md' }]);
    store.rebindInheritedInvocation(from, from, 4, 1);
    expect(store.readInherited(oldIdentity, 'plan.md')).toBeUndefined();
    expect(store.readInherited(newIdentity, 'plan.md')?.content).toBe('SAVED');
    expect(() => store.rebindInheritedInvocation('invalid', from, 4, 1)).toThrow('Invalid inherited invocation identity');
  });

  it('keeps incomplete executions out of selection and explains their state', () => {
    const unfinished = store.begin('source', 'remediation', root, ['plan.md']);
    store.capture(root, 'plan.md', 'unfinished');
    expect(() => store.current('source', 'plan.md')).toThrow();
    const complete = store.begin('source', 'remediation', root, ['plan.md']);
    store.capture(root, 'plan.md', 'current');
    store.finish(complete, true);
    expect(store.current('source', 'plan.md')?.content).toBe('current');
    const history = store.history('source', 'plan.md', 2);
    expect(history).toContain('0 / 2');
    expect(history).toContain(unfinished);
    expect(history).toContain('status=incomplete');
    expect(history).not.toContain('path=');
  });

  it('keeps a missing report in the selected execution instead of using an older body', () => {
    const first = store.begin('source', 'remediation', root, ['plan.md', 'report.md']);
    store.capture(root, 'plan.md', 'old plan');
    store.capture(root, 'report.md', 'old report');
    store.finish(first, true);
    const missing = store.begin('source', 'remediation', root, ['plan.md', 'report.md']);
    store.capture(root, 'plan.md', 'next plan');
    store.finish(missing, true);
    expect(() => store.current('source', 'report.md')).toThrow();
    const current = store.begin('source', 'remediation', root, ['plan.md', 'report.md']);
    store.capture(root, 'plan.md', 'current plan');
    store.capture(root, 'report.md', 'current report');
    store.finish(current, true);
    const history = store.history('source', 'report.md', 1);
    expect(history).toContain(missing);
    expect(history).toContain('report=missing');
    expect(history).not.toContain(first);
    expect(history).not.toContain('path=');
  });

  it('pins accepted bodies before completion and restores identities without changing files', () => {
    const id = store.begin('source', 'remediation', root, ['plan.md']);
    store.capture(root, 'plan.md', 'accepted body');
    const record = store.executions('source')[0]!;
    const path = join(root, record.reports['plan.md']!);
    expect(readFileSync(path, 'utf8')).toBe('accepted body');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    store.finish(id, true);
    const restored = new ReportExecutionStore(root);
    expect(restored.current('source', 'plan.md')).toMatchObject({ content: 'accepted body', path });
    expect(restored.executions('source')[0]?.id).toBe(id);
    expect(restored.history('source', 'plan.md', 0)).not.toContain('path=');
  });

  it('isolates interleaved producer namespaces and groups nested reports under their call', () => {
    const parent = store.begin('parent', 'remediation', root, []);
    const left = store.begin('left', 'writer', join(root, 'left'), ['plan.md']);
    const right = store.begin('right', 'writer', join(root, 'right'), ['report.md']);
    store.capture(join(root, 'left'), 'plan.md', 'left plan');
    store.capture(join(root, 'right'), 'report.md', 'right report');
    store.finish(left, true);
    store.finish(right, true);
    store.finish(parent, true);
    expect(store.current('left', 'plan.md')?.content).toBe('left plan');
    expect(() => store.current('left', 'report.md')).toThrow();
    expect(store.current('parent', 'left/plan.md')?.content).toBe('left plan');
    expect(store.current('parent', 'right/report.md')?.content).toBe('right report');
    expect(store.executions('parent')[0]?.id).toBe(parent);
  });

  it('continues an interrupted execution only when explicitly resumed', () => {
    const interrupted = store.begin('source', 'remediation', root, ['plan.md']);
    store.capture(root, 'plan.md', 'partial');
    store.finish(interrupted, false);
    const resumed = new ReportExecutionStore(root);
    const resumedId = resumed.begin('source', 'remediation', root, ['plan.md'], true);
    expect(resumedId).toBe(interrupted);
    resumed.capture(root, 'plan.md', 'finished');
    resumed.finish(resumedId, true);
    expect(resumed.executions('source')).toHaveLength(1);
    expect(resumed.current('source', 'plan.md')?.content).toBe('finished');
    const next = resumed.begin('source', 'remediation', root, ['plan.md']);
    expect(next).not.toBe(interrupted);
  });

  it('orders distinct child producers globally while retaining their shared call identity', () => {
    const parent = store.begin('parent', 'remediation', root, []);
    const childDir = join(root, 'child');
    const fix = store.begin('fix', 'fix', childDir, ['fix-report.md']);
    store.capture(childDir, 'fix-report.md', 'fixed');
    store.finish(fix, true);
    const verify = store.begin('verify', 'fix-verifier', childDir, ['verification.md']);
    store.capture(childDir, 'verification.md', 'verified');
    store.finish(verify, true);
    store.finish(parent, true);
    const repaired = store.current('parent', 'child/fix-report.md')!;
    const verified = store.current('parent', 'child/verification.md')!;
    expect(repaired.execution).toEqual(verified.execution);
    expect(repaired.execution.id).toContain(parent);
    expect(repaired.origin).toMatchObject({ producer: 'fix', order: 2, completionOrder: 3 });
    expect(verified.origin).toMatchObject({ producer: 'fix-verifier', order: 4, completionOrder: 5 });
    expect(verified.origin.order).toBeGreaterThan(repaired.origin.completionOrder!);
    expect(repaired.execution.completionOrder).toBe(6);
  });

  it('keeps same-directory parallel child captures within their declared reports', () => {
    const parent = store.begin('parent', 'remediation', root, ['plan.md', 'report.md']);
    const alphaIdentity = buildWorkflowStepParticipationIdentity('parallel-origin', 'alpha', [], 'remediation');
    const betaIdentity = buildWorkflowStepParticipationIdentity('parallel-origin', 'beta', [], 'remediation');
    const alpha = store.begin(alphaIdentity, 'alpha', root, ['plan.md']);
    const beta = store.begin(betaIdentity, 'beta', root, ['report.md']);
    store.capture(root, 'plan.md', 'alpha plan');
    store.capture(root, 'report.md', 'beta report');
    store.finish(beta, true);
    store.finish(alpha, true);
    store.finish(parent, true);

    expect(store.current('parent', 'plan.md')?.origin).toMatchObject({ producer: 'alpha' });
    expect(store.current('parent', 'report.md')?.origin).toMatchObject({ producer: 'beta' });
    expect(store.executions(alphaIdentity)[0]?.reports['report.md']).toBeUndefined();
    expect(store.executions(betaIdentity)[0]?.reports['plan.md']).toBeUndefined();
  });

  it('shows incomplete executions and missing reports in the completed instruction without backfilling', () => {
    const unfinished = store.begin('source', 'remediation', root, ['report.md']);
    store.capture(root, 'report.md', 'PARTIAL-REPORT');
    store.finish(unfinished, false);
    const missing = store.begin('source', 'remediation', root, ['report.md']);
    store.finish(missing, true);
    const current = store.begin('source', 'remediation', root, ['report.md']);
    store.capture(root, 'report.md', 'CURRENT-REPORT');
    store.finish(current, true);
    const fixed = store.current('source', 'report.md')!;
    const step = makeStep({ instruction: '{report:report.md}\n{report_history:report.md}',
      inputReports: { fromStep: 'remediation', reports: ['report.md'], history: { previous: 2 } } });
    const prepared = new InstructionBuilder(step, makeInstructionContext({ reportDir: root, declaredReportInputs: [{
      declaredNames: ['report.md'], reports: [{ reference: 'report.md', scope: 'declared-producer', producer: 'remediation',
        ...fixed, history: store.history('source', 'report.md', 2) }],
    }] })).prepare();
    expect(prepared.text).toContain('CURRENT-REPORT');
    expect(prepared.text).toContain('History: 1 / 2');
    expect(prepared.text).toMatch(new RegExp(`${missing}[^\\n]*status=completed[^\\n]*report=missing`));
    expect(prepared.text).toMatch(new RegExp(`${unfinished}[^\\n]*status=incomplete`));
    expect(prepared.text).not.toContain('PARTIAL-REPORT');
    expect(prepared.injectedReports.find((report) => report.kind === 'history')?.path).toBeUndefined();
  });

  it('keeps same-name nested reports distinct across repeated call occurrences', () => {
    const paths: string[] = [];
    for (const occurrence of [1, 2]) {
      const id = store.begin('source', 'remediation', root, []);
      for (const producer of ['alpha', 'beta']) {
        const namespace = join('subworkflows', buildWorkflowCallNamespaceSegment(producer, 'child', occurrence));
        store.capture(join(root, namespace), 'review.md', `${producer}-${occurrence}`);
        if (occurrence === 2) paths.push(join(namespace, 'review.md'));
      }
      store.finish(id, true);
    }
    for (const [index, producer] of ['alpha', 'beta'].entries()) {
      expect(store.current('source', paths[index]!)?.content).toBe(`${producer}-2`);
      const history = store.history('source', paths[index]!, 1);
      const pinned = history.match(/path=`([^`]+)`/)?.[1];
      expect(pinned).toBeDefined();
      expect(readFileSync(pinned!, 'utf8')).toBe(`${producer}-1`);
    }
  });
});
