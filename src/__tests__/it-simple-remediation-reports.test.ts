import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkflowEngine } from '../core/workflow/index.js';
import { loadWorkflowByIdentifier } from '../infra/config/loaders/workflowResolver.js';
import { resolveWorkflowCallTarget } from '../infra/config/loaders/workflowCallResolver.js';
import { resetScenario, setMockScenario } from '../infra/mock/index.js';

// Facet selection is outside the report handoff contract; agent execution uses the real MockProvider.
vi.mock('../agents/structured-caller/transport.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agents/structured-caller/transport.js')>(),
  executeStructuredAgent: vi.fn(async () => ({
    persona: 'dynamic-facet-selector', status: 'done', content: '', timestamp: new Date(),
    structuredOutput: { selected_ids: [], rationale: 'No additional facet applies.' },
  })),
}));

type Scenario = 'supervisor' | 'review' | 'follow-up' | 'replan' | 'normal';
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
  const workflow = derived ? loaded : { ...loaded, initialStep: 'review' };
  const visited: string[] = [];
  const starts = new Map<string, number>();
  const adjudications: Array<{ prompt: string; source: string; report: string; body: string; supplied: boolean }> = [];
  let finding = { source: 'review', report: 'coding-review.md', body: 'INITIAL_FINDING' };
  let reviewNeedsFix = false;
  let supervisorRejects = false;
  let supplied = false;
  let replanned = false;
  let repairCount = 0;
  const reasons: string[] = [];
  const engine = new WorkflowEngine(workflow, directory, 'Repair the findings supplied by the reviewer', {
    projectCwd: directory, provider: 'mock', model: 'mock-model', language,
    // Bound missing-report loops even when a callable workflow has no local step limit.
    maxStepsOverride: 30,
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
          candidateIndex = supplied ? scenario === 'replan' && adjudications.length === 2 ? 2 : 0 : 1;
          if (candidateIndex === 2) replanned = true;
        } else if (options.stepName.startsWith('_loop_judge')) {
          candidateIndex = candidates.length - 1;
        }
        return { candidateIndex, method: 'structured_output' as const };
      }),
      evaluateCondition: vi.fn(), decomposeTask: vi.fn(), requestMoreParts: vi.fn(),
    },
  });
  engine.on('step:start', (step, _iteration, prompt) => {
    if (step.kind === 'workflow_call') return;
    visited.push(step.name);
    const count = (starts.get(step.name) ?? 0) + 1;
    starts.set(step.name, count);
    let content = `${step.name} completed`;
    if (step.name === 'review' || step.name === 'follow-up-review') {
      const fixed = readFileSync(join(directory, 'target.txt'), 'utf8') === finding.body;
      reviewNeedsFix = scenario !== 'normal' && scenario !== 'supervisor' && (
        step.name === 'review' && !fixed
        || step.name === 'follow-up-review' && count === 1 && (scenario === 'follow-up' || scenario === 'replan')
      );
      if (reviewNeedsFix) {
        finding = { source: step.name, report: 'coding-review.md', body: step.name === 'follow-up-review'
          ? 'FOLLOW_UP_FINDING' : replanned ? 'REPLANNED_REVIEW_FINDING' : 'INITIAL_FINDING' };
      }
      content = reviewNeedsFix ? finding.body : 'REVIEW_APPROVED';
    } else if (step.name === 'supervise') {
      supervisorRejects = scenario === 'supervisor' && repairCount === 0;
      if (supervisorRejects) finding = { source: 'supervise', report: 'supervisor-validation.md', body: 'SUPERVISOR_FINDING' };
      content = supervisorRejects ? finding.body : 'SUPERVISOR_APPROVED';
    } else if (step.name === 'review-adjudication') {
      supplied = prompt.includes(`### ${finding.source}: ${finding.report}\n${finding.body}`);
      adjudications.push({ prompt, ...finding, supplied });
      content = supplied ? 'ACTIONABLE_FINDING_RECEIVED' : 'NO_FINDING_SUPPLIED';
    } else if (step.name === 'fix') {
      repairCount += 1;
      content = `REPAIRED_${finding.body}`;
    }
    const fileWrites = step.name === 'fix' ? [{ path: 'target.txt', content: finding.body }] : undefined;
    setMockScenario([
      { status: 'done', content, ...(fileWrites === undefined ? {} : { fileWrites }) },
      ...Array.from({ length: 4 }, () => ({ status: 'done' as const, content })),
    ]);
  });
  engine.on('workflow:abort', (_state, reason) => reasons.push(String(reason)));
  const result = await engine.run();
  return { result, reasons, adjudications, visited, repairCount, target: readFileSync(join(directory, 'target.txt'), 'utf8') };
}

function expectReportHandoff(run: Awaited<ReturnType<typeof runScenario>>) {
  expect(run.adjudications.length, run.reasons.join('; ')).toBeGreaterThan(0);
  for (const adjudication of run.adjudications) {
    expect(adjudication.supplied, `Missing declared input: ${adjudication.source}: ${adjudication.report} / ${adjudication.body}`).toBe(true);
    const executionLine = adjudication.prompt.split('\n')
      .find(line => line.startsWith(`- ${adjudication.source}: ${adjudication.report}; execution=`));
    expect(executionLine, 'Missing fixed report execution metadata').toMatch(/execution=\S+; order=\d+;/);
  }
  expect(run.result.status, run.reasons.join('; ')).toBe('completed');
  expect(run.repairCount).toBeGreaterThan(0);
  expect(run.target).toBe(run.adjudications.at(-1)!.body);
  expect(run.visited).toContain('follow-up-review');
  expect(run.visited.some(step => step.startsWith('_loop_judge'))).toBe(false);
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

  it.each(basics)('$language/$name supplies the new initial review after replanning instead of the old follow-up', async ({ language, name }) => {
    const run = await runScenario(language, name, 'replan');
    expectReportHandoff(run);
    expect(run.adjudications.map(({ source }) => source)).toEqual(['review', 'follow-up-review', 'review']);
    expect(run.adjudications.at(-1)?.body).toBe('REPLANNED_REVIEW_FINDING');
    expect(run.visited).toContain('plan');
    expect(run.repairCount).toBe(2);
  });

  it.each(languages.flatMap(language => [
    'simple-backend', 'simple-frontend', 'simple-dual', 'simple-cqrs', 'simple-dual-cqrs', 'pure',
  ].map(name => ({ language, name }))))('$language/$name passes findings through develop and simple-core into adjudication', async ({ language, name }) => {
    expectReportHandoff(await runScenario(language, name, 'review', true));
  });

  it.each(basics)('$language/$name preserves completion without remediation when review is approved', async ({ language, name }) => {
    const run = await runScenario(language, name, 'normal');
    expect(run.result.status, run.reasons.join('; ')).toBe('completed');
    expect(run.adjudications).toHaveLength(0);
    expect(run.repairCount).toBe(0);
    expect(run.target).toBe('UNFIXED');
    expect(run.visited).toContain('review');
  });
});
