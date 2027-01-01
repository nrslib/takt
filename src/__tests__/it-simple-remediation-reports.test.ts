import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkflowEngine } from '../core/workflow/index.js';
import { REPORT_EXECUTIONS_DIRECTORY } from '../core/models/reserved-report-names.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import type { WorkflowEvents } from '../core/workflow/types.js';
import { loadWorkflowByIdentifier } from '../infra/config/loaders/workflowResolver.js';
import { resolveWorkflowCallTarget } from '../infra/config/loaders/workflowCallResolver.js';
import { resetScenario, setMockScenario } from '../infra/mock/index.js';
import { executeIsolatedStructuredInternalAgent } from '../agents/agent-usecases.js';
import { bindManagerStepReview } from '../features/manager/stepReview.js';
import { GoalStore } from '../infra/goals/store.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { LiveInterventionFileStore } from '../infra/workflow/live-intervention-store.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';

vi.mock('../agents/agent-usecases.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agents/agent-usecases.js')>(),
  executeIsolatedStructuredInternalAgent: vi.fn(),
}));


// Facet selection is outside the report handoff contract; agent execution uses the real MockProvider.
vi.mock('../agents/structured-caller/transport.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agents/structured-caller/transport.js')>(),
  executeStructuredAgent: vi.fn(async () => ({
    persona: 'dynamic-facet-selector', status: 'done', content: '', timestamp: new Date(),
    structuredOutput: { selected_ids: [], rationale: 'No additional facet applies.' },
  })),
}));

type Scenario = 'supervisor' | 'review' | 'follow-up' | 'replan' | 'normal'
  | 'no-fix' | 'start-remediation' | 'retry-tests' | 'retry-implementation' | 'monitor';
const languages = ['ja', 'en'] as const;
let project: string | undefined;
afterEach(() => {
  resetScenario();
  if (project !== undefined) rmSync(project, { recursive: true, force: true });
  project = undefined;
});

