import { afterEach, expect, it, vi } from 'vitest';
import { approveGoalRevision, prepareGoalRevision, publishGoalRevisions } from '../features/director/goalRevision.js';
import { createDaemonStateRequests } from '../features/daemon/stateRequests.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
import { DaemonEpicFiles } from '../infra/daemon/epicFiles.js';
import { goalAgreement, reviseGoalDefinition } from '../infra/goals/revision.js';
import { conversationId } from '../infra/conversations/identity.js';
import { DirectorManagerStateStore } from '../infra/director/managerState.js';
import * as repositories from '../infra/task/repositoryDirectory.js';
import { conversationRecord, directorConversationRecord } from './helpers/conversation-fixtures.js';
import { epicRecord } from './helpers/epic-fixtures.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import type { DaemonIngress } from '../core/daemon/ports.js';

afterEach(() => vi.restoreAllMocks());
const repository = '/app';
const manager = { kind: 'repository' as const, repositoryDirectory: repository, repositoryDirectories: [repository] };
const managerId = conversationId(manager);
const directorId = conversationId({ kind: 'daemon' });
const approvedAt = '2026-12-09T00:00:00.000Z';
const proposalId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const turn = { conversationId: directorId, operationId: 'approval', generation: 1 };
const signal = new AbortController().signal;
const revision = { goalId: goalRecord().id, baseVersion: 1, previous: goalAgreement(goalRecord()), reason: 'Changed scope' };
const agreement = { ...goalAgreement(goalRecord()), objective: 'Revised agreement' };
const saved = () => reviseGoalDefinition(goalRecord(), { proposalId, proposalRevision: 1, directorConversationId: directorId,
  managerId, goalRevision: revision, agreement, approvedAt });

function fixture() {
  const record = { ...directorConversationRecord(), proposals: [{ proposalId, revision: 1, managerId,
    repositoryDirectory: repository, goalRevision: revision, summary: agreement }] };
  const store = new ConversationStateStore('/unused');
  const read = vi.spyOn(store, 'read').mockResolvedValue({ record, state: { assignment: record.assignment,
    version: 0, revision: 1, proposals: record.proposals, approvals: [], session: { provider: 'mock', model: null, sessionId: null } } });
  const conversations = new DaemonConversations(store, new DaemonRouting('/unused'), new DaemonNotifications('/unused'),
    vi.fn(), vi.fn(), new FileEventStore('/unused'));
  vi.spyOn(conversations, 'ensure').mockResolvedValue(undefined);
  const resolve = vi.spyOn(conversations.routing, 'resolve').mockResolvedValue(manager);
  const fired = vi.spyOn(DirectorManagerStateStore.prototype, 'isFired').mockResolvedValue(false);
  vi.spyOn(repositories, 'resolveGitRepositoryDirectory').mockResolvedValue(repository);
  const update = vi.spyOn(DaemonPersistedFiles.prototype, 'reviseGoal').mockResolvedValue(saved());
  const marked = { ...saved(), definitionHistory: saved().definitionHistory!.map(entry => ({ ...entry, notificationPending: undefined })) };
  const mark = vi.spyOn(DaemonPersistedFiles.prototype, 'markGoalRevisionPublished').mockResolvedValue(marked);
  const accept = vi.fn<DaemonIngress['accept']>().mockImplementation(async event => ({ kind: 'accepted',
    eventId: event.eventId, operationId: 'notice', acceptedSequence: 1 }));
  return { conversations, read, resolve, update, mark, accept, fired };
}

it('takes the proposal base and previous agreement from the saved goal and rejects terminal or Epic member targets', async () => {
  const get = vi.spyOn(DaemonPersistedFiles.prototype, 'readGoal').mockResolvedValue(goalRecord());
  expect(await prepareGoalRevision('/unused', manager, repository, goalRecord().id, revision.reason)).toEqual(revision);
  expect(get).toHaveBeenCalledExactlyOnceWith(repository, goalRecord().id);
  get.mockResolvedValueOnce(undefined);
  await expect(prepareGoalRevision('/unused', manager, repository, goalRecord().id, revision.reason)).rejects.toThrow('Goal does not exist');
  const failure = new Error('Goal is unreadable');
  get.mockRejectedValueOnce(failure);
  await expect(prepareGoalRevision('/unused', manager, repository, goalRecord().id, revision.reason)).rejects.toThrow(failure);
  get.mockResolvedValueOnce({ ...goalRecord(), executionStatus: 'aborted' });
  await expect(prepareGoalRevision('/unused', manager, repository, goalRecord().id, revision.reason)).rejects.toThrow('Aborted');
  const workspace = { kind: 'workspace' as const, workspaceId: epicRecord().workspaceId,
    name: 'Workspace', repositoryDirectories: [repository] };
  vi.spyOn(DaemonEpicFiles.prototype, 'list').mockImplementation(async function* () {
    yield { ...epicRecord(), members: [{ repositoryDirectory: repository, goalId: goalRecord().id }] };
  });
  await expect(prepareGoalRevision('/unused', workspace, repository, goalRecord().id, revision.reason)).rejects.toThrow('Epic member');
});

