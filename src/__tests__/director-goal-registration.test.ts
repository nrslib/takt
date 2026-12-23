import { afterEach, expect, it, vi } from 'vitest';
import { ApprovedDirectorGoalSchema, DirectorRegistrationDecisionSchema, DirectorRegistrationProgressSchema, type DirectorRegistrationDecision } from '../core/daemon/goalRegistration.js';
import { validateDirectorRegistrationDecision, registerDirectorGoal } from '../features/manager/directorGoalRegistration.js';
import { recoverDirectorRegistration, reconcileRegistration, epicReason, goalContent } from '../features/manager/directorGoalRegistrationRecovery.js';
import { handoffDirectorGoal } from '../features/director/goalRegistration.js';
import { DirectorManagerStateStore } from '../infra/director/managerState.js';
import * as repositories from '../infra/task/repositoryDirectory.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import type { AcceptedEvent } from '../core/daemon/events.js';
import type { DirectorRegistrationProgress } from '../core/daemon/goalRegistration.js';
import { conversationRecord, directorConversationRecord } from './helpers/conversation-fixtures.js';
import { DaemonEpicFiles } from '../infra/daemon/epicFiles.js';
import { epicRecord } from './helpers/epic-fixtures.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerDirectorGoalTool, DIRECTOR_REGISTRATION_TOOL } from '../features/mcp/directorGoalRegistration.js';
import * as registrationBusiness from '../features/manager/directorGoalRegistration.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { conversationId } from '../infra/conversations/identity.js';
import { createDaemonStateRequests } from '../features/daemon/stateRequests.js';
import { goalInput } from './helpers/goal-fixtures.js';

const assignment = { kind: 'workspace' as const, workspaceId: '650e8400-e29b-41d4-a716-446655440023',
  name: 'Delivery', repositoryDirectories: ['/app', '/api'] };
const proposal = ApprovedDirectorGoalSchema.parse({ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  directorConversationId: conversationId({ kind: 'daemon' }), revision: 4, managerId: conversationId(assignment),
  repositoryDirectory: '/app', summary: { ...goalInput(), acceptanceCriteria: ['一覧を表示できる', 'APIで取得できる'],
    specifications: { quint: '\r\nmodule Approved {}', quintTrace: 'approved receipt' },
  },
});
afterEach(() => vi.restoreAllMocks());

it.each([false, true])('reconciles an Epic created from the saved proposal origin (legacy=%s)', async (legacy) => {
  const { proposalId, ...oldProposal } = proposal;
  const savedProposal = legacy ? oldProposal : proposal;
  const record = { ...conversationRecord('/app'), id: proposal.managerId, assignment: { kind: 'workspace' as const, workspaceId: assignment.workspaceId } };
  vi.spyOn(ConversationStateStore.prototype, 'read').mockResolvedValue({ record, state: { version: 0, assignment: record.assignment,
    revision: 4, proposals: [], approvals: [], session: { provider: 'mock', model: null, sessionId: null } } });
  const epic = { ...epicRecord(), workspaceId: assignment.workspaceId, changes: [{ kind: 'created' as const,
    recordedAt: '2026-12-06T00:00:00Z', reason: JSON.stringify({ directorRegistration: {
      conversationId: proposal.directorConversationId, ...(legacy ? {} : { proposalId }), revision: proposal.revision,
    }, proposal: savedProposal }) }] };
  const list = vi.spyOn(DaemonEpicFiles.prototype, 'list').mockImplementation(async function* () { yield epic; });
  const progress = await reconcileRegistration('/unused', { operationId: 'old-operation', proposal: savedProposal },
    { state: 'running', decision: { kind: 'epic', members: [{ repositoryDirectory: '/app', acceptanceCriteriaIndices: [0] },
      { repositoryDirectory: '/api', acceptanceCriteriaIndices: [1] }] }, goals: [], createdGoalIds: [] });
  expect(progress).toMatchObject({ state: 'failed', epicId: epic.id, createdGoalIds: [] });
  expect(list).toHaveBeenCalledExactlyOnceWith(assignment.workspaceId);
});

