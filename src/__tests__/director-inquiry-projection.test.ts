import { beforeEach, expect, it, vi } from 'vitest';
import { directorProjection } from '../features/daemon/conversationProjection.js';
import { conversationId } from '../infra/conversations/identity.js';
import { DirectorManagerStateStore } from '../infra/director/managerState.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { DaemonDisplayFiles } from '../infra/daemon/displayFiles.js';
import { GoalSchema } from '../infra/goals/schema.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import type { SnapshotItem } from '../features/manager/conversationPort.js';
const io = vi.hoisted(() => ({ entries: vi.fn<typeof import('../features/daemon/watchers/files.js').listWatchEntries>(),
  configuration: vi.fn(), tasks: vi.fn<typeof import('../features/daemon/watchers/state.js').readWatchTasks>() }));
vi.mock('../features/daemon/watchers/files.js', async original => ({
  ...await original<typeof import('../features/daemon/watchers/files.js')>(), listWatchEntries: io.entries,
}));
vi.mock('../features/daemon/configuration.js', async original => ({
  ...await original<typeof import('../features/daemon/configuration.js')>(),
  globalDaemonConfiguration: io.configuration, readDaemonConfiguration: io.configuration,
}));
vi.mock('../features/daemon/watchers/state.js', async original => ({
  ...await original<typeof import('../features/daemon/watchers/state.js')>(), readWatchTasks: io.tasks,
}));
vi.mock('../features/daemon/watchers/goalPaths.js', () => ({
  watchGoalDirectory: vi.fn(async (cwd: string) => `${cwd}/.takt/goals`),
}));
beforeEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); io.configuration.mockResolvedValue({ language: 'en' }); io.tasks.mockResolvedValue([]); });
function fixture(recipient: 'human' | 'director') {
  const goals = [
    { repositoryDirectory: '/first', goal: GoalSchema.parse({ ...goalRecord(), questionRoute: 'director', questions: [
      { id: '650e8400-e29b-41d4-a716-446655440001', body: 'First permission?', questionType: 'permission', recipient, status: 'pending' },
      { id: '650e8400-e29b-41d4-a716-446655440002', body: 'First approach?', questionType: 'routine', recipient: 'director', status: 'pending' },
    ] }) },
    { repositoryDirectory: '/second', goal: GoalSchema.parse({ ...goalRecord(), id: '550e8400-e29b-41d4-a716-446655440001', questionRoute: 'director', questions: [
      { id: '650e8400-e29b-41d4-a716-446655440003', body: 'Second permission?', questionType: 'permission', recipient, status: 'pending' },
      { id: '650e8400-e29b-41d4-a716-446655440004', body: 'Second approach?', questionType: 'routine', recipient: 'director', status: 'pending' },
    ] }) },
  ];
  const routing = new DaemonRouting('/config');
  vi.spyOn(routing, 'routes').mockResolvedValue(['/first', '/second'].map(repositoryDirectory => ({ repositoryDirectory, workspaceId: null })));
  vi.spyOn(routing, 'display').mockImplementation(async identity => {
    if (identity.kind === 'daemon') throw new Error('Manager expected');
    return identity.kind === 'repository' ? { ...identity, repositoryDirectories: [identity.repositoryDirectory] }
      : { ...identity, name: 'Empty workspace', repositoryDirectories: [] };
  });
  io.entries.mockImplementation(async (path: string) => goals.filter(({ repositoryDirectory }) => path === `${repositoryDirectory}/.takt/goals`)
    .map(({ goal }) => ({ name: goal.id, parentPath: path, path,
      isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, isBlockDevice: () => false,
      isCharacterDevice: () => false, isFIFO: () => false, isSocket: () => false })));
  const files = new DaemonDisplayFiles();
  const read = vi.spyOn(files, 'goal').mockImplementation(async path => {
    const record = goals.find(({ repositoryDirectory, goal }) => path === `${repositoryDirectory}/.takt/goals/${goal.id}/goal.json`);
    if (record === undefined) throw new Error('Unknown goal path');
    return record.goal;
  });
  return { routing, files, read };
}
it('projects human questions from each manager repository without mixing in director questions', async () => {
  const { routing, files } = fixture('human');
  const items: SnapshotItem[] = [];
  for await (const item of directorProjection(routing, files)) items.push(item);
  expect(items.filter(({ kind }) => kind === 'inquiry')).toEqual([
    expect.objectContaining({ kind: 'inquiry', inquiry: expect.objectContaining({
      target: { repositoryDirectory: '/first', goalId: '550e8400-e29b-41d4-a716-446655440000' },
      question: expect.objectContaining({ id: '650e8400-e29b-41d4-a716-446655440001', body: 'First permission?', recipient: 'human' }),
    }) }),
    expect.objectContaining({ kind: 'inquiry', inquiry: expect.objectContaining({
      target: { repositoryDirectory: '/second', goalId: '550e8400-e29b-41d4-a716-446655440001' },
      question: expect.objectContaining({ id: '650e8400-e29b-41d4-a716-446655440003', body: 'Second permission?', recipient: 'human' }),
    }) }),
  ]);
});
it('excludes the same questions when they are addressed to the director', async () => {
  const { routing, files } = fixture('director');
  const items: SnapshotItem[] = [];
  for await (const item of directorProjection(routing, files)) items.push(item);
  expect(items.filter(({ kind }) => kind === 'inquiry')).toEqual([]);
});
it('completes Director projection when auxiliary task metadata is unreadable', async () => {
  const { routing, files } = fixture('human');
  io.tasks.mockRejectedValueOnce(new Error('bad task data'));
  const items: SnapshotItem[] = [];
  for await (const item of directorProjection(routing, files)) items.push(item);
  expect(items).toContainEqual(expect.objectContaining({ kind: 'display_event', event: expect.objectContaining({
    message: '/first/.takt/tasks.yaml: bad task data',
  }) }));
  expect(items.filter(({ kind }) => kind === 'director_goal')).toHaveLength(2);
  expect(items.filter(({ kind }) => kind === 'inquiry')).toHaveLength(2);
});
it('keeps readable questions and a diagnostic while reporting the combined read failure', async () => {
  const { routing, files, read } = fixture('human');
  read.mockRejectedValueOnce(new Error('bad goal data'));
  const items: SnapshotItem[] = [];
  await expect((async () => { for await (const item of directorProjection(routing, files)) items.push(item); })()).rejects.toThrow();
  expect(items).toContainEqual(expect.objectContaining({ kind: 'display_event', event: expect.objectContaining({ message: expect.stringContaining('/first') }) }));
  expect(items).toContainEqual(expect.objectContaining({ kind: 'inquiry', inquiry: expect.objectContaining({ target: {
    repositoryDirectory: '/second', goalId: '550e8400-e29b-41d4-a716-446655440001',
  }, question: expect.objectContaining({ id: '650e8400-e29b-41d4-a716-446655440003', body: 'Second permission?' }) }) }));
});