it('rejects missing, stale or mismatched human approval context before writing a goal or notifying a manager', async () => {
  const f = fixture();
  const requests = createDaemonStateRequests({ conversations: f.conversations, ingress: { accept: f.accept }, connectedPorts: () => [] });
  const contexts = [undefined,
    { kind: 'human_approval' as const, proposalId, revision: 1 },
    { kind: 'human_approval' as const, proposalId, revision: 2, occurredAt: approvedAt },
    { kind: 'human_approval' as const, proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', revision: 1, occurredAt: approvedAt }];
  for (const context of contexts) {
    expect(await requests.handle(turn, { kind: 'approve_goal_revision', proposalId, revision: 1 }, signal, context))
      .toMatchObject({ kind: 'error', code: 'forbidden' });
  }
  const managerRecord = conversationRecord(repository);
  f.read.mockResolvedValueOnce({ record: managerRecord, state: { assignment: managerRecord.assignment,
    version: 0, revision: 1, proposals: [], approvals: [], session: { provider: 'mock', model: null, sessionId: null } } });
  expect(await requests.handle({ ...turn, conversationId: managerId }, { kind: 'approve_goal_revision', proposalId, revision: 1 }, signal,
    { kind: 'human_approval', proposalId, revision: 1, occurredAt: approvedAt })).toMatchObject({ kind: 'error', code: 'forbidden' });
  expect(f.update).not.toHaveBeenCalled();
  expect(f.accept).not.toHaveBeenCalled();
});

it('applies only the saved proposal through an authenticated approval and rejects stale or reassigned targets', async () => {
  const f = fixture();
  const requests = createDaemonStateRequests({ conversations: f.conversations, ingress: { accept: f.accept }, connectedPorts: () => [] });
  expect(await requests.handle(turn, { kind: 'approve_goal_revision', proposalId, revision: 1 }, signal,
    { kind: 'human_approval', proposalId, revision: 1, occurredAt: approvedAt })).toMatchObject({ kind: 'goal_revised', version: 2, notificationPending: false });
  expect(f.update).toHaveBeenCalledExactlyOnceWith(repository, { proposalId, proposalRevision: 1, directorConversationId: directorId,
    managerId, goalRevision: revision, agreement, approvedAt }, signal);
  await expect(approveGoalRevision(f.conversations, { accept: f.accept }, turn, proposalId, 2, approvedAt, signal)).rejects.toThrow('Stale');
  f.resolve.mockResolvedValueOnce({ kind: 'repository', repositoryDirectory: '/other' });
  await expect(approveGoalRevision(f.conversations, { accept: f.accept }, turn, proposalId, 1, approvedAt, signal)).rejects.toThrow('assignment');
  f.fired.mockResolvedValueOnce(true);
  await expect(approveGoalRevision(f.conversations, { accept: f.accept }, turn, proposalId, 1, approvedAt, signal)).rejects.toThrow('assignment');
  expect(f.update).toHaveBeenCalledTimes(1);
});

it('retains pending publication after rejection or receipt-save failure and retries the same manager event identity', async () => {
  const f = fixture();
  f.accept.mockResolvedValueOnce({ kind: 'rejected', reason: 'capacity' });
  await expect(publishGoalRevisions('/unused', repository, saved(), { accept: f.accept })).rejects.toThrow('notification pending');
  expect(f.mark).not.toHaveBeenCalled();
  f.mark.mockRejectedValueOnce(new Error('Receipt unavailable'));
  await expect(publishGoalRevisions('/unused', repository, saved(), { accept: f.accept })).rejects.toThrow('Receipt unavailable');
  await publishGoalRevisions('/unused', repository, saved(), { accept: f.accept });
  const events = f.accept.mock.calls.map(([event]) => event);
  expect(events).toHaveLength(3);
  expect(events[1]).toEqual(events[0]);
  expect(events[2]).toEqual(events[0]);
  expect(events[0]).toMatchObject({ conversationId: managerId, occurredAt: approvedAt,
    event: { kind: 'goal_revised', goalId: goalRecord().id, previousVersion: 1, version: 2,
      historyPath: 'definitionHistory.0', reason: revision.reason, changes: [{ path: 'objective',
        previous: JSON.stringify(revision.previous.objective), proposed: JSON.stringify(agreement.objective), truncated: false }] } });
  f.accept.mockClear();
  await publishGoalRevisions('/unused', repository, { ...saved(), definitionHistory: saved().definitionHistory!.map(entry => ({ ...entry, notificationPending: undefined })) }, { accept: f.accept });
  expect(f.accept).not.toHaveBeenCalled();
});

it('keeps a notification within daemon capacity while retaining complete large agreements in history', async () => {
  const f = fixture();
  const before = 'a'.repeat(128 * 1024);
  const after = 'b'.repeat(128 * 1024);
  const goal = { ...goalRecord(), objective: before, specifications: { gherkin: before, quint: before, alloy: before } };
  const revised = reviseGoalDefinition(goal, { proposalId, proposalRevision: 1, directorConversationId: directorId, managerId,
    goalRevision: { ...revision, previous: goalAgreement(goal) }, agreement: { ...goalAgreement(goal), objective: after,
      specifications: { gherkin: after, quint: after, alloy: after } }, approvedAt });
  f.mark.mockResolvedValueOnce({ ...revised, definitionHistory: revised.definitionHistory!.map(entry => ({ ...entry, notificationPending: undefined })) });
  const published = await publishGoalRevisions('/unused', repository, revised, { accept: f.accept });
  const notification = f.accept.mock.calls[0]![0];
  if (notification.event.kind !== 'goal_revised') throw new Error('Expected a goal revision notification');
  expect(Buffer.byteLength(JSON.stringify(notification))).toBeLessThan(1024 * 1024);
  expect(notification.event.changes).toHaveLength(4);
  expect(notification.event.changes.every((change: { truncated: boolean }) => change.truncated)).toBe(true);
  expect(notification.event.historyPath).toBe('definitionHistory.0');
  expect(published.definitionHistory![0]!.previous.specifications!.gherkin).toBe(before);
  expect(published.definitionHistory![0]!.agreement.specifications!.gherkin).toBe(after);
});

it('delivers the before and after values for all agreement paths to the saved manager', async () => {
  const f = fixture();
  const previous = { ...goalRecord(), objective: 'Old objective', outOfScope: ['Old exclusion'],
    acceptanceCriteria: ['Old criterion'], constraints: ['Old constraint'],
    specifications: { gherkin: 'Old Gherkin', quint: 'Old Quint', alloy: 'Old Alloy' } };
  const proposed = { objective: 'New objective', outOfScope: ['New exclusion'],
    acceptanceCriteria: ['New criterion'], constraints: ['New constraint'],
    specifications: { gherkin: 'New Gherkin', quint: 'New Quint', alloy: 'New Alloy' } };
  const revised = reviseGoalDefinition(previous, { proposalId, proposalRevision: 1, directorConversationId: directorId, managerId,
    goalRevision: { ...revision, previous: goalAgreement(previous) }, agreement: proposed, approvedAt });
  await publishGoalRevisions('/unused', repository, revised, { accept: f.accept });
  const event = f.accept.mock.calls[0]![0];
  expect(event.conversationId).toBe(managerId);
  if (event.event.kind !== 'goal_revised') throw new Error('Expected revision notification');
  expect(event.event.changes).toEqual([
    ...(['objective', 'outOfScope', 'acceptanceCriteria', 'constraints'] as const).map(path => ({
      path, previous: JSON.stringify(previous[path]), proposed: JSON.stringify(proposed[path]), truncated: false,
    })),
    ...(['gherkin', 'quint', 'alloy'] as const).map(notation => ({ path: `specifications.${notation}`,
      previous: JSON.stringify(previous.specifications[notation]), proposed: JSON.stringify(proposed.specifications[notation]), truncated: false,
    })),
  ]);
});