it('preserves the agreement when selecting child criteria and recording the Epic original', () => {
  const approved = { ...proposal, summary: { ...proposal.summary, specifications: { gherkin: 'Feature: Original\n  Scenario: Preserve agreement' } } };
  const original = structuredClone(approved);
  expect(goalContent(approved, [1])).toEqual({ ...approved.summary, acceptanceCriteria: [approved.summary.acceptanceCriteria[1]] });
  expect(JSON.parse(epicReason(approved))).toEqual({
    directorRegistration: { conversationId: approved.directorConversationId, proposalId: approved.proposalId, revision: approved.revision }, proposal: approved,
  });
  expect(approved).toEqual(original);
});

it.each([false, true])('returns the saved registration result or explicit business failure through MCP (failure=%s)', async (failure) => {
  const progress: DirectorRegistrationProgress = { state: 'completed', decision: { kind: 'goal' }, goals: [],
    createdGoalIds: ['11111111-1111-4111-8111-111111111111'] };
  const operation = vi.spyOn(registrationBusiness, 'registerDirectorGoal');
  if (failure) operation.mockRejectedValue(new Error('repository disconnected'));
  else operation.mockResolvedValue(progress);
  const server = new McpServer({ name: 'registration-unit', version: '1.0.0' });
  const context = { operationId: 'approved-operation', proposal };
  registerDirectorGoalTool(server, { configDirectory: '/unused', currentAssignment: async () => assignment,
    currentProposal: () => context, withTurn: async (action) => action(), turnSignal: (signal) => signal });
  const client = new Client({ name: 'registration-unit-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const response = await client.callTool({ name: DIRECTOR_REGISTRATION_TOOL, arguments: { decision: { kind: 'goal' } } });
    if (failure) {
      expect(response.isError).toBe(true);
      expect(firstTextContent(response.content)).toContain('repository disconnected');
    } else {
      expect(response.isError).not.toBe(true);
      expect(JSON.parse(firstTextContent(response.content))).toEqual(progress);
    }
    expect(operation).toHaveBeenCalledWith('/unused', assignment, context, { kind: 'goal' }, expect.any(AbortSignal));
  } finally { await client.close(); await server.close(); }
});

function approvedEvent(): AcceptedEvent & { event: Extract<AcceptedEvent['event'], { kind: 'director_message' }> } {
  return { eventId: 'approved', operationId: 'approved-operation', requestId: 'approved', acceptedSequence: 1,
    conversationId: proposal.managerId, lane: 'other', source: 'director', occurredAt: '2026-12-02T00:00:00Z',
    event: { kind: 'director_message', directorConversationId: proposal.directorConversationId, origin: 'human', text: 'Approved', registration: proposal } };
}

it('hands off only the saved current director proposal with a stable admission identity', async () => {
  const store = new ConversationStateStore('/unused');
  const record = { ...directorConversationRecord(), revision: 4, proposals: [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',  revision: 4, managerId: proposal.managerId,
    repositoryDirectory: '/app', summary: proposal.summary }] };
  vi.spyOn(store, 'read').mockResolvedValue({ record, state: { assignment: record.assignment, version: 0, revision: 4,
    proposals: [record.proposals[0]!], approvals: [], session: { provider: 'mock', model: null, sessionId: null } } });
  const conversations = new DaemonConversations(store, new DaemonRouting('/unused'), new DaemonNotifications('/unused'),
    vi.fn(), vi.fn(), new FileEventStore('/unused'));
  vi.spyOn(conversations, 'ensure').mockResolvedValue(undefined);
  const resolve = vi.spyOn(conversations.routing, 'resolve').mockResolvedValue({ kind: 'workspace', workspaceId: assignment.workspaceId });
  const isFired = vi.spyOn(DirectorManagerStateStore.prototype, 'isFired').mockResolvedValue(false);
  vi.spyOn(repositories, 'resolveGitRepositoryDirectory').mockResolvedValue('/app');
  const accept = vi.fn().mockResolvedValue({ kind: 'accepted', operationId: 'delivery' });
  const turn = { conversationId: proposal.directorConversationId, operationId: 'approval', generation: 1 };
  const signal = new AbortController().signal;
  await handoffDirectorGoal(conversations, { accept }, turn, proposal.proposalId, 4, signal);
  await handoffDirectorGoal(conversations, { accept }, turn, proposal.proposalId, 4, signal);
  expect(accept.mock.calls[0]![0]).toMatchObject({ conversationId: proposal.managerId,
    event: { registration: proposal, origin: 'human' } });
  expect(accept.mock.calls[1]![0].eventId).toBe(accept.mock.calls[0]![0].eventId);
  expect(resolve).toHaveBeenCalledWith({ kind: 'repository', repositoryDirectory: '/app' });
  expect(isFired).toHaveBeenCalledWith(proposal.managerId);
  const requests = createDaemonStateRequests({ conversations, ingress: { accept }, connectedPorts: () => ['tui'] });
  for (const context of [undefined,
    { kind: 'human_approval' as const, proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', revision: 4 },
    { kind: 'human_approval' as const, proposalId: proposal.proposalId, revision: 3 },
  ]) {
    expect(await requests.handle(turn, { kind: 'handoff_director_goal', proposalId: proposal.proposalId, revision: 4 }, signal, context))
      .toMatchObject({ kind: 'error', code: 'forbidden' });
  }
  expect(accept).toHaveBeenCalledTimes(2);
  resolve.mockResolvedValueOnce({ kind: 'repository', repositoryDirectory: '/app' });
  await expect(handoffDirectorGoal(conversations, { accept }, turn, proposal.proposalId, 4, signal)).rejects.toThrow();
  isFired.mockResolvedValueOnce(true);
  await expect(handoffDirectorGoal(conversations, { accept }, turn, proposal.proposalId, 4, signal)).rejects.toThrow();
  expect(accept).toHaveBeenCalledTimes(2);
  await expect(handoffDirectorGoal(conversations, { accept }, turn, proposal.proposalId, 3, signal)).rejects.toThrow('Stale');
  expect(accept).toHaveBeenCalledTimes(2);
  const reserved = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', state: 'reserved' as const, revision: 4, goalId: '11111111-1111-4111-8111-111111111111',
    repositoryDirectory: '/app', managerId: proposal.managerId };
  vi.mocked(store.read).mockResolvedValue({ record: { ...record, approvals: [reserved] }, state: { assignment: record.assignment,
    version: 1, revision: 4, proposals: [record.proposals[0]!], approvals: [reserved], session: { provider: 'mock', model: null, sessionId: null } } });
  await expect(handoffDirectorGoal(conversations, { accept }, turn, proposal.proposalId, 4, signal)).rejects.toThrow('unresolved');
  expect(accept).toHaveBeenCalledTimes(2);
});

