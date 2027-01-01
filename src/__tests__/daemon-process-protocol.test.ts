import { describe, expect, it } from 'vitest';
import {
  TURN_PROTOCOL_VERSION, MAX_PROCESS_PROGRESS_BYTES,
  parseDaemonProcessMessage, parseTurnProcessMessage,
  type DaemonProcessMessage, type TurnProcessMessage,
} from '../core/daemon/processProtocol.js';
import { input, turnState } from './helpers/controlledDaemon.js';
import { AcceptedEventSchema, EventRecordSchema, EventRecordWriteSchema, StoredResultSchema } from '../infra/daemon/eventRecord.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ManagerEventSchema } from '../infra/goals/events.js';
import { managerInboxTurnEvent } from '../features/daemon/inboxEvent.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { goalAgreement, goalAgreementChanges } from '../infra/goals/revision.js';

const common = { protocolVersion: TURN_PROTOCOL_VERSION, launchId: 'launch-1' } as const;
const turn = { conversationId: 'conversation', operationId: 'operation', generation: 1 };
const acceptedEvent = { ...input('event'), operationId: turn.operationId, acceptedSequence: 1, lane: 'human' as const };
const change = { operationId: 'save-1', expectedVersion: 0, session: turnState().session };
const request: TurnProcessMessage = { ...common, kind: 'daemon_request', turn, requestId: 'rpc-1', request: { kind: 'save_conversation', change } };

