import * as privateFiles from '../shared/utils/private-file.js';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { ZodError } from 'zod/v4';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { GoalStore } from '../infra/goals/store.js';
import { StandaloneInquiryStore } from '../infra/goals/standalone-inquiries.js';
import { iteratePendingInquiries, listPendingInquiries } from '../infra/goals/pending-inquiries.js';
import { iterateTestDisplayEvents } from './helpers/manager-display-items.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import type { Goal } from '../infra/goals/schema.js';
import { basename } from 'node:path';
import { formatGoalNotification } from '../infra/goals/notifications.js';
import { conversationProjection } from '../features/daemon/conversationProjection.js';
import { DaemonRouting, projectKey } from '../features/daemon/routing.js';
import { DaemonDisplayFiles } from '../infra/daemon/displayFiles.js';
import { DaemonEpicFiles } from '../infra/daemon/epicFiles.js';
import { EpicStore } from '../infra/epics/store.js';
import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { epicDefinition, epicRecord, secondGoalId } from './helpers/epic-fixtures.js';
import { createEpic, getEpic, updateEpicDefinition } from '../infra/epics/index.js';
import { buildTurnBusinessContext } from '../features/daemonTurn/turnContext.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { FileDaemonWatchSource } from '../features/daemon/watchSource.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
let directory: string;
let repository: string;
function assignment() { return { kind: 'repository' as const, repositoryDirectory: repository, repositoryDirectories: [repository] }; }
function save(goal: Goal) {
  const path = join(repository, '.takt', 'goals', goal.id); mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'goal.json'), JSON.stringify(goal));
}
async function collect<T>(source: AsyncIterable<T>) { const values: T[] = []; for await (const value of source) values.push(value); return values; }
beforeEach(() => { directory = getGlobalConfigDir(); repository = join(directory, 'repository'); mkdirSync(repository); });
afterEach(() => vi.restoreAllMocks());

it('restores Epic definitions and retained history larger than 16 MiB saved by the public API', async () => {
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'Large Epic', repositoryDirectories: [] });
  const owner = { globalConfigDirectory: directory, workspaceId: workspace.id };
  const objective = 'x'.repeat(8 * 1024 * 1024);
  const original = await createEpic({ ...owner, ...epicDefinition(), objective, reason: 'Create integration definition' });
  const path = join(directory, 'workspaces', workspace.id, 'epics', original.id, 'epic.json');
  expect(statSync(path).size).toBeGreaterThan(16 * 1024 * 1024);
  const files = new DaemonEpicFiles(directory);
  expect(await files.get(workspace.id, original.id)).toEqual(await getEpic({ ...owner, epicId: original.id }));
  expect(await collect(files.list(workspace.id))).toEqual([original]);

  const updated = await updateEpicDefinition({ ...owner, epicId: original.id,
    changes: { objective: `${objective} updated` }, reason: 'Retain the previous definition' });
  expect(statSync(path).size).toBeGreaterThan(16 * 1024 * 1024);
  const identity = { kind: 'workspace' as const, workspaceId: workspace.id };
  const project = () => collect(conversationProjection(new DaemonRouting(directory), new DaemonDisplayFiles(), identity));
  for (const _attempt of [1, 2]) {
    const items = await project();
    expect(items.filter((item) => item.kind === 'epic')).toEqual([
      { kind: 'epic', epic: updated, memberProgress: [], recovery: [] },
    ]);
    expect(items.filter((item) => item.kind === 'display_event')).toEqual([]);
  }
  const assignment = await new DaemonRouting(directory).display(identity);
  const businessContext = await buildTurnBusinessContext(assignment, null, directory);
  const context = JSON.parse(businessContext);
  expect(Buffer.byteLength(JSON.stringify(context.epics))).toBeLessThanOrEqual(16 * 1024);
  expect(context.epics).toMatchObject([{ epic: { id: updated.id, status: updated.status, revision: updated.revision,
    detailsTruncated: true, retrieval: expect.stringContaining('takt_get_epic') }, recovery: [] }]);
  expect(context.epics[0].epic.objective.length).toBeLessThan(updated.objective.length);
  expect(businessContext).not.toContain(updated.objective);
  const errors = vi.fn();
  const conversations = new DaemonConversations(new ConversationStateStore(directory), new DaemonRouting(directory),
    new DaemonNotifications(directory), async () => {}, errors, { readTurns: async () => [] });
  const source = new FileDaemonWatchSource(conversations, async () => {}, errors);
  const epicReads = vi.spyOn(DaemonEpicFiles.prototype, 'get');
  try {
    epicReads.mockClear();
    expect(await source.hasWork(new DaemonPersistedFiles(directory))).toBe(true);
    expect(epicReads).toHaveBeenCalledOnce();
    expect(await source.hasWork(new DaemonPersistedFiles(directory))).toBe(true);
    expect(epicReads).toHaveBeenCalledOnce();
    expect(await source.patrols()).toMatchObject([{ workspaceId: workspace.id, epicIds: [updated.id] }]);
    expect(epicReads).toHaveBeenCalledOnce();
    expect(errors).not.toHaveBeenCalled();
  } finally {
    await source.close();
    await conversations.close();
  }
  expect(await getEpic({ ...owner, epicId: original.id })).toEqual(updated);
});