it('recovers an unconfirmed manager turn as a saved failure without creating artifacts', async () => {
  vi.spyOn(FileEventStore.prototype, 'withDirectorRegistrationLock').mockImplementation(async (_id, _signal, action) => action((write) => write()));
  vi.spyOn(FileEventStore.prototype, 'readDirectorDelegationEvent').mockResolvedValue(approvedEvent());
  vi.spyOn(FileEventStore.prototype, 'readDirectorRegistration').mockResolvedValue(undefined);
  vi.spyOn(ConversationStateStore.prototype, 'read').mockResolvedValue(undefined);
  const save = vi.spyOn(FileEventStore.prototype, 'saveDirectorRegistration').mockResolvedValue(undefined);
  const context = { operationId: 'approved-operation', proposal };
  const result = await recoverDirectorRegistration('/unused', context, 'manager disconnected', new AbortController().signal);
  expect(result).toMatchObject({ state: 'failed', createdGoalIds: [], error: 'manager disconnected' });
  expect(save).toHaveBeenCalledExactlyOnceWith(context.operationId, result, expect.any(Function));
});

it.each(['completed', 'failed', 'returned'] as const)('preserves a terminal %s registration result during recovery', async (state) => {
  vi.spyOn(FileEventStore.prototype, 'withDirectorRegistrationLock').mockImplementation(async (_id, _signal, action) => action((write) => write()));
  vi.spyOn(FileEventStore.prototype, 'readDirectorDelegationEvent').mockResolvedValue(approvedEvent());
  const previous = DirectorRegistrationProgressSchema.parse({ state, goals: [], createdGoalIds: [],
    ...(state === 'returned' ? { decision: { kind: 'return', reason: '担当外のリポジトリが必要です' } } : {}) });
  vi.spyOn(FileEventStore.prototype, 'readDirectorRegistration').mockResolvedValue(previous);
  const save = vi.spyOn(FileEventStore.prototype, 'saveDirectorRegistration').mockResolvedValue(undefined);
  expect(await recoverDirectorRegistration('/unused', { operationId: 'approved-operation', proposal }, 'restart', new AbortController().signal)).toEqual(previous);
  expect(save).not.toHaveBeenCalled();
});

