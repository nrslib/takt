import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runWorkflowExecution } from '../features/tasks/execute/workflowExecutionApi.js';
import { resolveTaskSpecForExecution } from '../features/tasks/execute/taskSpecContext.js';
import { buildRunPaths, buildRunPathsFromRunsDirectory } from '../core/workflow/run/run-paths.js';
import { GoalStore } from '../infra/goals/store.js';
import { invalidateAllResolvedConfigCache } from '../infra/config/index.js';
import { goalRecord } from './helpers/goal-fixtures.js';

vi.mock('../agents/runner.js', () => ({ runAgent: vi.fn() }));
import { runAgent } from '../agents/runner.js';

let project: string;
const specifications = {
  gherkin: 'Feature: SavedGherkinExport\n  Scenario: CSV\n    Then export succeeds\n',
  quint: 'module SavedQuintExport {\n  // ``` preserved\n}\n',
  alloy: 'sig SavedAlloyExport {}\n',
};
const specificationMarkers: Record<string, string> = {
  gherkin: 'SavedGherkinExport', quint: 'SavedQuintExport', alloy: 'SavedAlloyExport',
};
const runSlug = 'goal-specifications-run';
const orderContent = '# Export CSV\n\nImplement AC-EXPORT-1.';
const specificationFiles: Record<string, string> = {
  gherkin: 'gherkin.feature', quint: 'quint.qnt', alloy: 'alloy.als',
};

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'takt-goal-run-specs-{v2}-{{name}}-'));
  const workflows = join(project, '.takt', 'workflows');
  mkdirSync(workflows, { recursive: true });
  const personas = join(project, '.takt', 'facets', 'personas');
  mkdirSync(personas, { recursive: true });
  writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\n');
  writeFileSync(join(personas, 'worker.md'), 'Implement the assigned requirement.');
  writeFileSync(join(workflows, 'data.csv'), 'requirement\nAC-EXPORT-1\n');
  writeFileSync(join(workflows, 'batch.md'), 'Verify {line:1}');
  writeFileSync(join(workflows, 'spec-root.yaml'), [
    'name: spec-root', 'max_steps: 5', 'initial_step: plan', 'steps:',
    '  - name: plan', '    persona: worker', '    instruction: "Plan {task}"',
    '    rules:', '      - condition: when(true)', '        next: child',
    '  - name: child', '    kind: workflow_call', '    call: spec-child',
    '    rules:', '      - condition: COMPLETE', '        next: COMPLETE',
  ].join('\n'));
  writeFileSync(join(workflows, 'spec-child.yaml'), [
    'name: spec-child', 'subworkflow:', '  callable: true',
    'max_steps: 5', 'initial_step: implement', 'steps:',
    '  - name: implement', '    persona: worker', '    instruction: Implement the assigned requirement.',
    '    rules:', '      - condition: when(true)', '        next: verify',
    '  - name: verify', '    persona: worker',
    '    arpeggio:', '      source: csv', '      source_path: ./data.csv', '      template: ./batch.md',
    '      merge:', '        strategy: concat',
    '    rules:', '      - condition: when(true)', '        next: COMPLETE',
  ].join('\n'));
  vi.mocked(runAgent).mockImplementation(async (_persona, instruction, options) => {
    options?.onPromptResolved?.({ systemPrompt: 'worker', userInstruction: instruction });
    return { persona: 'worker', status: 'done', content: 'Completed.', timestamp: new Date() };
  });
  invalidateAllResolvedConfigCache();
});

afterEach(() => {
  vi.clearAllMocks();
  rmSync(project, { recursive: true, force: true });
  invalidateAllResolvedConfigCache();
});