it('puts only open goals in the turn preamble and counts finished goals without their contents', async () => {
  const open = { ...goalRecord(), objective: 'Open goal objective' };
  const paused: Goal = { ...goalRecord(), id: '650e8400-e29b-41d4-a716-000000000001', objective: 'Paused goal objective', executionStatus: 'paused' };
  const completed: Goal = { ...goalRecord(), id: '650e8400-e29b-41d4-a716-000000000002', objective: 'Completed goal objective', status: 'completed',
    completion: { goalBranch: open.branch, goalSha: 'a'.repeat(40), targetBranch: 'main', targetSha: 'b'.repeat(40), summary: 'Done', instructions: [],
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } } };
  const aborted: Goal = { ...goalRecord(), id: '650e8400-e29b-41d4-a716-000000000003', objective: 'Aborted goal objective', executionStatus: 'aborted' };
  for (const goal of [open, paused, completed, aborted]) save(goal);

  const businessContext = await buildTurnBusinessContext(assignment(), null, directory);

  const memory = JSON.parse(businessContext).goals;
  expect(memory.repositories).toEqual([expect.objectContaining({ repositoryDirectory: repository, goalCount: 2, finishedGoalCount: 2 })]);
  expect(memory.repositories[0].goals.map((goal: { id: string }) => goal.id)).toEqual([open.id, paused.id]);
  expect(memory.truncated).toBe(false);
  for (const goal of [completed, aborted]) {
    expect(businessContext).not.toContain(goal.id);
    expect(businessContext).not.toContain(goal.objective);
  }
});

it('projects each Epic on demand and preserves later read failures', async () => {
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'Epics', repositoryDirectories: [] });
  const records = [epicRecord(), { ...epicRecord(), id: secondGoalId }]
    .map((epic) => ({ ...epic, workspaceId: workspace.id })).sort((a, b) => a.id.localeCompare(b.id));
  const store = new EpicStore(directory, workspace.id);
  for (const record of records) await store.create(record);
  const get = vi.spyOn(DaemonEpicFiles.prototype, 'get');
  const identity = { kind: 'workspace' as const, workspaceId: workspace.id };
  const read = () => conversationProjection(new DaemonRouting(directory), new DaemonDisplayFiles(), identity);
  const iterator = read();
  expect((await iterator.next()).value).toMatchObject({ kind: 'assignment' });
  expect(get).not.toHaveBeenCalled();
  expect((await iterator.next()).value).toMatchObject({ kind: 'epic', epic: records[0] });
  expect(get).toHaveBeenCalledTimes(1);
  expect((await iterator.next()).value).toMatchObject({ kind: 'epic', epic: records[1] });
  expect(get).toHaveBeenCalledTimes(2);
  expect((await iterator.next()).done).toBe(true);
  writeFileSync(join(directory, 'workspaces', workspace.id, 'epics', records[1]!.id, 'epic.json'), '{');
  const failed = read();
  await failed.next();
  await failed.next();
  expect((await failed.next()).value).toMatchObject({ kind: 'display_event' });
  await expect(failed.next()).rejects.toThrow();
});

