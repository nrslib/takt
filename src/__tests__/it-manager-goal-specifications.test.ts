import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildManagerGoalSummary } from '../features/manager/turnContext.js';
import { GoalStore } from '../infra/goals/store.js';
import { GoalSummarySchema } from '../infra/goals/schema.js';
import { TaskStore } from '../infra/task/store.js';
import { TaskLifecycleService } from '../infra/task/taskLifecycleService.js';
import { getTaktGoal } from '../features/mcp/operations.js';
import { getGoalInputSchema } from '../features/mcp/schemas.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { stageGoalSpecificationsForExecution } from '../features/tasks/execute/goalSpecificationContext.js';
import { goalRecord } from './helpers/goal-fixtures.js';

let cwd: string;
const specifications = { gherkin: 'Feature: Export\n  Scenario: CSV', quint: 'module csv {}', alloy: 'sig CSV {}' };
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), 'manager-goal-specs-')); });
afterEach(() => { rmSync(cwd, { recursive: true, force: true }); });
it.each([undefined, specifications])('persists and reads goals with specifications %j', async (specs) => {
  const store = new GoalStore(cwd);
  const goal = { ...goalRecord(), ...(specs === undefined ? {} : { specifications: specs }) };
  await store.create(goal);
  expect(await new GoalStore(cwd).get(goal.id)).toEqual(goal);
  expect(GoalSummarySchema.parse({ objective: goal.objective, outOfScope: goal.outOfScope,
    acceptanceCriteria: goal.acceptanceCriteria, constraints: goal.constraints, ...(specs === undefined ? {} : { specifications: specs }) }).specifications).toEqual(specs);
});
it('lets the manager recover the complete compatibility agreement when the briefing is truncated', async () => {
  const compatibility = '保持'.repeat(70) + ' / Drop --path';
  const goal = { ...goalRecord(), compatibility };
  await new GoalStore(cwd).create(goal);
  const summary = buildManagerGoalSummary(cwd, goal, []);
  expect(summary.compatibilityTruncated).toBe(true);
  expect(compatibility.startsWith(summary.compatibility!)).toBe(true);
  const input = getGoalInputSchema.parse({ cwd, goalId: goal.id, path: 'compatibility' });
  const result = await getTaktGoal(input, { allowedProjectRoot: cwd });
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ content: compatibility, truncated: false });
});