it('passes the current agreement to later root, child and Arpeggio runs while retaining the earlier run context', async () => {
  const original = { ...goalRecord(), objective: 'Original delivery objective', acceptanceCriteria: ['Original delivery criterion'], specifications };
  const store = new GoalStore(project);
  await store.create(original);
  const clone = join(project, 'clone');
  mkdirSync(clone);
  const source = '.takt/tasks/revise-delivery';
  mkdirSync(join(project, source), { recursive: true });
  writeFileSync(join(project, source, 'order.md'), 'Implement the current goal agreement.');
  async function execute(slug: string) {
    const paths = buildRunPaths(clone, slug);
    const taskSpec = resolveTaskSpecForExecution(project, clone, source, slug, paths);
    const result = await runWorkflowExecution({ projectCwd: project, cwd: clone, workflowIdentifier: 'spec-root',
      workflowResourceRoot: join(project, '.takt'), goalId: original.id, task: taskSpec.taskPrompt, taskSpec,
      reportDirName: slug, outputMode: 'silent', handleSigint: false, skipWorktreeRuntimeProtection: true });
    expect(result.success, JSON.stringify(result)).toBe(true);
    return paths;
  }
  function files(directory: string): Record<string, string> {
    return Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile()).map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [path, readFileSync(path, 'utf8')];
      }));
  }
  const first = await execute('previous-agreement-run');
  const previousFiles = files(first.contextTaskAbs);
  const current = { objective: 'Current delivery objective', outOfScope: ['Current delivery exclusion'],
    acceptanceCriteria: ['Current delivery criterion'], constraints: ['Current delivery constraint'],
    specifications: { gherkin: 'Feature: CurrentDelivery\n  Scenario: Delivery\n    Then current delivery succeeds\n' } };
  await store.update(original.id, (goal) => ({ ...goal, ...current, acceptanceCriteriaVersion: 2 }));
  vi.mocked(runAgent).mockClear();
  const next = await execute('current-agreement-run');
  const staged = files(next.contextTaskAbs);
  const agreement = Object.entries(staged).find(([, content]) => [current.objective, ...current.outOfScope,
    ...current.acceptanceCriteria, ...current.constraints].every((value) => content.includes(value)));
  expect(agreement, 'The run context must contain the current agreement in addition to its specifications').toBeDefined();
  const [agreementPath, content] = agreement!;
  expect(content).toMatch(/\b2\b/u);
  expect(content).not.toContain(original.objective);
  expect(content).not.toContain(original.acceptanceCriteria[0]);
  const specificationPath = join(next.contextTaskAbs, 'specifications', 'gherkin.feature');
  expect(readFileSync(specificationPath, 'utf8')).toBe(current.specifications.gherkin);
  expect(readdirSync(join(next.contextTaskAbs, 'specifications'))).toEqual(['gherkin.feature']);
  const calls = vi.mocked(runAgent).mock.calls;
  expect(calls.map(([, , options]) => options?.workflowMeta?.currentStep)).toEqual(['plan', 'implement', 'verify']);
  for (const [, prompt] of calls) {
    expect(prompt).toContain(agreementPath);
    expect(prompt).toContain(specificationPath);
  }
  expect(files(first.contextTaskAbs)).toEqual(previousFiles);
});