it('lists current managers including empty workspaces and omits fired managers and their goals', async () => {
  const { routing, files } = fixture('human');
  const first = { kind: 'repository' as const, repositoryDirectory: '/first' };
  const second = { kind: 'repository' as const, repositoryDirectory: '/second' };
  const empty = { kind: 'workspace' as const, workspaceId: '650e8400-e29b-41d4-a716-446655440010' };
  vi.spyOn(routing, 'assignments').mockResolvedValue([first, second, empty]);
  vi.spyOn(DirectorManagerStateStore.prototype, 'isFired').mockImplementation(async (id) => id === conversationId(first));

  const items: SnapshotItem[] = [];
  for await (const item of directorProjection(routing, files)) items.push(item);

  expect(items.filter((item) => item.kind === 'director_manager')).toEqual([
    { kind: 'director_manager', manager: { ...second, repositoryDirectories: ['/second'] } },
    { kind: 'director_manager', manager: { ...empty, name: 'Empty workspace', repositoryDirectories: [] } },
  ]);
  expect(items.filter((item) => item.kind === 'director_goal')).toEqual([
    expect.objectContaining({ managerId: conversationId(second), goal: expect.objectContaining({ repositoryDirectory: '/second' }) }),
  ]);
});

it.each(['completed', 'pending', 'running'] as const)('uses all related stopped tasks to decide whether a goal needs attention (%s)', async (latest) => {
  const { routing, files } = fixture('human');
  const task = { goal_id: '550e8400-e29b-41d4-a716-446655440000', created_at: '', started_at: null, completed_at: null };
  io.tasks.mockResolvedValueOnce([
    { ...task, name: 'failed-first', status: 'failed' },
    { ...task, name: 'later', status: latest },
  ]);
  const items: SnapshotItem[] = [];
  for await (const item of directorProjection(routing, files)) items.push(item);
  const goal = items.find((item) => item.kind === 'director_goal' && item.goal.id === task.goal_id);
  expect(goal?.kind === 'director_goal' && goal.needsAttention).toBe(latest === 'completed' ? true : undefined);
});