it('reports corrupt tasks while projecting goals and inquiries with awaiting-merge goals treated as human waits', async () => {
  const active = { ...goalRecord(), questions: [createInquiry({ body: 'Goal question' })] };
  const waiting: Goal = { ...goalRecord(), id: '650e8400-e29b-41d4-a716-446655440000', status: 'awaiting_merge', completion: {
    goalBranch: active.branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'verified', instructions: [],
    changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
  } };
  save(active); save(waiting);
  const standalone = await new StandaloneInquiryStore(directory, assignment()).create({ body: 'Standalone question' });
  const tasksPath = join(repository, '.takt', 'tasks.yaml');
  writeFileSync(tasksPath, 'tasks: [');

  const items = await collect(conversationProjection(new DaemonRouting(directory), new DaemonDisplayFiles(), assignment()));

  expect(items.filter((item) => item.kind === 'goal')).toEqual([active, waiting].map((goal) => ({ kind: 'goal', goal: {
    id: goal.id, objective: goal.objective, status: goal.status, executionStatus: goal.executionStatus,
    repositoryDirectory: repository, awaitingHumanMerge: goal.id === waiting.id,
  } })));
  expect(items.filter((item) => item.kind === 'inquiry').map((item) => item.inquiry.question.id).sort())
    .toEqual([active.questions[0]!.id, standalone.id].sort());
  expect(items.filter((item) => item.kind === 'display_event')).toEqual([{ kind: 'display_event', event: {
    id: JSON.stringify(['diagnostic', tasksPath]), message: expect.stringContaining(tasksPath),
  } }]);
});

it.each(['json', 'schema', 'id'] as const)('reports the exact standalone inquiry file and stops on a %s failure', async (failure) => {
  const root = join(directory, 'projects', projectKey(repository), 'inquiries');
  mkdirSync(root, { recursive: true });
  const question = { ...createInquiry({ body: 'Readable inquiry' }), id: '10000000-0000-4000-8000-000000000001' };
  writeFileSync(join(root, `${question.id}.json`), JSON.stringify(question));
  const path = join(root, '10000000-0000-4000-8000-000000000002.json');
  writeFileSync(path, failure === 'json' ? '{' : failure === 'schema' ? '{}' : JSON.stringify(question));

  const projection = conversationProjection(new DaemonRouting(directory), new DaemonDisplayFiles(), assignment());
  expect((await projection.next()).value).toMatchObject({ kind: 'assignment' });
  expect((await projection.next()).value).toMatchObject({ kind: 'inquiry', inquiry: { question: { id: question.id } } });
  expect((await projection.next()).value).toMatchObject({ kind: 'display_event', event: {
    id: JSON.stringify(['diagnostic', path]), message: expect.stringContaining(path),
  } });
  await expect(projection.next()).rejects.toThrow(failure === 'json' ? SyntaxError
    : failure === 'schema' ? ZodError : 'Display inquiry identity mismatch');
});

it.each(['the goal directory', 'goal.json'] as const)('skips a goal whose %s disappears after listing without a diagnostic', async (target) => {
  const kept = goalRecord();
  const deleted = { ...goalRecord(), id: '650e8400-e29b-41d4-a716-446655440000' };
  save(kept); save(deleted);
  const files = new DaemonDisplayFiles();
  const read = files.goal.bind(files);
  vi.spyOn(files, 'goal').mockImplementation(async (path) => {
    if (basename(dirname(path)) === deleted.id) rmSync(target === 'goal.json' ? path : dirname(path), { recursive: true });
    return read(path);
  });

  const items = await collect(conversationProjection(new DaemonRouting(directory), files, assignment()));

  expect(items.filter((item) => item.kind === 'goal').map((item) => item.goal.id)).toEqual([kept.id]);
  expect(items.filter((item) => item.kind === 'display_event')).toEqual([]);
});

it('reads only the demanded goal payload and reports corruption discovered before the next pull', async () => {
  const first = goalRecord(); const second = { ...first, id: '650e8400-e29b-41d4-a716-446655440000' };
  save(first); save(second);
  const iterator = new GoalStore(repository).iterate();
  expect((await iterator.next()).value).toEqual(first);
  writeFileSync(join(repository, '.takt', 'goals', second.id, 'goal.json'), '{broken');
  await expect(iterator.next()).rejects.toThrow('Invalid goal file');
  await iterator.return(undefined);
});