async function runScenario(language: 'ja' | 'en', name: string, scenario: Scenario, derived = false) {
  project = mkdtempSync(join(tmpdir(), 'takt-simple-remediation-'));
  const directory = project;
  mkdirSync(join(directory, '.takt'));
  writeFileSync(join(directory, '.takt', 'config.yaml'), `language: ${language}\nprovider: mock\n`);
  writeFileSync(join(directory, 'target.txt'), 'UNFIXED');
  const loaded = loadWorkflowByIdentifier(join(process.cwd(), 'builtins', language, 'workflows', `${name}.yaml`), directory);
  if (loaded === null) throw new Error(`Missing builtin workflow ${language}/${name}`);
  const workflow = derived || scenario === 'normal' ? loaded
    : { ...loaded, initialStep: scenario === 'start-remediation' ? 'remediation' : 'review' };
  const visited: string[] = [];
  const prompts: Array<{ step: string; text: string }> = [];
  const starts = new Map<string, number>();
  const adjudications: Array<{ prompt: string; source: string; report: string; body: string; supplied: boolean }> = [];
  let finding = { source: 'review', report: 'coding-review.md', body: 'INITIAL_FINDING' };
  let reviewNeedsFix = false;
  let supervisorRejects = false;
  let supplied = false;
  let repairCount = 0;
  const reasons: string[] = [];
  const engine = new WorkflowEngine(workflow, directory, 'Repair the findings supplied by the reviewer', {
    projectCwd: directory, provider: 'mock', model: 'mock-model', language,
    // Bound missing-report loops even when a callable workflow has no local step limit.
    maxStepsOverride: scenario === 'monitor' ? 80 : 45,
    reportDirName: 'remediation-reports', runPathsDirectory: join(directory, '.takt', 'runs'),
    selectorProvider: { provider: 'mock', model: 'mock-model' },
    selectorGitCommandRunner: { isInsideWorkTree: async () => false,
      run: async () => ({ output: Buffer.from(''), bytes: 0 }) },
    workflowCallResolver: request => resolveWorkflowCallTarget(
      request.parentWorkflow, request.step, request.projectCwd, request.lookupCwd,
    ),
    structuredCaller: {
      judgeStatus: vi.fn(async (instruction, _tagInstruction, candidates, options) => {
        options.onStructuredPromptResolved?.({ systemPrompt: 'conductor', userInstruction: instruction });
        let candidateIndex = 0;
        if (options.stepName === 'review' || options.stepName === 'follow-up-review') {
          candidateIndex = reviewNeedsFix ? 1 : 0;
        } else if (options.stepName === 'supervise') {
          candidateIndex = supervisorRejects ? 2 : 1;
        } else if (options.stepName === 'review-adjudication') {
          const needsReplan = ['replan', 'retry-tests', 'retry-implementation', 'monitor'].includes(scenario)
            && (adjudications.length === 2 || scenario === 'monitor' && adjudications.length > 2);
          candidateIndex = scenario === 'start-remediation' || scenario === 'no-fix' && adjudications.length === 2
            ? 1 : supplied ? needsReplan ? 2 : 0 : 1;
        } else if (options.stepName === 'rewrite_tests' && scenario === 'retry-tests' && starts.get('rewrite_tests') === 1) {
          candidateIndex = 2;
        } else if (options.stepName === 'reimplement' && scenario === 'retry-implementation' && starts.get('reimplement') === 1) {
          candidateIndex = 1;
        } else if (options.stepName.startsWith('_loop_judge')) {
          candidateIndex = scenario === 'monitor' ? 0 : candidates.length - 1;
        }
        return { candidateIndex, method: 'structured_output' as const };
      }),
      evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
    },
  });
  engine.on('step:start', (step, _iteration, prompt) => {
    if (step.kind === 'workflow_call') return;
    visited.push(step.name);
    prompts.push({ step: step.name, text: prompt });
    const count = (starts.get(step.name) ?? 0) + 1;
    starts.set(step.name, count);
    let content = `${step.name.toUpperCase()}_${count}`;
    if (step.name === 'review' || step.name === 'follow-up-review') {
      const fixed = readFileSync(join(directory, 'target.txt'), 'utf8') === finding.body;
      reviewNeedsFix = scenario !== 'normal' && scenario !== 'supervisor' && (
        step.name === 'review' && !fixed
        || step.name === 'follow-up-review' && (
          scenario === 'follow-up' && count === 1
          || ['replan', 'retry-tests', 'retry-implementation', 'no-fix'].includes(scenario) && count <= 2
          || scenario === 'monitor' && count <= 4
        )
      );
      if (reviewNeedsFix) {
        finding = { source: step.name, report: 'coding-review.md', body: step.name === 'follow-up-review'
          ? `FOLLOW_UP_FINDING_${count}` : 'INITIAL_FINDING' };
      }
      content = reviewNeedsFix ? finding.body : 'REVIEW_APPROVED';
    } else if (step.name === 'supervise') {
      supervisorRejects = scenario === 'supervisor' && repairCount === 0;
      if (supervisorRejects) finding = { source: 'supervise', report: 'supervisor-validation.md', body: 'SUPERVISOR_FINDING' };
      content = supervisorRejects ? finding.body : 'SUPERVISOR_APPROVED';
    } else if (step.name === 'review-adjudication') {
      supplied = prompt.includes(`### ${finding.source}: ${finding.report}\n${finding.body}`);
      adjudications.push({ prompt, ...finding, supplied });
      content = `ADJUDICATION_${adjudications.length}_${supplied ? 'ACTIONABLE_FINDING_RECEIVED' : 'NO_FINDING_SUPPLIED'}`;
    } else if (step.name === 'fix') {
      repairCount += 1;
      content = `REPAIRED_${finding.body}`;
    }
    const fileWrites = step.name === 'fix' || step.name === 'reimplement'
      ? [{ path: 'target.txt', content: finding.body }] : undefined;
    setMockScenario([
      { status: 'done', content, ...(fileWrites === undefined ? {} : { fileWrites }) },
      ...Array.from({ length: 4 }, () => ({ status: 'done' as const, content })),
    ]);
  });
  engine.on('workflow:abort', (_state, reason) => reasons.push(String(reason)));
  const result = await engine.run();
  return { result, reasons, adjudications, visited, prompts, repairCount,
    target: readFileSync(join(directory, 'target.txt'), 'utf8') };
}