it.each([
  { language: 'ja', specs: specifications, central: false, legacy: false },
  { language: 'en', specs: { gherkin: specifications.gherkin }, central: true, legacy: false },
  { language: 'ja', specs: undefined, central: false, legacy: true },
  { language: 'en', specs: {}, central: false, legacy: false },
] as const)('stages saved specifications and notifies root and child steps: %j', async ({ language, specs, central, legacy }) => {
  writeFileSync(join(project, '.takt', 'config.yaml'), `provider: mock\nlanguage: ${language}\n`);
  invalidateAllResolvedConfigCache();
  const withoutSpecifications = specs === undefined || Object.keys(specs).length === 0;
  const previousAgreement = { objective: 'Previous objective', outOfScope: ['Previous exclusion'],
    acceptanceCriteria: ['Previous criterion'], constraints: ['Previous constraint'] };
  const goal = { ...goalRecord(), ...(withoutSpecifications ? previousAgreement : {}),
    ...(specs === undefined ? {} : { specifications: specs }) };
  const store = new GoalStore(project);
  await store.create(goal);
  const clone = join(project, 'clone');
  mkdirSync(clone);
  const runsDirectory = central ? join(project, 'state', 'runs') : undefined;
  const sourceTaskDir = '.takt/tasks/export';
  mkdirSync(join(project, sourceTaskDir), { recursive: true });
  const order = legacy ? `${orderContent}\n\n${specifications.quint}` : orderContent;
  writeFileSync(join(project, sourceTaskDir, 'order.md'), order);
  const expectedFiles = specs === undefined ? [] : Object.keys(specs).map((notation) => specificationFiles[notation]!);
  async function execute(slug: string) {
    const runPaths = runsDirectory === undefined
      ? buildRunPaths(clone, slug)
      : buildRunPathsFromRunsDirectory(runsDirectory, slug);
    const taskSpec = resolveTaskSpecForExecution(project, clone, sourceTaskDir, slug, runPaths);
    vi.mocked(runAgent).mockClear();
    const result = await runWorkflowExecution({
      projectCwd: project, cwd: clone, workflowIdentifier: 'spec-root',
      workflowResourceRoot: join(project, '.takt'), goalId: goal.id,
      task: taskSpec.taskPrompt, taskSpec, reportDirName: slug,
      outputMode: 'silent', handleSigint: false, skipWorktreeRuntimeProtection: true,
      ...(runsDirectory === undefined ? {} : { runPathsDirectory: runsDirectory }),
    });
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(readFileSync(runPaths.contextTaskOrderAbs, 'utf8')).toBe(order);
    const directory = join(runPaths.contextTaskAbs, 'specifications');
    const prompts = [...vi.mocked(runAgent).mock.calls];
    expect(prompts.map(([, , options]) => options?.workflowMeta?.currentStep)).toEqual(['plan', 'implement', 'verify']);
    if (expectedFiles.length === 0) {
      expect(existsSync(directory)).toBe(false);
      for (const [, prompt] of prompts) expect(prompt).not.toContain(directory);
    } else {
      expect(readdirSync(directory).sort()).toEqual(expectedFiles.sort());
      for (const [notation, body] of Object.entries(specs!)) {
        const file = specificationFiles[notation]!;
        const path = join(directory, file);
        expect(readFileSync(path, 'utf8')).toBe(body);
        for (const [, prompt] of prompts) {
          expect(prompt).toContain(path);
          expect(prompt).not.toContain(body);
          expect(prompt).not.toContain(specificationMarkers[notation]!);
        }
      }
    }
    expect(existsSync(join(project, sourceTaskDir, 'specifications'))).toBe(false);
    return { runPaths, prompts };
  }

  const first = await execute(runSlug);
  if (withoutSpecifications) {
    const previousPath = join(first.runPaths.contextTaskAbs, 'goal-agreement.json');
    expect(JSON.parse(readFileSync(previousPath, 'utf8'))).toMatchObject({ goalId: goal.id,
      acceptanceCriteriaVersion: 1, ...previousAgreement });
    for (const [, prompt] of first.prompts) expect(prompt).toContain(previousPath);

    const currentAgreement = { objective: 'Current delivery objective', outOfScope: ['Current delivery exclusion'],
      acceptanceCriteria: ['Current delivery criterion'], constraints: ['Current delivery constraint'] };
    await store.update(goal.id, (saved) => ({ ...saved, ...currentAgreement, acceptanceCriteriaVersion: 2 }));
    const next = await execute(`${runSlug}-revised`);
    const currentPath = join(next.runPaths.contextTaskAbs, 'goal-agreement.json');
    expect(JSON.parse(readFileSync(currentPath, 'utf8'))).toMatchObject({ goalId: goal.id,
      acceptanceCriteriaVersion: 2, ...currentAgreement });
    for (const [, prompt] of next.prompts) {
      expect(prompt).toContain(currentPath);
      expect(prompt).not.toContain(previousPath);
    }
  }
});