it('cancels a read before the next corrupt goal without materializing a full list', async () => {
  const first = goalRecord(); save(first);
  const second = { ...first, id: '650e8400-e29b-41d4-a716-446655440000' }; save(second);
  writeFileSync(join(repository, '.takt', 'goals', second.id, 'goal.json'), '{broken');
  const list = vi.spyOn(GoalStore.prototype, 'list').mockRejectedValue(new Error('forbidden array read'));
  const iterator = new GoalStore(repository).iterate();
  expect((await iterator.next()).value).toEqual(first);
  expect(await iterator.return(undefined)).toMatchObject({ done: true });
  expect(list).not.toHaveBeenCalled();
});

it('retains inquiry ordering and full values without either goal or standalone array reads', async () => {
  const questions = [3, 1, 2].map((time) => ({ ...createInquiry({ body: `Question ${time}`, options: ['CSV', 'JSON'] }),
    createdAt: `2026-10-24T00:00:0${time}.000Z` }));
  save({ ...goalRecord(), questions });
  await new StandaloneInquiryStore(directory, assignment()).create({ body: 'Standalone' });
  const expected = (await listPendingInquiries(directory, assignment())).inquiries;
  const list = vi.spyOn(GoalStore.prototype, 'list').mockRejectedValue(new Error('forbidden array read'));
  const standalone = vi.spyOn(StandaloneInquiryStore.prototype, 'listPending').mockRejectedValue(new Error('forbidden array read'));
  expect(await collect(iteratePendingInquiries(directory, assignment()))).toEqual(expected);
  expect(list).not.toHaveBeenCalled(); expect(standalone).not.toHaveBeenCalled();
});

it('projects notifications sequentially with the existing IDs, formatting and startup exclusion while hiding work logs', async () => {
  const boundary = Date.parse('2026-10-24T00:00:01.000Z');
  const goal = { ...goalRecord(), workLog: [{ id: '650e8400-e29b-41d4-a716-446655440001',
    summary: 'old work', recordedAt: '2026-10-24T00:00:00.000Z' }], notifications: [{
    id: '650e8400-e29b-41d4-a716-446655440002', kind: 'progress' as const,
    body: 'current notice', recordedAt: '2026-10-24T00:00:02.000Z',
  }] };
  save(goal);
  const expected = [
    { id: JSON.stringify([repository, goal.id, 'notification', goal.notifications[0]!.id]),
      message: formatGoalNotification(goal, goal.notifications[0]!, 'en', basename(repository), 'tui') },
  ];
  const list = vi.spyOn(GoalStore.prototype, 'list').mockRejectedValue(new Error('forbidden array read'));
  expect(await collect(iterateTestDisplayEvents(assignment(), 'en', boundary))).toEqual(expected);
  expect(list).not.toHaveBeenCalled();
  const unbounded = await collect(iterateTestDisplayEvents(assignment(), 'en', -Infinity));
  expect(unbounded).toEqual(expected);
  expect(await new GoalStore(repository).get(goal.id)).toEqual(goal);
});

it('reads each goal once when independently ordering multiple inquiries or display events', async () => {
  const goals = [5, 6].map((prefix) => ({ ...goalRecord(), id: `${prefix}50e8400-e29b-41d4-a716-446655440000`,
    questions: Array.from({ length: 4 }, (_, index) => createInquiry({ body: `Question ${prefix}/${index}` })),
    notifications: Array.from({ length: 4 }, (_, index) => ({ id: `${prefix}50e8400-e29b-41d4-a716-44665544000${index}`,
      kind: 'progress' as const, body: `Notice ${index}`, recordedAt: '2026-10-24T00:00:00.000Z' })),
  }));
  for (const goal of goals) save(goal);
  const reads = vi.spyOn(privateFiles, 'readPrivateFileState');
  for (const source of [iteratePendingInquiries(directory, assignment()), iterateTestDisplayEvents(assignment(), 'en', -Infinity)]) {
    reads.mockClear();
    const items = await collect<unknown>(source);
    expect(items).toHaveLength(8);
    expect(reads.mock.calls.map(([path]) => path).filter((path) => basename(path) === 'goal.json').sort())
      .toEqual(goals.map((goal) => join(repository, '.takt', 'goals', goal.id, 'goal.json')).sort());
  }
});