it('accepts an Epic decomposition covering every original criterion in assigned repositories', () => {
  expect(() => validateDirectorRegistrationDecision(proposal, assignment, { kind: 'epic', members: [
    { repositoryDirectory: '/app', acceptanceCriteriaIndices: [0] },
    { repositoryDirectory: '/api', acceptanceCriteriaIndices: [1] },
  ] })).not.toThrow();
});

it.each([
  [{ repositoryDirectory: '/app', acceptanceCriteriaIndices: [0] }, { repositoryDirectory: '/api', acceptanceCriteriaIndices: [0] }],
  [{ repositoryDirectory: '/app', acceptanceCriteriaIndices: [0] }, { repositoryDirectory: '/api', acceptanceCriteriaIndices: [2] }],
  [{ repositoryDirectory: '/app', acceptanceCriteriaIndices: [0] }, { repositoryDirectory: '/app', acceptanceCriteriaIndices: [1] }],
  [{ repositoryDirectory: '/app', acceptanceCriteriaIndices: [0] }, { repositoryDirectory: '/other', acceptanceCriteriaIndices: [1] }],
])('rejects missing, unknown, duplicate-repository or unassigned Epic criteria: %j', (...members) => {
  expect(() => validateDirectorRegistrationDecision(proposal, assignment, { kind: 'epic', members })).toThrow();
});

it('rejects registration by a different manager', () => {
  expect(() => validateDirectorRegistrationDecision(proposal,
    { kind: 'repository', repositoryDirectory: '/app', repositoryDirectories: ['/app'] }, { kind: 'goal' })).toThrow();
});

it('rejects registration without an approved turn context', async () => {
  await expect(registerDirectorGoal('/unused', assignment, undefined, { kind: 'goal' }, new AbortController().signal)).rejects.toThrow();
});

it('does not accept replacement agreement content in a single-goal decision', () => {
  expect(DirectorRegistrationDecisionSchema.safeParse({ kind: 'goal', objective: 'changed' }).success).toBe(false);
});

it('accepts a return decision with a trimmed reason', () => {
  expect(DirectorRegistrationDecisionSchema.parse({ kind: 'return', reason: ' \n範囲の変更が必要です\t ' }))
    .toEqual({ kind: 'return', reason: '範囲の変更が必要です' });
});

it.each([undefined, '', ' \n\t '])('rejects an empty return reason: %j', (reason) => {
  expect(DirectorRegistrationDecisionSchema.safeParse({ kind: 'return', reason }).success).toBe(false);
});

it.each([
  { kind: 'question', body: '範囲の変更が必要です' },
  { kind: 'question', reason: '範囲の変更が必要です' },
  { kind: 'return', body: '範囲の変更が必要です' },
  { kind: 'return', reason: '範囲の変更が必要です', body: '旧フィールドは受け付けない' },
])('rejects removed registration decision names without aliases: %j', (decision) => {
  expect(DirectorRegistrationDecisionSchema.safeParse(decision).success).toBe(false);
});

it('preserves the return reason length limit', () => {
  const reason = 'あ'.repeat(128 * 1024);
  expect(DirectorRegistrationDecisionSchema.safeParse({ kind: 'return', reason }).success).toBe(true);
  expect(DirectorRegistrationDecisionSchema.safeParse({ kind: 'return', reason: reason + 'あ' }).success).toBe(false);
});

it.each<DirectorRegistrationDecision>([{ kind: 'goal' }, { kind: 'return', reason: '範囲の変更が必要です' }])(
  'validates a manager decision without changing the agreed proposal: %j', (decision) => {
    const original = structuredClone(proposal);
    validateDirectorRegistrationDecision(proposal, assignment, decision);
    expect(proposal).toEqual(original);
  });