describe('daemon turn process protocol', () => {
  it('preserves goal revision comparisons through durable events and child turn IPC', () => {
    const previous = goalAgreement(goalRecord());
    const event = { ...acceptedEvent, lane: 'other', source: 'director', event: {
      kind: 'goal_revised', repositoryDirectory: '/repo', goalId: goalRecord().id, previousVersion: 1, version: 2,
      changes: goalAgreementChanges(previous, { ...previous, objective: 'Changed objective', specifications: { gherkin: 'Feature: Changed' } }),
      historyPath: 'definitionHistory.0',
      reason: 'Changed requirements', approvedAt: '2026-12-09T00:00:00.000Z',
    } };
    const record = { state: 'queued', event };
    expect(EventRecordWriteSchema.parse(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(EventRecordSchema.parse(JSON.parse(JSON.stringify(record)))).toEqual(record);
    const start = { ...common, kind: 'start_turn', input: { event, turn, state: turnState() } };
    expect(parseDaemonProcessMessage(JSON.parse(JSON.stringify(start)), common.launchId)).toEqual(start);
    const approval = { ...request, request: { kind: 'approve_goal_revision', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1 } };
    expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(approval)), common.launchId)).toEqual(approval);
    expect(() => parseTurnProcessMessage({ ...approval, request: { ...approval.request, agreement: previous } }, common.launchId)).toThrow();
    const reply = { ...common, kind: 'daemon_reply', turn, requestId: 'rpc-1', reply: {
      kind: 'goal_revised', goalId: goalRecord().id, version: 2, notificationPending: true,
    } };
    expect(parseDaemonProcessMessage(JSON.parse(JSON.stringify(reply)), common.launchId)).toEqual(reply);
  });
  it('roundtrips internal registration recovery and its explicit clearing without relaxing new approvals', () => {
    const registrationRecovery = { goalId: '11111111-1111-4111-8111-111111111111', revision: 4, repositoryDirectory: '/repo',
      summary: { objective: 'Reserved', outOfScope: [], acceptanceCriteria: ['Ready'], constraints: [] } };
    const start = { ...common, kind: 'start_turn', input: { event: acceptedEvent, turn, state: { ...turnState(), registrationRecovery } } };
    expect(parseDaemonProcessMessage(JSON.parse(JSON.stringify(start)), common.launchId)).toEqual(start);
    for (const value of [registrationRecovery, null]) {
      const save = { ...request, request: { kind: 'save_conversation', change: { operationId: 'recovery', expectedVersion: 0, registrationRecovery: value } } };
      expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(save)), common.launchId)).toEqual(save);
    }
  });
  it('roundtrips optional director image IDs in the admission request', () => {
    const admission = { kind: 'accept_director_message', eventId: 'image-event', requestId: 'image-request',
      conversationId: 'manager', occurredAt: '2026-12-04T00:00:00Z', text: 'Inspect', origin: 'director',
      imageAttachmentIds: ['11111111-1111-4111-8111-111111111111'] };
    const frame = { ...request, request: admission };
    expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(frame)), common.launchId)).toEqual(frame);
    for (const imageAttachmentIds of [['unknown'], '../image.png', [null]]) {
      expect(() => parseTurnProcessMessage({ ...frame, request: { ...admission, imageAttachmentIds } }, common.launchId)).toThrow();
    }
  });

  it('roundtrips request cancellation using the existing launch, turn and request identity', () => {
    const cancellation = { ...common, kind: 'cancel_daemon_request', turn, requestId: 'rpc-1' };
    expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(cancellation)), common.launchId)).toEqual(cancellation);
    expect(() => parseTurnProcessMessage({ ...cancellation, requestId: '' }, common.launchId)).toThrow();
    expect(() => parseTurnProcessMessage({ ...cancellation, launchId: 'old' }, common.launchId)).toThrow();
  });
  it('roundtrips tool identities, batched completions and applied file changes', () => {
    const toolActivity = { callId: 'call', operationId: turn.operationId, generation: turn.generation };
    const toolId = 'provider-tool-'.repeat(30);
    for (const event of [
      { type: 'tool_use', data: { id: toolId, tool: 'Read', input: { file_path: 'a.ts' } }, toolActivity },
      { type: 'tool_output', data: { id: toolId, tool: 'Read', output: 'stream' }, toolActivity },
      { type: 'tool_result', data: { id: toolId, completedToolIds: [toolId, 'second'], content: '日'.repeat(MAX_PROCESS_PROGRESS_BYTES), isError: true }, toolActivity },
      { type: 'tool_result', data: { id: 'patch', content: 'update: a.ts', isError: false, fileChangeApplied: true }, toolActivity },
    ]) {
      const message = { ...common, kind: 'turn_progress', turn, message: { kind: 'tool_event', eventId: 'event', event } };
      expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(message)), common.launchId)).toEqual(message);
    }
  });
  it.each(['human', 'manager', undefined] as const)('preserves resumed origin %s through inbox, storage and IPC', (origin) => {
    const saved = ManagerEventSchema.parse({ kind: 'resumed', goalId: '650e8400-e29b-41d4-a716-446655440000',
      createdAt: '2026-11-10T00:00:00Z', ...(origin === undefined ? {} : { origin }) });
    const event = { ...acceptedEvent, lane: 'other', event: managerInboxTurnEvent('/repo', saved) };
    const record = { state: 'queued', event };
    expect(EventRecordSchema.parse(JSON.parse(JSON.stringify(record)))).toEqual(record);
    const message = { ...common, kind: 'start_turn', input: { event, turn, state: turnState() } };
    expect(parseDaemonProcessMessage(JSON.parse(JSON.stringify(message)), common.launchId)).toEqual(message);
    expect(event.event).toEqual({ kind: 'goal_resumed', repositoryDirectory: '/repo', goalId: saved.goalId,
      ...(origin === undefined ? {} : { origin }) });
  });

  it.each(['human', 'director', undefined] as const)('preserves director origin %s without inferring authorship from text', (origin) => {
    const event = { ...acceptedEvent, lane: 'other', source: 'director', event: {
      kind: 'director_message', directorConversationId: 'director', text: 'The human says stop.',
      ...(origin === undefined ? {} : { origin }),
    } };
    const record = { state: 'queued', event };
    expect(EventRecordSchema.parse(JSON.parse(JSON.stringify(record)))).toEqual(record);
    const message = { ...common, kind: 'start_turn', input: { event, turn, state: turnState() } };
    expect(parseDaemonProcessMessage(JSON.parse(JSON.stringify(message)), common.launchId)).toEqual(message);
  });

  it.each([undefined, { goalId: '22222222-2222-4222-8222-222222222222', repositoryDirectory: '/repository' }])(
    'preserves a Director inquiry reminder through event storage and child process delivery (%j)',
    (goal) => {
      const directorTurn = { ...turn, conversationId: conversationId({ kind: 'daemon' }) };
      const event = { ...acceptedEvent, conversationId: directorTurn.conversationId, lane: 'other', source: 'watcher', event: {
        kind: 'director_inquiry_reminder', managerId: 'manager', questionId: '11111111-1111-4111-8111-111111111111',
        ...(goal === undefined ? {} : { goal }),
      } };
      const record = { state: 'queued', event };
      const restored = EventRecordSchema.parse(JSON.parse(JSON.stringify(record)));
      expect(restored).toEqual(record);
      const message = { ...common, kind: 'start_turn', input: { event: restored.event, turn: directorTurn,
        state: { ...turnState(), assignment: { kind: 'daemon' } } } };
      expect(parseDaemonProcessMessage(JSON.parse(JSON.stringify(message)), common.launchId)).toEqual(message);
    },
  );

  it('requires a known origin for a new director state request', () => {
    const value = { kind: 'accept_director_message', eventId: 'new', requestId: 'new', conversationId: 'target',
      occurredAt: '2026-11-10T00:00:00Z', text: 'message' };
    for (const origin of [undefined, 'unknown', 'manager']) {
      expect(() => parseTurnProcessMessage({ ...request, request: { ...value, origin } }, common.launchId)).toThrow();
    }
    for (const origin of ['human', 'director']) {
      const message = { ...request, request: { ...value, origin } };
      expect(parseTurnProcessMessage(message, common.launchId)).toEqual(message);
    }
  });

  it('roundtrips one manager request containing all repository paths and lock timing', () => {
    const managerRequest = { kind: 'add_director_manager', repositoryDirectories: ['/work/a', '/work/b'],
      assignmentLockTiming: { attempt: 2, lockWaitMs: 123.5 } };
    const message = { ...request, request: managerRequest };
    expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(message)), common.launchId)).toEqual(message);
    expect(() => parseTurnProcessMessage({ ...message, request: { kind: 'add_director_manager', repositoryDirectory: '/work/a',
      assignmentLockTiming: managerRequest.assignmentLockTiming } }, common.launchId)).toThrow();
    for (const assignmentLockTiming of [undefined, { attempt: 1, lockWaitMs: -1 }, { attempt: 1, lockWaitMs: Infinity },
      { attempt: 0, lockWaitMs: 0 }, { attempt: 1.5, lockWaitMs: 0 }]) {
      expect(() => parseTurnProcessMessage({ ...message, request: { ...managerRequest, assignmentLockTiming } }, common.launchId)).toThrow();
    }
  });

  it('preserves a targeted director message through request, event storage and manager process delivery', () => {
    const value = { kind: 'accept_director_message', eventId: 'targeted', requestId: 'targeted', conversationId: 'conversation',
      occurredAt: '2026-11-10T00:00:00Z', text: 'merge the saved PR', origin: 'human', repositoryDirectory: '/work/b' };
    const message = { ...request, request: value };
    expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(message)), common.launchId)).toEqual(message);
    const event = { ...acceptedEvent, lane: 'other', source: 'director', event: {
      kind: 'director_message', directorConversationId: 'director', text: value.text, origin: value.origin, repositoryDirectory: value.repositoryDirectory,
    } };
    const record = { state: 'queued', event };
    expect(EventRecordWriteSchema.parse(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(EventRecordSchema.parse(JSON.parse(JSON.stringify(record)))).toEqual(record);
    const start = { ...common, kind: 'start_turn', input: { event, turn, state: turnState() } };
    expect(parseDaemonProcessMessage(JSON.parse(JSON.stringify(start)), common.launchId)).toEqual(start);
  });

  it('preserves the session context key in start_turn, save_conversation and turn results through JSON', () => {
    const state = turnState();
    const session = { ...state.session, contextKey: 'system-prompt-fingerprint' };
    const start: DaemonProcessMessage = { ...common, kind: 'start_turn', input: {
      event: acceptedEvent, turn, state: { ...state, session },
    } };
    expect(parseDaemonProcessMessage(JSON.parse(JSON.stringify(start)), common.launchId)).toEqual(start);
    const savedChange = { ...change, session };
    const save: TurnProcessMessage = { ...request, request: { kind: 'save_conversation', change: savedChange } };
    expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(save)), common.launchId)).toEqual(save);
    for (const outcome of [
      { kind: 'completed', result: { kind: 'reply', message: 'done' }, change: savedChange },
      { kind: 'failed', message: 'failed', change: savedChange },
      { kind: 'interrupted', change: savedChange },
    ] as const) {
      const finished: TurnProcessMessage = { ...common, kind: 'turn_finished', turn, outcome };
      expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(finished)), common.launchId)).toEqual(finished);
    }
  });

  it('accepts intermediate text over the display limit as received and rejects extra fields', () => {
    const value = { ...common, kind: 'turn_progress', turn,
      message: { kind: 'turn_text', message: 'a'.repeat(MAX_PROCESS_PROGRESS_BYTES) } };
    expect(parseTurnProcessMessage(value, common.launchId)).toEqual(value);
    const over = { ...value, message: { kind: 'turn_text', message: 'あ'.repeat(Math.ceil(MAX_PROCESS_PROGRESS_BYTES / 3)) } };
    expect(parseTurnProcessMessage(over, common.launchId)).toEqual(over);
    expect(() => parseTurnProcessMessage({ ...value, message: { kind: 'turn_text', message: 'safe', input: { command: 'private' } } }, common.launchId)).toThrow();
  });

  it.each(['コードを読む', 'あ'.repeat(256)])('accepts a bounded Bash description: %s', (description) => {
    const value = { ...common, kind: 'turn_progress', turn, message: { kind: 'tool', tool: 'Bash', description } };
    expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(value)), common.launchId)).toEqual(value);
  });

  it.each([
    { kind: 'tool', tool: 'Bash', description: 'あ'.repeat(257) },
    { kind: 'tool', tool: 'Bash', description: 'line\nline' },
    { kind: 'tool', tool: 'Bash', description: '\u001b[31mred' },
    { kind: 'tool', tool: 'Bash', description: 'line\u2028line' },
    { kind: 'tool', tool: 'Bash', description: 42 },
    { kind: 'tool', tool: 'Bash', description: 'safe', command: 'private command' },
    { kind: 'tool', tool: 'Read', description: 'private input' },
  ])('rejects invalid descriptions and unauthorized input fields: %#', (message) => {
    expect(() => parseTurnProcessMessage({ ...common, kind: 'turn_progress', turn, message }, common.launchId)).toThrow();
  });

  it('transfers a standalone answer through the existing director message event shape', () => {
    const event = { ...acceptedEvent, lane: 'other', source: 'director', event: {
      kind: 'director_message', directorConversationId: 'director', text: 'A person answered a standalone inquiry.',
      inquiryAnswer: { questionId: 'question-1', question: 'Which format?', answer: { text: 'CSV', source: 'tui', answeredBy: 'human', answeredAt: '2026-11-06T00:00:00Z' } },
    } };
    const message = { ...common, kind: 'start_turn', input: { event, turn, state: turnState() } };
    expect(parseDaemonProcessMessage(JSON.parse(JSON.stringify(message)), common.launchId)).toEqual(message);
    expect(AcceptedEventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });

  it('restores persisted standalone answer event kinds by normalizing them to director messages', () => {
    for (const event of [
      { kind: 'workspace_inquiry_answered', questionId: '650e8400-e29b-41d4-a716-446655440001',
        answer: { text: 'Export', source: 'tui', answeredAt: '2026-11-06T00:00:00Z' } },
      { kind: 'inquiry_answered', repositoryDirectory: '/repo', goalId: null,
        questionId: '650e8400-e29b-41d4-a716-446655440002',
        answer: { text: 'CSV', source: 'slack', answeredAt: '2026-11-06T00:00:00Z' } },
    ]) {
      const record = EventRecordSchema.parse({ state: 'queued', event: {
        ...acceptedEvent, lane: 'other', event,
      } });
      expect(record.event.event).toMatchObject({ kind: 'director_message', inquiryAnswer: { questionId: event.questionId,
        answer: { ...event.answer, answeredBy: 'human' } } });
    }
  });

  it.each(['queued', 'running', 'settling', 'settled'] as const)(
    'migrates a producer-identified legacy answer only when reading a %s record', (state) => {
      const workspaceId = '650e8400-e29b-41d4-a716-446655440001';
      const inquiryAnswer = { questionId: '650e8400-e29b-41d4-a716-446655440002',
        answer: { text: 'CSV', source: 'tui', answeredAt: '2026-11-06T00:00:00Z' } };
      const eventId = `workspace-answer-${workspaceId}-${inquiryAnswer.questionId}`;
      const saved = { ...acceptedEvent, eventId, requestId: eventId,
        conversationId: conversationId({ kind: 'workspace', workspaceId }), source: 'director', lane: 'other',
        occurredAt: inquiryAnswer.answer.answeredAt, event: { kind: 'director_message',
          directorConversationId: conversationId({ kind: 'daemon' }),
          text: `A person answered a standalone inquiry. ${JSON.stringify(inquiryAnswer)}` } };
      const identity = { ...turn, conversationId: saved.conversationId };
      const record = { state, event: saved,
        ...(state === 'running' ? { turn: identity } : {}),
        ...(['settling', 'settled'].includes(state) ? { result: { ...identity, event: saved, outcome: { kind: 'interrupted' } } } : {}) };
      expect(EventRecordWriteSchema.parse(JSON.parse(JSON.stringify(record)))).toEqual(record);
      const restored = EventRecordSchema.parse(JSON.parse(JSON.stringify(record)));
      const normalized = { ...saved, event: { ...saved.event, inquiryAnswer: { ...inquiryAnswer,
        answer: { ...inquiryAnswer.answer, answeredBy: 'human' } } } };
      expect(restored.event).toEqual(normalized);
      if (restored.state === 'settling' || restored.state === 'settled') expect(restored.result.event).toEqual(normalized);
      const authored = { ...saved, event: { ...saved.event, origin: 'director' } };
      expect(EventRecordSchema.parse({ state: 'queued', event: authored }).event).toEqual(authored);
    },
  );

  it('limits workspace answer publication to a question ID', () => {
    const publication = { kind: 'publish_workspace_inquiry_answer', questionId: '650e8400-e29b-41d4-a716-446655440001' };
    expect(parseTurnProcessMessage({ ...request, request: publication }, common.launchId)).toMatchObject({ request: publication });
    for (const extra of [{ workspaceId: 'other' }, { conversationId: 'other' }, { answer: { text: 'forged' } }]) {
      expect(() => parseTurnProcessMessage({ ...request, request: { ...publication, ...extra } }, common.launchId)).toThrow();
    }
    expect(() => parseTurnProcessMessage({ ...request, request: { ...publication, questionId: 'invalid' } }, common.launchId)).toThrow();
  });
  it('rejects a nullable goal reference in a goal inquiry answer event', () => {
    const event = { ...acceptedEvent, lane: 'other', source: 'run', event: {
      kind: 'inquiry_answered', repositoryDirectory: '/repo', goalId: null,
      questionId: '650e8400-e29b-41d4-a716-446655440002',
      answer: { text: 'CSV', source: 'slack', answeredAt: '2026-11-06T00:00:00Z' },
    } };
    const message = { ...common, kind: 'start_turn', input: { event, turn, state: turnState() } };
    expect(() => parseDaemonProcessMessage(JSON.parse(JSON.stringify(message)), common.launchId)).toThrow();
  });

  it.each(['goal_registered', 'goal_resumed'] as const)('keeps a goal ID mandatory for %s events', (kind) => {
    const event = { ...acceptedEvent, lane: 'other', source: 'run', event: { kind, repositoryDirectory: '/repo', goalId: null } };
    expect(() => parseDaemonProcessMessage({ ...common, kind: 'start_turn', input: { event, turn, state: turnState() } }, common.launchId)).toThrow();
  });

  it.each(['reply', 'notice'] as const)('preserves %s results through process messages and stored results', (kind) => {
    const outcome = { kind: 'completed' as const, result: { kind, message: 'Same text' } };
    const message = { ...common, kind: 'turn_finished', turn, outcome };
    expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(message)), common.launchId)).toEqual(message);
    const stored = { ...turn, event: acceptedEvent, outcome };
    expect(StoredResultSchema.parse(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
  });

  it('preserves a created goal proposal through IPC send and receive validation and storage', () => {
    const outcome = { kind: 'completed', result: { kind: 'proposal_created',
      proposal: { revision: 7, repositoryDirectory: '/repository' }, message: 'ゴール案を作成しました' } };
    const message = { ...common, kind: 'turn_finished', turn, outcome };
    const sent = parseTurnProcessMessage(message, common.launchId);
    expect(parseTurnProcessMessage(JSON.parse(JSON.stringify(sent)), common.launchId)).toEqual(message);
    const stored = { ...turn, event: acceptedEvent, outcome };
    expect(StoredResultSchema.parse(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
  });

  it.each([
    { proposal: null },
    { proposal: { revision: 0, repositoryDirectory: '/repository' } },
    { proposal: { revision: -1, repositoryDirectory: '/repository' } },
    { proposal: { revision: 1.5, repositoryDirectory: '/repository' } },
    { proposal: { revision: Number.MAX_SAFE_INTEGER + 1, repositoryDirectory: '/repository' } },
    { proposal: { repositoryDirectory: '/repository' } },
    { proposal: { revision: 7 } },
    { proposal: { revision: 7, repositoryDirectory: 42 } },
    { proposal: { revision: 7, repositoryDirectory: '' } },
    { proposal: { revision: 7, repositoryDirectory: 'relative/repository' } },
    { proposal: { revision: 7, repositoryDirectory: '/repository', extra: true } },
    { message: null },
    { extra: true },
  ])('rejects malformed created goal proposal results at the IPC and storage boundaries: %#', (invalid) => {
    const result = { kind: 'proposal_created', proposal: { revision: 7, repositoryDirectory: '/repository' },
      message: 'ゴール案を作成しました', ...invalid };
    expect(() => parseTurnProcessMessage({ ...common, kind: 'turn_finished', turn,
      outcome: { kind: 'completed', result } }, common.launchId)).toThrow();
    expect(() => StoredResultSchema.parse({ ...turn, event: acceptedEvent,
      outcome: { kind: 'completed', result } })).toThrow();
  });

  it.each<DaemonProcessMessage>([
    { ...common, kind: 'initialize', conversationId: turn.conversationId, assignment: turnState().assignment, configDirectory: '/config' },
    { ...common, kind: 'start_turn', input: { event: acceptedEvent, turn, state: turnState() } },
    { ...common, kind: 'interrupt', turn },
    { ...common, kind: 'result_committed', turn },
    { ...common, kind: 'shutdown' },
    { ...common, kind: 'daemon_reply', turn, requestId: 'rpc-1', reply: { kind: 'state_saved', version: 1, duplicate: false } },
  ])('validates daemon message $kind', (value) => {
    expect(parseDaemonProcessMessage(value, common.launchId)).toEqual(value);
    expect(() => parseTurnProcessMessage(value, common.launchId)).toThrow();
  });

  it('delivers a PR publication failure to the manager turn', () => {
    const event = { ...acceptedEvent, lane: 'other' as const, source: 'run' as const,
      event: { kind: 'goal_pr_failed' as const, repositoryDirectory: '/repo', goalId: 'goal',
        expectedSha: 'a'.repeat(40), reason: 'commit_refs' },
    };
    const message = { ...common, kind: 'start_turn', input: { event, turn, state: turnState() } };
    expect(parseDaemonProcessMessage(message, common.launchId)).toEqual(message);
  });

  it.each<TurnProcessMessage>([
    { ...common, kind: 'ready' },
    { ...common, kind: 'turn_progress', turn, message: 'progress' },
    { ...common, kind: 'turn_progress', turn, message: { kind: 'thinking' } },
    { ...common, kind: 'turn_progress', turn, message: { kind: 'tool', tool: 'mcp__takt__read' } },
    { ...common, kind: 'turn_finished', turn, outcome: { kind: 'completed', result: { kind: 'reply', message: 'done' }, change } },
    { ...common, kind: 'turn_finished', turn, outcome: { kind: 'failed', message: 'failed' } },
    { ...common, kind: 'turn_finished', turn, outcome: { kind: 'interrupted' } },
    { ...common, kind: 'shutdown_complete' },
    request,
  ])('validates child message $kind', (value) => {
    expect(parseTurnProcessMessage(value, common.launchId)).toEqual(value);
    expect(() => parseDaemonProcessMessage(value, common.launchId)).toThrow();
  });

  it.each([
    { kind: 'accept_director_message', eventId: 'event-2', requestId: 'admission-1', conversationId: 'target', occurredAt: '2026-11-03T00:00:00Z', text: 'message', origin: 'human' },
    { kind: 'notify_director', notificationId: 'notice-1', message: 'notice', subject: { key: 'goal', state: 'done' } },
    { kind: 'get_delivery', conversationId: 'target' },
  ])('accepts the limited state operation $kind', (stateRequest) => {
    expect(parseTurnProcessMessage({ ...request, request: stateRequest }, common.launchId)).toMatchObject({ request: stateRequest });
  });

  it.each([
    { ...common, kind: 'daemon_reply', turn, requestId: 'rpc', reply: { kind: 'event_accepted', admission: { kind: 'accepted', eventId: 'event', operationId: 'operation', acceptedSequence: 1 } } },
    { ...common, kind: 'daemon_reply', turn, requestId: 'rpc', reply: { kind: 'notification_saved', notificationId: 'notice', saved: true } },
    { ...common, kind: 'daemon_reply', turn, requestId: 'rpc', reply: { kind: 'delivery', conversationId: 'conversation', assignment: turnState().assignment, connectedPorts: ['tui'] } },
    { ...common, kind: 'daemon_reply', turn, requestId: 'rpc', reply: { kind: 'error', code: 'version_conflict', message: 'conflict' } },
  ])('validates reply $reply.kind', (value) => {
    expect(parseDaemonProcessMessage(value, common.launchId)).toEqual(value);
  });

  it.each([
    { ...request, protocolVersion: 2 },
    { ...request, launchId: 'old-launch' },
    { ...request, launchId: undefined },
    { ...request, requestId: '' },
    { ...request, requestId: 'r'.repeat(129) },
    { ...request, turn: { ...turn, generation: 0 } },
    { ...request, turn: { ...turn, generation: 1.5 } },
    { ...request, turn: { ...turn, operationId: '' } },
    { ...request, request: { kind: 'execute_tool', tool: 'git' } },
    { ...request, request: { kind: 'save_conversation', path: '/arbitrary', change } },
    { ...request, request: { kind: 'save_conversation', change: { ...change, expectedVersion: -1 } } },
    { ...request, request: { kind: 'save_conversation', change: { operationId: 'empty', expectedVersion: 0 } } },
    { ...request, request: { kind: 'save_conversation', change: { ...change, assignment: { kind: 'daemon' } } } },
  ])('rejects invalid identity and unauthorized state shapes %#', (value) => {
    expect(() => parseTurnProcessMessage(value, common.launchId)).toThrow();
  });

  it('checks event identity and lane before starting a turn', () => {
    const value = { ...common, kind: 'start_turn', input: { event: acceptedEvent, turn, state: turnState() } };
    for (const event of [
      { ...acceptedEvent, operationId: 'another-operation' },
      { ...acceptedEvent, conversationId: 'another-conversation' },
      { ...acceptedEvent, lane: 'other' },
      { ...acceptedEvent, event: { kind: 'human_command', command: { kind: 'abort_turn', operationId: 'operation' }, speaker: { namespace: 'test', id: 'person' } } },
    ]) expect(() => parseDaemonProcessMessage({ ...value, input: { ...value.input, event } }, common.launchId)).toThrow();
  });

  it.each([
    {}, { provider: 'codex' }, { model: 'custom-model' }, { provider: 'claude-sdk', model: 'other-model' },
  ])('preserves per-message and saved session agent overrides in start_turn: %j', (agentOverrides) => {
    const state = turnState();
    const value = { ...common, kind: 'start_turn', input: {
      event: { ...acceptedEvent, event: { ...acceptedEvent.event, agentOverrides } }, turn,
      state: { ...state, session: { ...state.session, agentOverrides } },
    } };
    expect(parseDaemonProcessMessage(JSON.parse(JSON.stringify(value)), common.launchId)).toEqual(value);
  });

  it('accepts a process loss before run slug assignment in start_turn', () => {
    const value = { ...common, kind: 'start_turn', input: { turn, state: turnState(), event: {
      ...acceptedEvent, lane: 'other', source: 'watcher', event: { kind: 'watch_observation', observation: {
        kind: 'run_process_lost', targetId: 'target', generation: 'generation', observedAt: '2026-11-03T00:00:00.000Z',
        task: { repositoryDirectory: '/repository', goalId: 'goal', taskName: 'task', executionId: 'execution' },
        pid: 12345, startTime: null,
      } },
    } } };
    expect(parseDaemonProcessMessage(JSON.parse(JSON.stringify(value)), common.launchId)).toEqual(value);
  });

  it('transfers a legacy interrupted message larger than one MiB in start_turn', () => {
    const interruptedMessage = 'legacy'.repeat(256 * 1024);
    const value = { ...common, kind: 'start_turn', input: {
      event: acceptedEvent, turn, state: { ...turnState(), interruptedMessage },
    } };
    expect(Buffer.byteLength(JSON.stringify(value))).toBeGreaterThan(1024 * 1024);
    expect(parseDaemonProcessMessage(value, common.launchId)).toEqual(value);
  });

  it.each([
    null, 'codex', { provider: 'unknown' }, { provider: null }, { model: '' }, { model: 123 },
    { provider: 'codex', extra: true },
  ])('rejects invalid per-message agent overrides in start_turn: %j', (agentOverrides) => {
    const value = { ...common, kind: 'start_turn', input: {
      event: { ...acceptedEvent, event: { ...acceptedEvent.event, agentOverrides } }, turn, state: turnState(),
    } };
    expect(() => parseDaemonProcessMessage(value, common.launchId)).toThrow();
  });

  it('accepts business messages larger than 12 MiB in both directions, including JSON escaping', () => {
    const notification = { ...request, request: { kind: 'notify_director', notificationId: 'n', message: 'a'.repeat(13 * 1024 * 1024) } };
    expect(parseTurnProcessMessage(notification, common.launchId)).toEqual(notification);
    const escaped = { ...request, request: { kind: 'notify_director', notificationId: 'n', message: '\u0000'.repeat(3 * 1024 * 1024) } };
    expect(Buffer.byteLength(JSON.stringify(escaped))).toBeGreaterThan(12 * 1024 * 1024);
    expect(parseTurnProcessMessage(escaped, common.launchId)).toEqual(escaped);
    const start = { ...common, kind: 'start_turn', input: { event: acceptedEvent, turn,
      state: { ...turnState(), interruptedMessage: 'i'.repeat(13 * 1024 * 1024) } } };
    expect(parseDaemonProcessMessage(start, common.launchId)).toEqual(start);
  });

  it.each([
    { kind: 'tool', tool: 'Bash', input: { command: 'private' } },
    { kind: 'thinking', thinking: 'private' },
    { kind: 'tool', tool: 'Bash\nprivate' },
    { kind: 'tool', tool: 'B'.repeat(129) },
    { kind: 'unknown' },
  ])('rejects activity containing extra data or invalid labels: %#', (message) => {
    expect(() => parseTurnProcessMessage({ ...common, kind: 'turn_progress', turn, message }, common.launchId)).toThrow();
  });

  it('accepts delivery information for more than 32 ports', () => {
    const delivery = { ...common, kind: 'daemon_reply', turn, requestId: 'rpc', reply: {
      kind: 'delivery', conversationId: 'target', assignment: turnState().assignment,
      connectedPorts: Array.from({ length: 33 }, (_, index) => `port-${index}`),
    } };
    expect(parseDaemonProcessMessage(delivery, common.launchId)).toEqual(delivery);
  });

  it('validates deeply nested tool input without recursion and still distinguishes a cycle', () => {
    const root: Record<string, unknown> = {};
    let leaf = root;
    for (let depth = 0; depth < 20_000; depth++) {
      const next: Record<string, unknown> = {}; leaf.next = next; leaf = next;
    }
    const message = { ...common, kind: 'turn_progress', turn, message: { kind: 'tool_event', eventId: 'deep',
      event: { type: 'tool_use', toolActivity: { callId: 'call', operationId: turn.operationId, generation: turn.generation }, data: { id: 'tool', tool: 'Read', input: root } } } };
    expect(() => parseTurnProcessMessage(message, common.launchId)).not.toThrow();
    leaf.next = root;
    let failure: unknown;
    try { parseTurnProcessMessage(message, common.launchId); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(RangeError);
  });

  it('accepts deep and wide JSON data and shared references but rejects non-JSON values and cycles', () => {
    const toolActivity = { callId: 'call', operationId: turn.operationId, generation: turn.generation };
    const toolUse = (input: Record<string, unknown>) => ({ ...common, kind: 'turn_progress', turn,
      message: { kind: 'tool_event', eventId: 'event', event: { type: 'tool_use', data: { id: 'tool', tool: 'Read', input }, toolActivity } } });
    let nested: Record<string, unknown> = { leaf: true };
    for (let depth = 0; depth < 64; depth++) nested = { nested };
    const shared = { value: 'shared' };
    const json = toolUse({ nested, wide: Array.from({ length: 70_000 }, (_, index) => index), first: shared, second: shared });
    expect(parseTurnProcessMessage(json, common.launchId)).toEqual(json);
    for (const extra of [new AbortController().signal, () => {}, (async function* () {})(), { complete() {} }]) {
      expect(() => parseTurnProcessMessage({ ...request, extra }, common.launchId)).toThrow();
      expect(() => parseTurnProcessMessage(toolUse({ extra }), common.launchId)).toThrow();
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = { child: cyclic };
    expect(() => parseTurnProcessMessage(cyclic, common.launchId)).toThrow();
    expect(() => parseTurnProcessMessage(toolUse({ cyclic }), common.launchId)).toThrow();
  });
});