function expectReportHandoff(run: Awaited<ReturnType<typeof runScenario>>, expectsMonitor = false) {
  expect(run.adjudications.length, run.reasons.join('; ')).toBeGreaterThan(0);
  for (const adjudication of run.adjudications) {
    expect(adjudication.supplied, `Missing declared input: ${adjudication.source}: ${adjudication.report} / ${adjudication.body}`).toBe(true);
    const executionLine = adjudication.prompt.split('\n')
      .find(line => line.startsWith(`- ${adjudication.source}: ${adjudication.report}; execution=`));
    expect(executionLine, 'Missing fixed report execution metadata').toMatch(/execution=\S+; order=\d+;/);
    const versionPath = executionLine?.match(/path=`([^`]+)`/)?.[1];
    expect(versionPath).toBeDefined();
    expect(readFileSync(versionPath!, 'utf8')).toBe(adjudication.body);
  }
  expect(run.result.status, run.reasons.join('; ')).toBe('completed');
  expect(run.repairCount).toBeGreaterThan(0);
  expect(run.target).toBe(run.adjudications.at(-1)!.body);
  expect(run.visited).toContain('follow-up-review');
  expect(run.visited.some(step => step.startsWith('_loop_judge'))).toBe(expectsMonitor);
}

function expectReplannedHandoff(run: Awaited<ReturnType<typeof runScenario>>, name: string) {
  expectReportHandoff(run);
  expect(run.adjudications.map(({ source }) => source)).toEqual(['review', 'follow-up-review', 'follow-up-review']);
  expect(run.adjudications.map(({ body }) => body)).toEqual(['INITIAL_FINDING', 'FOLLOW_UP_FINDING_1', 'FOLLOW_UP_FINDING_2']);
  expect(run.visited.filter(step => step === 'review')).toHaveLength(1);
  expect(run.visited).not.toContain('plan');
  expect(run.visited).not.toContain('implement');
  expect(run.visited).not.toContain('write_tests');
  expect(run.visited).toContain('replan');
  expect(run.visited).toContain('reimplement');
  expect(run.repairCount).toBe(2);
  const followUps = run.adjudications.slice(1).map(({ prompt }) =>
    prompt.split('\n').find(line => line.startsWith('- follow-up-review: coding-review.md; execution='))
      ?.match(/execution=(\S+); order=/)?.[1]);
  expect(followUps).toEqual([expect.any(String), expect.any(String)]);
  expect(followUps[0]).not.toBe(followUps[1]);
  const replan = run.prompts.find(({ step }) => step === 'replan');
  expect(replan?.text).toContain('### remediation: review-resolution.md\nADJUDICATION_2_ACTIONABLE_FINDING_RECEIVED');
  const implementation = run.prompts.filter(({ step }) => step === 'reimplement').at(-1);
  const planCount = run.visited.filter(step => step === 'replan').length;
  expect(implementation?.text).toContain(`### replan: plan.md\nREPLAN_${planCount}`);
  if (name !== 'simple-mini') {
    const tests = run.prompts.filter(({ step }) => step === 'rewrite_tests').at(-1);
    expect(tests?.text).toContain(`### replan: plan.md\nREPLAN_${planCount}`);
    const testCount = run.visited.filter(step => step === 'rewrite_tests').length;
    const testReport = `REWRITE_TESTS_${testCount}`;
    expect(implementation?.text.split('\n')).toContain(testReport);
    const execution = implementation?.text.split('\n')
      .find(line => line.startsWith('- rewrite_tests: test-report.md; execution='));
    expect(execution).toMatch(/execution=\S+; order=\d+;/);
    const versionPath = execution?.match(/path=`([^`]+)`/)?.[1];
    expect(versionPath).toBeDefined();
    expect(readFileSync(versionPath!, 'utf8')).toBe(testReport);
  }
}

describe('simple remediation report handoff through the mock provider', () => {
  const basics = languages.flatMap(language => ['simple', 'simple-core', 'simple-mini'].map(name => ({ language, name })));

  it.each(languages.flatMap(language => ['simple', 'simple-core'].map(name => ({ language, name }))))(
    '$language/$name supplies supervisor rejection to adjudication and repairs it', async ({ language, name }) => {
      const run = await runScenario(language, name, 'supervisor');
      expectReportHandoff(run);
      expect(run.adjudications).toHaveLength(1);
      expect(run.adjudications[0]?.source).toBe('supervise');
    });

  it.each(basics)('$language/$name supplies initial review findings before any supervisor has run', async ({ language, name }) => {
    const run = await runScenario(language, name, 'review');
    expectReportHandoff(run);
    expect(run.adjudications).toHaveLength(1);
    expect(run.adjudications[0]?.source).toBe('review');
  });

  it.each(basics)('$language/$name supplies a new follow-up finding on repeated remediation without a missing-report no_fix loop', async ({ language, name }) => {
    const run = await runScenario(language, name, 'follow-up');
    expectReportHandoff(run);
    expect(run.adjudications.map(({ source }) => source)).toEqual(['review', 'follow-up-review']);
    expect(run.repairCount).toBe(2);
  });

  it.each(basics)('$language/$name supplies the latest follow-up after replanning without repeating initial review', async ({ language, name }) => {
    const run = await runScenario(language, name, 'replan');
    expectReplannedHandoff(run, name);
  });

  it.each(languages)('%s/simple-mini supplies a fresh follow-up after no_fix without reusing earlier repair reports', async (language) => {
    const run = await runScenario(language, 'simple-mini', 'no-fix');
    expectReportHandoff(run);
    expect(run.visited.filter(step => step === 'review')).toHaveLength(1);
    expect(run.adjudications.map(({ body }) => body)).toEqual(['INITIAL_FINDING', 'FOLLOW_UP_FINDING_1', 'FOLLOW_UP_FINDING_2']);
    expect(run.repairCount).toBe(2);
    const afterNoFix = run.prompts.filter(({ step }) => step === 'follow-up-review')[1];
    expect(afterNoFix?.text).toContain('### remediation: review-resolution.md\nADJUDICATION_2_ACTIONABLE_FINDING_RECEIVED');
    const suppliedRepairReports = afterNoFix?.text.split('\n').filter(line =>
      /^### remediation: (fix-plan|fix-report|fix-verification)\.md$/.test(line));
    expect(suppliedRepairReports).toEqual([]);
  });

  it.each(basics)('$language/$name omits unrun review inputs when starting at remediation', async ({ language, name }) => {
    const run = await runScenario(language, name, 'start-remediation');
    expect(run.result.status, run.reasons.join('; ')).toBe('completed');
    expect(run.adjudications).toHaveLength(1);
    const prompt = run.adjudications[0]!.prompt;
    expect(prompt.split('\n').filter(line => /^### (review|follow-up-review|supervise): /.test(line))).toEqual([]);
    expect(run.visited).not.toContain('review');
    expect(run.repairCount).toBe(0);
  });

  it.each(basics)('$language/$name returns a blocked reimplementation to replan', async ({ language, name }) => {
    const run = await runScenario(language, name, 'retry-implementation');
    expectReplannedHandoff(run, name);
    expect(run.visited.filter(step => step === 'replan')).toHaveLength(2);
    const retry = run.visited.indexOf('reimplement');
    expect(run.visited[retry + 1]).toBe('replan');
  });

  it.each(languages.flatMap(language => ['simple', 'simple-core'].map(name => ({ language, name }))))(
    '$language/$name returns blocked replacement tests to replan', async ({ language, name }) => {
      const run = await runScenario(language, name, 'retry-tests');
      expectReplannedHandoff(run, name);
      expect(run.visited.filter(step => step === 'replan')).toHaveLength(2);
      const retry = run.visited.indexOf('rewrite_tests');
      expect(run.visited[retry + 1]).toBe('replan');
    });

  it.each(languages)('%s/simple monitors repeated replanning and supplies the current adjudication to its judge', async (language) => {
    const run = await runScenario(language, 'simple', 'monitor');
    expectReportHandoff(run, true);
    expect(run.visited.filter(step => step === 'review')).toHaveLength(1);
    expect(run.visited.filter(step => step === 'replan')).toHaveLength(4);
    const judge = run.prompts.find(({ step }) => step.startsWith('_loop_judge'));
    expect(judge?.text).toContain('### remediation: review-resolution.md\nADJUDICATION_5_ACTIONABLE_FINDING_RECEIVED');
  });

  it.each(languages.flatMap(language => [
    'simple-backend', 'simple-frontend', 'simple-dual', 'simple-cqrs', 'simple-dual-cqrs', 'pure',
  ].map(name => ({ language, name }))))('$language/$name passes findings through develop and simple-core into adjudication', async ({ language, name }) => {
    expectReportHandoff(await runScenario(language, name, 'review', true));
  });

  it.each(languages.flatMap(language => [
    'simple-backend', 'simple-frontend', 'simple-dual', 'simple-cqrs', 'simple-dual-cqrs', 'pure',
  ].map(name => ({ language, name }))))('$language/$name reuses existing parameters through the replanning path', async ({ language, name }) => {
    const run = await runScenario(language, name, 'replan', true);
    expectReportHandoff(run);
    expect(run.visited.filter(step => step === 'review')).toHaveLength(1);
    expect(run.visited.filter(step => step === 'plan')).toHaveLength(1);
    expect(run.visited).toContain('rewrite_tests');
    expect(run.visited).toContain('reimplement');
    expect(run.adjudications.at(-1)?.body).toBe('FOLLOW_UP_FINDING_2');
  });

  it.each(basics)('$language/$name preserves completion without remediation when review is approved', async ({ language, name }) => {
    const run = await runScenario(language, name, 'normal');
    expect(run.result.status, run.reasons.join('; ')).toBe('completed');
    expect(run.adjudications).toHaveLength(0);
    expect(run.repairCount).toBe(0);
    expect(run.target).toBe('UNFIXED');
    expect(run.visited).toContain('review');
    expect(run.visited).toEqual(name === 'simple-mini'
      ? ['plan', 'implement', 'review'] : ['plan', 'write_tests', 'implement', 'review', 'supervise']);
  });
});


describe('Manager review of repeated remediation', () => {
  it('sees both attempts and the selected parent decision in reports when the verifier response is unchanged', async () => {
    project = mkdtempSync(join(tmpdir(), 'takt-step-review-reports-'));
    const directory = project;
    mkdirSync(join(directory, '.takt'));
    writeFileSync(join(directory, '.takt', 'config.yaml'), 'language: en\nprovider: mock\n');
    await new GoalStore(directory).create(goalRecord());
    const live = new LiveInterventionFileStore(directory, 'review-reports');
    const judge = vi.mocked(executeIsolatedStructuredInternalAgent);
    const gatesAtJudgment: boolean[] = [];
    const firstGateRan = join(directory, 'first-gate-ran');
    writeFileSync(join(directory, 'gate.mjs'), [
      "import { existsSync, writeFileSync } from 'node:fs';",
      "if (!existsSync('first-gate-ran')) { writeFileSync('first-gate-ran', 'yes'); process.exit(7); }",
    ].join('\n'));
    judge.mockReset().mockImplementation(async (_prompt, input) => {
      const { steps } = JSON.parse(input) as { steps: { name: string; path: string[] }[] };
      if (steps.some(step => step.name === 'apply' && step.path[0] === 'remediation')) {
        gatesAtJudgment.push(existsSync(firstGateRan));
      }
      return {
        persona: 'manager', status: 'done', content: '', timestamp: new Date(),
        structuredOutput: { decision: 'continue', evidence: '', correction: '' },
      };
    });
    const next = (step: string) => [{ condition: 'when(true)', next: step }];
    const reporter = (name: string, report: string, rules: Array<{ condition: string; next: string }>) => ({
      name, instruction: 'Perform the step', output_contracts: { report: [{ name: report, format: 'Report the evidence' }] },
      rules,
    });
    const child = normalizeWorkflowConfig({
      name: 'repair', subworkflow: { callable: true }, initial_step: 'plan', max_steps: 10,
      steps: [
        reporter('plan', 'plan.md', next('apply')),
        {
          ...reporter('apply', 'result.md', next('verify')),
          quality_gates: [{ type: 'command', command: 'node gate.mjs' }],
        },
        {
          ...reporter('verify', 'verification.md', [
            { condition: 'Needs another attempt', next: 'plan' },
            { condition: 'Verified', next: 'COMPLETE' },
          ].map(rule => ({ ...rule, command_gates: 'skip' as const }))),
          input_reports: [
            { from_step: 'plan', reports: ['plan.md'] },
            { from_step: 'apply', reports: ['result.md'] },
          ],
          quality_gates: [{ type: 'command', command: 'node absent-gate.mjs' }],
        },
      ],
    }, directory, undefined, undefined, undefined, undefined, undefined, undefined, {
      workflowCommandGatesPolicy: { customScripts: true },
    });
    const call = (name: string, nextStep: string) => ({
      name, kind: 'workflow_call' as const, call: 'repair',
      rules: [{ condition: 'COMPLETE', next: nextStep }],
    });
    const workflow = normalizeWorkflowConfig({
      name: 'review', initial_step: 'decision', max_steps: 25,
      steps: [
        reporter('decision', 'decision.md', next('unrelated')),
        call('unrelated', 'background'),
        {
          ...reporter('background', 'background-1.md', next('latest-decision')),
          output_contracts: { report: Array.from({ length: 6 }, (_, index) => ({
            name: `background-${index + 1}.md`, format: 'Report the observation',
          })) },
        },
        reporter('latest-decision', 'decision.md', next('remediation')),
        {
          ...call('remediation', 'final-gate'),
          input_reports: [{ from_step: 'decision', fallback_from_step: 'latest-decision',
            select_latest: true, reports: ['decision.md'] }],
        },
        {
          ...reporter('final-gate', 'final-gate.md', next('review-adjudication')),
          input_reports: [{ from_step: 'remediation', reports: ['plan.md'] }],
        },
        {
          ...reporter('review-adjudication', 'decision.md', next('COMPLETE')),
          input_reports: [
            { from_step: 'background', reports: 'all' },
            { from_step: 'remediation', reports: ['plan.md', 'result.md', 'verification.md'] },
          ],
        },
      ],
    }, directory);
    let attempt = 0;
    let unrelated = false;
    const engine = new WorkflowEngine(workflow, directory, 'Correct the acceptance condition', {
      projectCwd: directory, provider: 'mock', language: 'en', reportDirName: 'review-reports',
      workflowCallResolver: () => child,
      structuredCaller: {
        judgeStatus: vi.fn(async (instruction, _tagInstruction, _candidates, options) => {
          options.onStructuredPromptResolved?.({ systemPrompt: 'conductor', userInstruction: instruction });
          const candidateIndex = options.stepName === 'verify' && !unrelated && attempt < 3 ? 0 : 1;
          return { candidateIndex, method: 'structured_output' as const };
        }),
        evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
      },
    });
    const abortReasons: string[] = [];
    const rawGateStates: boolean[] = [];
    const rawPending: boolean[] = [];
    const runs = buildRunPaths(directory, 'review-reports');
    const readExecutions = () => (JSON.parse(readFileSync(join(runs.reportsRootAbs, REPORT_EXECUTIONS_DIRECTORY, 'index.json'), 'utf8')) as {
      executions: Array<{ producer: string; reviewGatePending?: true }>;
    }).executions;
    engine.on('step:complete', (step, _response, _instruction, _resume, stack) => {
      if (step.name === 'apply' && stack[0]?.step === 'remediation') {
        rawGateStates.push(existsSync(firstGateRan));
        rawPending.push(readExecutions().at(-1)?.reviewGatePending === true);
      }
    });
    engine.on('workflow:abort', (_state, reason) => abortReasons.push(String(reason)));
    const onStepStart: WorkflowEvents['step:start'] = (step, _iteration, _instruction, _provider, _workflow, _resume, _occurrence, stack) => {
      if (step.kind === 'workflow_call') return;
      unrelated = stack[0]?.step === 'unrelated';
      if (step.name === 'plan') {
        if (unrelated) writeFileSync(firstGateRan, 'unrelated');
        else if (++attempt === 1) rmSync(firstGateRan, { force: true });
      }
      const reportByStep: Record<string, string> = {
        decision: 'SUPERSEDED-DECISION',
        'latest-decision': 'CONTROLLING-DECISION: reject all ambiguous input',
        plan: `PLAN-${attempt}: still classify ambiguous input manually`,
        apply: existsSync(firstGateRan) ? `RESULT-${attempt}: reported fixed with more examples` : 'REJECTED-AT-AFTER-REPORT-GATE',
        background: 'DISCOVERED-REVIEW-REPORT',
        'final-gate': 'GATE-DECISION',
        'review-adjudication': 'FINAL-ADJUDICATION',
        verify: `CHECK-${attempt}: ambiguous input still passes through the manual classifier`,
      };
      const report = unrelated ? 'UNRELATED-CALL-REPORT' : reportByStep[step.name];
      if (report === undefined) throw new Error(`Missing mock report for ${step.name}`);
      setMockScenario([
        { status: 'done', content: 'Step finished.' },
        ...Array.from({ length: 6 }, () => ({ status: 'done' as const, content: report })),
      ]);
    };
    engine.on('step:start', onStepStart);
    const finish = bindManagerStepReview(engine, {
      projectCwd: directory, goalId, runSlug: 'review-reports', task: 'Correct the acceptance condition',
      signal: new AbortController().signal, live, assertExecutionCurrent: vi.fn(), warn: vi.fn(),
    });
    try {
      expect((await engine.run()).status, abortReasons.join('\n')).toBe('completed');
    } finally {
      await finish();
    }
    const inputs = judge.mock.calls.map(([, input]) => JSON.parse(input) as {
      steps: Array<{ name: string; content: string; path: string[] }>;
      reports?: Array<{ stepIndex: number; evidence: {
        declaredInputs: Array<{ report: string; excerpt: string; execution: { producer: string } }>;
        reportsAtPreviousCompletion: Array<{ report: string; excerpt: string; execution: { producer: string } }>;
      } }>;
    });
    const observed = inputs.flatMap(({ steps, reports }) => steps.map((step, index) => ({
      ...step, reportEvidence: reports?.find(report => report.stepIndex === index)?.evidence,
    })));
    const verifiers = observed.filter(step => step.name === 'verify' && step.path[0] === 'remediation');
    expect(verifiers).toHaveLength(3);
    expect(verifiers.map(step => step.content)).toEqual(Array(3).fill('Step finished.'));
    const current = JSON.stringify(verifiers.at(-1));
    expect(current).toContain('CONTROLLING-DECISION');
    for (const index of [2, 3]) {
      expect(current).toContain(`PLAN-${index}`);
      expect(current).toContain(`RESULT-${index}`);
      expect(current).toContain(`CHECK-${index}`);
    }
    for (const excluded of ['PLAN-1', 'RESULT-1', 'CHECK-1', 'SUPERSEDED-DECISION', 'UNRELATED-CALL-REPORT']) {
      expect(current).not.toContain(excluded);
    }
    expect(JSON.stringify(verifiers[0])).not.toContain('CHECK-2');
    const previousInputs = verifiers.at(-1)?.reportEvidence?.reportsAtPreviousCompletion;
    expect(previousInputs).toEqual(expect.arrayContaining([
      expect.objectContaining({ report: 'plan.md', excerpt: expect.stringContaining('PLAN-2') }),
      expect.objectContaining({ report: 'result.md', excerpt: expect.stringContaining('RESULT-2') }),
    ]));
    expect(rawPending).toEqual([true, true, true, true]);
    expect(readExecutions().filter(entry => entry.reviewGatePending).map(entry => entry.producer)).toEqual(['apply']);
    expect(rawGateStates).toEqual([false, true, true, true]);
    expect(gatesAtJudgment).toHaveLength(4);
    expect(gatesAtJudgment.every(Boolean)).toBe(true);
    expect(JSON.stringify(inputs)).not.toContain('REJECTED-AT-AFTER-REPORT-GATE');
    expect(observed.find(step => step.name === 'final-gate')?.reportEvidence?.declaredInputs)
      .toEqual([expect.objectContaining({
        report: 'plan.md', excerpt: expect.stringContaining('PLAN-3'),
        execution: expect.objectContaining({ producer: 'plan' }),
      })]);
    const adjudicationInputs = observed.find(step => step.name === 'review-adjudication')?.reportEvidence?.declaredInputs;
    expect(adjudicationInputs?.slice(0, 3).map(({ report, execution }) => [report, execution.producer]))
      .toEqual([['plan.md', 'plan'], ['result.md', 'apply'], ['verification.md', 'verify']]);
  });
});