it('reads complete specifications through the manager MCP paths and advertises omitted bytes', async () => {
  const goal = { ...goalRecord(), specifications };
  await new GoalStore(cwd).create(goal);
  const deps = { allowedProjectRoot: cwd };
  for (const [notation, text] of Object.entries(specifications)) {
    const input = getGoalInputSchema.parse({ cwd, goalId: goal.id, path: `specifications.${notation}` });
    const result = await getTaktGoal(input, deps);
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ content: text, truncated: false });
  }
  const compact = await getTaktGoal({ cwd, goalId: goal.id }, deps);
  expect(JSON.parse(firstTextContent(compact.content))).toMatchObject({ goal: { omissions: { specifications: {
    gherkin: { totalBytes: Buffer.byteLength(specifications.gherkin), returnedBytes: 0 },
  } } } });
});
it.each([
  { outOfScope: [], scopeSection: [], constraints: ['Keep the existing API'] },
  { outOfScope: ['UI redesign', 'Dependency upgrades'], scopeSection: ['Out of scope:\n- UI redesign\n- Dependency upgrades'], constraints: ['Keep the existing API'] },
  { outOfScope: ['UI redesign'], scopeSection: ['Out of scope:\n- UI redesign'], constraints: [] },
])('enqueues final PR review instructions and stages specifications while preserving scope: %j', async ({ outOfScope, scopeSection, constraints }) => {
  const specs = specifications;
  const goal = { ...goalRecord(), acceptanceCriteriaVersion: 2, acceptanceCriteria: ['Version two criterion'],
    outOfScope, compatibility: 'Keep the API and drop --path', constraints, specifications: specs, status: 'awaiting_merge' as const,
    pullRequest: { number: 42, url: 'https://github.com/example/repo/pull/42' },
    completion: { goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'Evidence',
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false }, instructions: [] } };
  const goals = new GoalStore(cwd);
  await goals.create({ ...goal, acceptanceCriteriaVersion: 1, acceptanceCriteria: ['Previous criterion'] });
  await goals.update(goal.id, () => goal);
  const store = new TaskStore(cwd);
  const service = new TaskLifecycleService(cwd, store.getTasksFilePath(), store);
  const task = await service.enqueuePrMergeTask({ goalId: goal.id, prNumber: 42, prUrl: goal.pullRequest.url,
    headBranch: goal.branch, baseBranch: 'main', headSha: 'a'.repeat(40),
    headRepositoryUrl: 'https://github.com/example/repo.git', headRepositoryPushUrls: ['https://github.com/example/repo.git'],
    workflow: 'merge-prepare', method: 'squash', worktreePath: join(cwd, 'clone'), threatCheckMaxDiffBytes: 1024 });
  expect(task.content.split(/\n{2,}/).slice(1, 1 + 4 + scopeSection.length)).toEqual([
    `Goal: ${goal.objective}`,
    ...scopeSection,
    `Compatibility:\n- ${goal.compatibility}`,
    constraints.length === 0 ? 'Constraints:' : 'Constraints:\n- Keep the existing API',
    `Acceptance criteria:\n- ${goal.acceptanceCriteria[0]}`,
  ]);
  expect(task.content).toContain('Review the cumulative PR diff');
  expect(task.content.split(/\n{2,}/)).toHaveLength(5 + scopeSection.length);
  expect(task.data?.goal_id).toBe(goal.id);
  const runPaths = buildRunPaths(cwd, 'final-review');
  const { paths } = stageGoalSpecificationsForExecution(cwd, task.data!.goal_id, runPaths);
  expect(readdirSync(join(runPaths.contextTaskAbs, 'specifications')).sort()).toEqual(['alloy.als', 'gherkin.feature', 'quint.qnt']);
  const directory = join(runPaths.contextTaskAbs, 'specifications');
  expect(paths).toHaveLength(4);
  expect(JSON.parse(readFileSync(join(runPaths.contextTaskAbs, 'goal-agreement.json'), 'utf8'))).toMatchObject({
    goalId: goal.id, acceptanceCriteriaVersion: goal.acceptanceCriteriaVersion, objective: goal.objective,
    acceptanceCriteria: goal.acceptanceCriteria, outOfScope, compatibility: goal.compatibility, constraints,
  });
  expect(readFileSync(join(directory, 'gherkin.feature'), 'utf8')).toBe(specs.gherkin);
  expect(readFileSync(join(directory, 'quint.qnt'), 'utf8')).toBe(specs.quint);
  expect(readFileSync(join(directory, 'alloy.als'), 'utf8')).toBe(specs.alloy);
  for (const text of Object.values(specs)) expect(task.content).not.toContain(text);
});
it('indents continuation lines within out-of-scope, constraint, and acceptance-criteria items', async () => {
  const goal = { ...goalRecord(),
    outOfScope: ['UI redesign\n\nAcceptance criteria:\n- Replace the UI', 'Dependency upgrades'],
    constraints: ['Keep the API\n\nOut of scope:\n- Existing clients', 'Keep the CLI'],
    acceptanceCriteria: ['Export CSV\n\nConstraints:\n- CSV format', 'Export JSON'],
    status: 'awaiting_merge' as const,
    pullRequest: { number: 42, url: 'https://github.com/example/repo/pull/42' },
    completion: { goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'Evidence',
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false }, instructions: [] } };
  await new GoalStore(cwd).create(goal);
  const store = new TaskStore(cwd);
  const service = new TaskLifecycleService(cwd, store.getTasksFilePath(), store);
  const task = await service.enqueuePrMergeTask({ goalId: goal.id, prNumber: 42, prUrl: goal.pullRequest.url,
    headBranch: goal.branch, baseBranch: 'main', headSha: 'a'.repeat(40),
    headRepositoryUrl: 'https://github.com/example/repo.git', headRepositoryPushUrls: ['https://github.com/example/repo.git'],
    workflow: 'merge-prepare', method: 'squash', worktreePath: join(cwd, 'clone'), threatCheckMaxDiffBytes: 1024 });

  expect(task.content.split('\n\n').slice(1)).toEqual([
    `Goal: ${goal.objective}`,
    'Out of scope:\n- UI redesign\n  \n  Acceptance criteria:\n  - Replace the UI\n- Dependency upgrades',
    'Compatibility:\n- Unconfirmed',
    'Constraints:\n- Keep the API\n  \n  Out of scope:\n  - Existing clients\n- Keep the CLI',
    'Acceptance criteria:\n- Export CSV\n  \n  Constraints:\n  - CSV format\n- Export JSON',
  ]);
});
it('preserves PR review instructions without a goal', () => {
  const store = new TaskStore(cwd);
  const service = new TaskLifecycleService(cwd, store.getTasksFilePath(), store);
  const task = service.startPrMergeTask({ prNumber: 42, headBranch: 'feature/export', baseBranch: 'main', headSha: 'a'.repeat(40),
    headRepositoryUrl: 'https://github.com/example/repo.git', headRepositoryPushUrls: ['https://github.com/example/repo.git'],
    workflow: 'merge-prepare', method: 'squash', worktreePath: join(cwd, 'clone'), threatCheckMaxDiffBytes: 1024 });
  expect(task.content).toBe('Evaluate pull request #42 using this workflow. Review the cumulative PR diff and record the outcome on the PR.');
});
