import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ConversationTransferReceiver, type ConversationReadMetadata } from '../features/manager/conversationTransferReceiver.js';
import { ConversationFrameDecoder, conversationTransferFrames, encodeConversationFrame, MAX_CONVERSATION_FRAME_BYTES } from '../features/daemon/conversationFrames.js';
import { SnapshotChanges, snapshotItemKey, orderSnapshotItems, type SnapshotDisplayItem } from '../features/manager/snapshotChanges.js';
import type { SnapshotValue, ConversationState } from '../features/manager/conversationPort.js';
import { conversationRecord } from './helpers/conversation-fixtures.js';
import { MAX_CONVERSATION_TEXT_BYTES } from '../shared/types/conversation-activity.js';
import { ToolActivityHistory } from '../shared/tool-activity/history.js';
import { conversationId } from '../infra/conversations/identity.js';
import type { ConversationAssignment } from '../infra/conversations/schema.js';

function fixture(assignment?: ConversationAssignment) {
  const record = conversationRecord('/repository');
  const selected = assignment ?? record.assignment;
  const id = conversationId(selected);
  const state: ConversationState = { conversationId: id, assignment: selected, revision: 4,
    proposals: assignment === undefined ? record.proposals : [], approvals: [], running: null, interrupted: false };
  const observer = { state: vi.fn(), item: vi.fn(), output: vi.fn(), read: vi.fn(), remove: vi.fn() };
  const receiver = new ConversationTransferReceiver(id, observer);
  const metadata = (revision: number, stateSequence: number, operationId: string | null = null): ConversationReadMetadata => ({
    conversationId: id, transferId: randomUUID(), revision, stateSequence, operationId, mode: 'initial',
  });
  const event = (output: unknown) => ({ protocolVersion: 1, type: 'event', conversationId: id, output });
  const frames = async (read: ConversationReadMetadata, items: unknown[], purpose: 'snapshot' | 'output' = 'snapshot') => {
    const values: unknown[] = [];
    for await (const { frame } of conversationTransferFrames(id, purpose === 'snapshot' ? read : { ...read, mode: undefined }, purpose, (async function* () { yield* items; })())) values.push(frame);
    return values;
  };
  return { receiver, observer, state, metadata, event, frames };
}

it('restores a director proposal and its handoff receipt through snapshots and live state transfers', async () => {
  const f = fixture({ kind: 'daemon' });
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: '/blog' });
  const pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, repositoryDirectory: '/blog', managerId,
    summary: { objective: '記事一覧', outOfScope: ['編集'], acceptanceCriteria: ['一覧できる'], constraints: [] } };
  const other = { ...pending, proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    summary: { ...pending.summary, objective: '検索' } };
  const state = { ...f.state, proposals: [pending, other] };
  const read = f.metadata(4, 1);
  for (const frame of await f.frames(read, [{ kind: 'state', state },
    { kind: 'assignment', assignment: { kind: 'daemon', repositoryDirectories: [] } }])) f.receiver.receive(frame);
  expect(f.observer.state).toHaveBeenLastCalledWith(state, read);

  const handoffId = `director-goal-${'a'.repeat(64)}`;
  const approved = { ...state, revision: 5, proposals: [other], approvals: [{ proposalId: pending.proposalId, revision: 4, repositoryDirectory: '/blog', managerId,
    state: 'handed_off', operationId: handoffId }] };
  const update = f.metadata(5, 2);
  for (const frame of await f.frames(update, [{ kind: 'pending', state: approved }], 'output')) f.receiver.receive(frame);
  expect(f.observer.state).toHaveBeenLastCalledWith(approved, expect.objectContaining({ revision: 5, stateSequence: 2 }));
  const result = { kind: 'result', operationId: randomUUID(), result: { kind: 'goal_handed_off', revision: 4,
    managerId, operationId: handoffId, message: 'The approved proposal was handed to the manager' } };
  for (const frame of await f.frames(f.metadata(5, 3, result.operationId), [result], 'output')) f.receiver.receive(frame);
  expect(f.observer.output).toHaveBeenLastCalledWith(result, expect.objectContaining({ revision: 5, stateSequence: 3 }));
});

it('transfers Director notice attribution with live and saved messages and accepts older notices without it', async () => {
  const f = fixture({ kind: 'daemon' });
  const context = { author: 'director', context: 'repository', prefixLength: '/path/repository (id): '.length };
  const event = { id: 'notice-id', message: '/path/repository (id): Completed.' };
  const live = { kind: 'notice', ...event, directorNotice: context };
  const saved = { kind: 'display_event', event, directorNotice: context, directorNotificationRecordedAt: '2026-11-03T00:00:00.000Z' };
  const legacy = { kind: 'display_event', event: { id: 'legacy-id', message: 'Previous report' } };
  const read = f.metadata(4, 1);
  for (const frame of await f.frames(read, [{ kind: 'state', state: f.state }, saved, legacy])) f.receiver.receive(frame);
  for (const frame of await f.frames(f.metadata(4, 2), [live], 'output')) f.receiver.receive(frame);
  expect(f.observer.item.mock.calls.map(([item]) => item)).toEqual([saved, legacy]);
  expect(f.observer.output).toHaveBeenCalledExactlyOnceWith(live, expect.objectContaining({ revision: 4, stateSequence: 2 }));
});

it('transfers identified tool starts, replacement tails and completions in order', async () => {
  const operationId = randomUUID();
  const source = new ToolActivityHistory(() => 1000);
  const toolActivity = { callId: 'call', operationId, generation: 1 };
  const [entry] = source.apply({ type: 'tool_use', data: { id: 'tool', tool: 'Bash', input: {} }, toolActivity });
  const f = fixture();
  const outputs = [{ kind: 'tool_started', entry }, { kind: 'tool_output', key: entry!.key, text: 'safe\n', tail: '[REDACTED]' },
    { kind: 'tool_completed', entry: { ...entry, status: 'success', result: 'done' } }];
  for (const output of outputs) for (const frame of await f.frames(f.metadata(4, 1, operationId), [output], 'output')) f.receiver.receive(frame);
  expect(f.observer.output.mock.calls.map(([output]) => output)).toEqual(outputs);
  const invalid = { ...entry, context: { ...toolActivity, operationId: randomUUID() } };
  const other = fixture();
  const frames = await other.frames(other.metadata(4, 1, operationId), [{ kind: 'tool_started', entry: invalid }], 'output');
  expect(() => { for (const frame of frames) other.receiver.receive(frame); }).toThrow();
});

it('transfers saved tool history and rejects mismatched generation and completed running entries', async () => {
  const operationId = randomUUID();
  const source = new ToolActivityHistory(() => 1000);
  source.apply({ type: 'tool_use', data: { id: 'tool', tool: 'Read', input: {} },
    toolActivity: { callId: 'call', operationId, generation: 1 } });
  const history = { operationId, generation: 1, finished: false, history: { entries: source.entries() } };
  const f = fixture();
  const read = f.metadata(4, 1, operationId);
  for (const frame of await f.frames(read, [{ kind: 'state', state: f.state }, { kind: 'tool_history', history }])) f.receiver.receive(frame);
  expect(f.observer.item).toHaveBeenCalledExactlyOnceWith({ kind: 'tool_history', history }, read.transferId, read);
  for (const invalid of [
    { ...history, finished: true },
    { ...history, generation: 2 },
  ]) {
    const f = fixture();
    const frames = await f.frames(f.metadata(4, 1, operationId), [{ kind: 'state', state: f.state }, { kind: 'tool_history', history: invalid }]);
    expect(() => { for (const frame of frames) f.receiver.receive(frame); }).toThrow();
    expect(f.observer.item).not.toHaveBeenCalled();
  }
});

it.each(['コードを読む', 'あ'.repeat(256)])('receives bounded Bash descriptions through output transfers: %s', async (description) => {
  const { receiver, observer, metadata, frames } = fixture();
  const operationId = randomUUID();
  const output = { kind: 'activity', operationId, generation: 1, activity: { kind: 'tool', tool: 'Bash', description } };
  for (const frame of await frames(metadata(5, 2, operationId), [output], 'output')) receiver.receive(frame);
  expect(observer.output).toHaveBeenCalledExactlyOnceWith(output, expect.objectContaining({ operationId }));
});

it('receives bounded intermediate text and rejects overflow and extra fields', async () => {
  const operationId = randomUUID();
  const output = { kind: 'turn_text', operationId, generation: 1, message: 'a'.repeat(MAX_CONVERSATION_TEXT_BYTES) };
  const f = fixture();
  for (const frame of await f.frames(f.metadata(5, 2, operationId), [output], 'output')) f.receiver.receive(frame);
  expect(f.observer.output).toHaveBeenCalledExactlyOnceWith(output, expect.objectContaining({ operationId }));
  for (const invalid of [
    { ...output, message: 'あ'.repeat(Math.ceil(MAX_CONVERSATION_TEXT_BYTES / 3)) },
    { ...output, command: 'private command' },
  ]) {
    const f = fixture();
    const values = await f.frames(f.metadata(5, 2, operationId), [invalid], 'output');
    expect(() => { for (const frame of values) f.receiver.receive(frame); }).toThrow();
    expect(f.observer.output).not.toHaveBeenCalled();
  }
});

it('restores a saved accepted message with its original opaque operation identity', async () => {
  const f = fixture();
  const message = { kind: 'user_message', operationId: 'saved-operation', message: 'Accepted input', acceptedSequence: 1, pending: false };
  const read = f.metadata(4, 1);
  for (const frame of await f.frames(read, [{ kind: 'state', state: f.state }, message])) f.receiver.receive(frame);
  expect(f.observer.item).toHaveBeenCalledExactlyOnceWith(message, read.transferId, read);
  expect(f.observer.read).toHaveBeenLastCalledWith('complete', read.transferId, 'initial', read);
});

it('interleaves accepted messages without reordering background tools or relying on generation order across restarts', () => {
  const tool = (operationId: string, generation: number, acceptedSequence: number): SnapshotDisplayItem => ({ kind: 'tool_history',
    history: { operationId, generation, finished: true, history: { entries: [] } }, acceptedSequence });
  const first: SnapshotDisplayItem = { kind: 'user_message', operationId: 'first', message: 'First input', acceptedSequence: 1, pending: false };
  const next: SnapshotDisplayItem = { kind: 'user_message', operationId: 'next', message: 'Next input', acceptedSequence: 3, pending: false };
  const firstTool = tool('first', 50, 1); const background = tool('background', 51, 2); const nextTool = tool('next', 1, 3);
  const items = [firstTool, background, nextTool, next, first];
  const ordered = orderSnapshotItems(new Map(items.map((item) => [snapshotItemKey(item), item])));
  expect(ordered).toEqual([first, firstTool, background, next, nextTool]);
});

it('places each turn result after its own message and tools, and a result without either before the next accepted message', () => {
  const result = (operationId: string, acceptedSequence: number): SnapshotDisplayItem => ({ kind: 'turn_result', operationId, acceptedSequence,
    result: { kind: 'reply', message: operationId } });
  const first: SnapshotDisplayItem = { kind: 'user_message', operationId: 'first', message: 'First input', acceptedSequence: 1, pending: false };
  const firstTool: SnapshotDisplayItem = { kind: 'tool_history', acceptedSequence: 1,
    history: { operationId: 'first', generation: 1, finished: true, history: { entries: [] } } };
  const next: SnapshotDisplayItem = { kind: 'user_message', operationId: 'next', message: 'Next input', acceptedSequence: 3, pending: false };
  const items = [result('next', 3), result('background', 2), next, result('first', 1), firstTool, first];
  const ordered = orderSnapshotItems(new Map(items.map((item) => [snapshotItemKey(item), item])));
  expect(ordered).toEqual([first, firstTool, result('first', 1), result('background', 2), next, result('next', 3)]);
});

it('preserves a known turn start time through a running snapshot', async () => {
  const f = fixture();
  const state = { ...f.state, running: { operationId: randomUUID(), kind: 'turn', generation: 1, startedAt: Date.now() - 65000 } };
  const read = f.metadata(state.revision, 2, state.running.operationId);
  for (const frame of await f.frames(read, [{ kind: 'state', state }])) f.receiver.receive(frame);
  expect(f.observer.state).toHaveBeenCalledExactlyOnceWith(state, read);
});

it.each([
  { kind: 'tool', tool: 'Bash', description: 'あ'.repeat(257) },
  { kind: 'tool', tool: 'Bash', description: 'line\nline' },
  { kind: 'tool', tool: 'Bash', description: '\u001b[31mred' },
  { kind: 'tool', tool: 'Bash', description: 'line\u2028line' },
  { kind: 'tool', tool: 'Bash', description: 42 },
  { kind: 'tool', tool: 'Bash', description: 'safe', input: { command: 'private' } },
  { kind: 'tool', tool: 'Read', description: 'private input' },
])('rejects invalid descriptions and tool inputs at the TUI receiver: %#', async (activity) => {
  const { receiver, observer, metadata, frames } = fixture();
  const operationId = randomUUID();
  const output = { kind: 'activity', operationId, generation: 1, activity };
  const values = await frames(metadata(5, 2, operationId), [output], 'output');
  expect(() => { for (const frame of values) receiver.receive(frame); }).toThrow();
  expect(observer.output).not.toHaveBeenCalled();
});

it('validates and delivers a user message with the matching operation identity', async () => {
  const { receiver, observer, metadata, frames } = fixture();
  const operationId = randomUUID();
  const message = { kind: 'user_message', operationId, message: 'Shared input' };
  const read = metadata(5, 2, operationId);
  for (const frame of await frames(read, [message], 'output')) receiver.receive(frame);
  expect(observer.output).toHaveBeenCalledExactlyOnceWith(message, expect.objectContaining({ operationId }));
});

it.each(['reply', 'notice'] as const)('preserves the %s result kind when receiving daemon output', async (kind) => {
  const { receiver, observer, metadata, frames } = fixture();
  const operationId = randomUUID();
  const output = { kind: 'result', operationId, result: { kind, message: 'Same text' } };
  const read = metadata(5, 2, operationId);
  for (const frame of await frames(read, [output], 'output')) receiver.receive(frame);
  expect(observer.output).toHaveBeenCalledExactlyOnceWith(output, expect.objectContaining({ operationId }));
});

it.each(['output', 'snapshot'] as const)('preserves a created goal proposal through a daemon %s transfer', async (purpose) => {
  const f = fixture();
  const operationId = randomUUID();
  const result = { kind: 'proposal_created', proposal: { revision: 7, repositoryDirectory: '/repository' },
    message: 'ゴール案を作成しました' };
  const read = f.metadata(7, 2, operationId);
  const item = purpose === 'output' ? { kind: 'result', operationId, result }
    : { kind: 'turn_result', operationId, acceptedSequence: 1, result };
  const items = purpose === 'output' ? [item] : [{ kind: 'state', state: { ...f.state, revision: 7, proposals: [] } }, item];

  for (const frame of await f.frames(read, items, purpose)) f.receiver.receive(frame);

  if (purpose === 'output') expect(f.observer.output).toHaveBeenCalledExactlyOnceWith(item, expect.objectContaining({ operationId }));
  else expect(f.observer.item).toHaveBeenCalledExactlyOnceWith(item, read.transferId, read);
});

it.each([
  { proposal: { revision: 0, repositoryDirectory: '/repository' } },
  { proposal: { revision: -1, repositoryDirectory: '/repository' } },
  { proposal: { revision: 7 } },
  { proposal: { revision: 7, repositoryDirectory: '' } },
  { proposal: { revision: 7, repositoryDirectory: 'relative/repository' } },
  { proposal: { revision: 7, repositoryDirectory: '/repository', extra: true } },
  { message: null },
  { extra: true },
])('rejects malformed created goal proposals without delivering a result: %#', async (invalid) => {
  const f = fixture();
  const operationId = randomUUID();
  const result = { kind: 'proposal_created', proposal: { revision: 7, repositoryDirectory: '/repository' },
    message: 'ゴール案を作成しました', ...invalid };
  const values = await f.frames(f.metadata(7, 2, operationId), [{ kind: 'result', operationId, result }], 'output');

  expect(() => { for (const frame of values) f.receiver.receive(frame); }).toThrow();
  expect(f.observer.output).not.toHaveBeenCalled();
});

it('rejects a user message belonging to a different operation', async () => {
  const { receiver, observer, metadata, frames } = fixture();
  const read = metadata(5, 2, randomUUID());
  const message = { kind: 'user_message', operationId: randomUUID(), message: 'Wrong operation' };
  const values = await frames(read, [message], 'output');
  expect(() => { for (const frame of values) receiver.receive(frame); }).toThrow();
  expect(observer.output).not.toHaveBeenCalled();
});

it.each([
  { responseAfter: 'start', frameCount: 1 },
  { responseAfter: 'an item', frameCount: 3 },
  { responseAfter: 'completion', frameCount: 4 },
])('completes the same snapshot without losing items when its response arrives after $responseAfter', async ({ frameCount }) => {
  const { receiver, observer, state, metadata, frames } = fixture();
  const read = metadata(4, 1);
  const item = { kind: 'display_event', event: { id: 'event-before-response', message: 'Received conversation information' } };
  const values = await frames(read, [{ kind: 'state', state }, item]);

  values.slice(0, frameCount).forEach((frame) => receiver.receive(frame));
  receiver.expectRead(read);
  values.slice(frameCount).forEach((frame) => receiver.receive(frame));

  expect(observer.read.mock.calls).toEqual([['reading', read.transferId, 'initial', read], ['complete', read.transferId, 'initial', read]]);
  expect(observer.state).toHaveBeenCalledExactlyOnceWith(state, read);
  expect(observer.item).toHaveBeenCalledExactlyOnceWith(item, read.transferId, read);
});

it.each([
  { revision: 5 },
  { stateSequence: 2 },
  { operationId: '550e8400-e29b-41d4-a716-446655440000' },
])('rejects mismatched metadata in a response arriving after snapshot start: %j', async (mismatch) => {
  const { receiver, observer, state, metadata, frames } = fixture();
  const read = metadata(4, 1);
  const values = await frames(read, [{ kind: 'state', state }]);
  receiver.receive(values[0]);

  expect(() => receiver.expectRead({ ...read, ...mismatch })).toThrow();
  expect(observer.state).not.toHaveBeenCalled();
  expect(observer.read.mock.calls.some(([status]) => status === 'complete')).toBe(false);
});

it('keeps an early failed read incomplete after its response and completes a replacement read', async () => {
  const { receiver, observer, state, metadata, frames, event } = fixture();
  const read = metadata(4, 1);
  const values = await frames(read, [{ kind: 'state', state }]);
  receiver.receive(values[0]);
  receiver.receive(event({ kind: 'transfer_error', transferId: read.transferId, code: 'read_failed' }));

  receiver.expectRead(read);
  values.slice(1).forEach((frame) => receiver.receive(frame));
  expect(observer.read.mock.calls).toEqual([['reading', read.transferId, 'initial', read], ['incomplete', read.transferId, 'initial', read]]);
  expect(observer.state).not.toHaveBeenCalled();

  const replacement = metadata(4, 2);
  receiver.expectRead(replacement);
  for (const frame of await frames(replacement, [{ kind: 'state', state }])) receiver.receive(frame);
  expect(observer.read).toHaveBeenLastCalledWith('complete', replacement.transferId, 'initial', replacement);
  expect(observer.state).toHaveBeenCalledExactlyOnceWith(state, replacement);
});

it('accepts an early snapshot with a restarted sequence after reauthentication on the same receiver', async () => {
  const { receiver, observer, state, metadata, frames } = fixture();
  const old = metadata(4, 10);
  receiver.expectRead(old);
  for (const frame of await frames(old, [{ kind: 'state', state }])) receiver.receive(frame);
  receiver.disconnect();
  receiver.authenticated();
  const read = metadata(4, 0);
  const values = await frames(read, [{ kind: 'state', state }]);

  receiver.receive(values[0]);
  receiver.expectRead(read);
  values.slice(1).forEach((frame) => receiver.receive(frame));

  expect(observer.read).toHaveBeenLastCalledWith('complete', read.transferId, 'initial', read);
  expect(observer.state).toHaveBeenLastCalledWith(state, read);
  expect(observer.state).toHaveBeenCalledTimes(2);
});

it.each([7, 9])('reassembles a pending proposal with %s large constraints across split and coalesced physical frames', async (count) => {
  const { receiver, observer, state, metadata, frames } = fixture();
  const read = metadata(4, 1);
  (state.proposals[0] ?? null)!.summary.constraints = Array.from({ length: count }, (_, index) => String(index) + 'x'.repeat(128 * 1024 - 1));
  receiver.expectRead(read);
  const decoder = new ConversationFrameDecoder();
  const values = await frames(read, [{ kind: 'state', state }]);
  const wire = Buffer.concat(values.map((frame) => {
    const encoded = encodeConversationFrame(frame);
    expect(encoded.length).toBeLessThanOrEqual(MAX_CONVERSATION_FRAME_BYTES);
    return encoded;
  }));
  for (let offset = 0; offset < wire.length; offset += 73_777) {
    for (const frame of decoder.decode(wire.subarray(offset, offset + 73_777))) receiver.receive(frame);
  }
  expect(observer.state).toHaveBeenCalledExactlyOnceWith(state, read);
  expect(observer.read).toHaveBeenLastCalledWith('complete', read.transferId, 'initial', read);
});

it('keeps revision five when an old read ends and when late revision four output arrives', async () => {
  const { receiver, observer, state, metadata, frames } = fixture();
  const old = metadata(4, 1);
  receiver.expectRead(old);
  const oldFrames = await frames(old, [{ kind: 'state', state }]);
  oldFrames.slice(0, -1).forEach((frame) => receiver.receive(frame));
  const next = { ...state, revision: 5, proposals: [{ ...state.proposals[0]!, revision: 5, summary: { ...state.proposals[0]!!.summary, objective: 'new proposal' } }] };
  for (const frame of await frames(metadata(5, 3), [{ kind: 'pending', state: next }], 'output')) receiver.receive(frame);
  receiver.receive(oldFrames.at(-1));
  for (const frame of await frames(metadata(4, 2), [{ kind: 'pending', state }], 'output')) receiver.receive(frame);
  expect(observer.state.mock.calls.map(([value]) => value.revision)).toEqual([4, 5]);
  expect(observer.state).toHaveBeenLastCalledWith(next, expect.objectContaining({ stateSequence: 3 }));
});

it('does not let an older idle state clear a newer running operation in the same revision', async () => {
  const { receiver, observer, state, metadata, frames } = fixture();
  const operationId = randomUUID();
  const running = { ...state, running: { operationId, kind: 'approve_summary' } };
  for (const frame of await frames(metadata(4, 3, operationId), [{ kind: 'running', state: running }], 'output')) receiver.receive(frame);
  for (const frame of await frames(metadata(4, 2), [{ kind: 'pending', state }], 'output')) receiver.receive(frame);
  expect(observer.state).toHaveBeenCalledExactlyOnceWith(running, expect.objectContaining({ stateSequence: 3 }));
});

it('discards partial bytes on disconnect and accepts a new authenticated read without rolling durable revision back', async () => {
  const { receiver, observer, state, metadata, frames, event } = fixture();
  const read = metadata(4, 10);
  receiver.expectRead(read);
  const { conversationId: _id, ...start } = read;
  receiver.receive(event({ kind: 'transfer_start', purpose: 'snapshot', ...start }));
  receiver.receive(event({ kind: 'transfer_data', transferId: read.transferId, itemIndex: 0, fragmentIndex: 0, finalFragment: false, data: 'ew==' }));
  receiver.disconnect();
  expect(observer.state).not.toHaveBeenCalled();
  expect(observer.read).toHaveBeenLastCalledWith('incomplete', read.transferId, 'initial', read);
  receiver.authenticated();
  const next = metadata(4, 0); receiver.expectRead(next);
  for (const frame of await frames(next, [{ kind: 'state', state }])) receiver.receive(frame);
  expect(observer.state).toHaveBeenCalledOnce();
  for (const frame of await frames(metadata(3, 1), [{ kind: 'pending', state: { ...state, revision: 3, proposals: [] } }], 'output')) receiver.receive(frame);
  expect(observer.state).toHaveBeenCalledOnce();
});

it.each(['index', 'fragment', 'base64', 'utf8', 'json', 'schema', 'identity', 'count'] as const)('rejects %s corruption without applying a partial state', async (corruption) => {
  const { receiver, observer, state, metadata, event } = fixture();
  const read = metadata(4, 1); receiver.expectRead(read);
  const { conversationId: _id, ...start } = read;
  receiver.receive(event({ kind: 'transfer_start', purpose: 'snapshot', ...start }));
  let bytes = Buffer.from(JSON.stringify({ kind: 'state', state }));
  if (corruption === 'utf8') bytes = Buffer.from([0xff]);
  if (corruption === 'json') bytes = Buffer.from('{');
  if (corruption === 'schema') bytes = Buffer.from(JSON.stringify({ kind: 'state', state: { ...state, pending: 'invalid' } }));
  if (corruption === 'identity') bytes = Buffer.from(JSON.stringify({ kind: 'state', state: { ...state, assignment: { kind: 'repository', repositoryDirectory: '/other' } } }));
  if (corruption === 'count') {
    expect(() => receiver.receive(event({ kind: 'transfer_end', transferId: read.transferId, itemCount: 1 }))).toThrow();
  } else {
    expect(() => receiver.receive(event({ kind: 'transfer_data', transferId: read.transferId,
      itemIndex: corruption === 'index' ? 1 : 0, fragmentIndex: corruption === 'fragment' ? 1 : 0,
      finalFragment: true, data: corruption === 'base64' ? 'e!===' : bytes.toString('base64') }))).toThrow();
  }
  expect(observer.state).not.toHaveBeenCalled();
  receiver.disconnect();
  expect(observer.read).toHaveBeenLastCalledWith('incomplete', read.transferId, 'initial', read);
});

it('matches snapshot response metadata and discards cancelled transfer data', async () => {
  const { receiver, observer, state, metadata, frames, event } = fixture();
  const read = metadata(4, 1); receiver.expectRead(read);
  const { conversationId: _id, ...start } = read;
  expect(() => receiver.receive(event({ kind: 'transfer_start', purpose: 'snapshot', ...start, revision: 5 }))).toThrow();
  const oldFrames = await frames(read, [{ kind: 'state', state }]);
  const replacement = metadata(4, 2); receiver.expectRead(replacement);
  oldFrames.forEach((frame) => receiver.receive(frame));
  expect(observer.state).not.toHaveBeenCalled();
  for (const frame of await frames(replacement, [{ kind: 'state', state }])) receiver.receive(frame);
  expect(observer.state).toHaveBeenCalledOnce();
  expect(observer.read).toHaveBeenLastCalledWith('complete', replacement.transferId, 'initial', replacement);
});

it('requires a goal objective in a snapshot inquiry before publishing it to the view', async () => {
  const { receiver, observer, state, metadata, frames } = fixture();
  const read = metadata(4, 1); receiver.expectRead(read);
  const values = await frames(read, [{ kind: 'state', state },
    { kind: 'assignment', assignment: { ...state.assignment, repositoryDirectories: ['/repository'] } },
    { kind: 'inquiry', inquiry: { target: { goalId: randomUUID(), repositoryDirectory: '/repository' },
      question: { id: randomUUID(), recipient: 'human', status: 'pending', body: 'Choose a format' } } }]);
  expect(() => values.forEach((value) => receiver.receive(value))).toThrow();
  expect(observer.item.mock.calls.some(([item]) => item.kind === 'inquiry')).toBe(false);
  expect(observer.read).toHaveBeenLastCalledWith('incomplete', read.transferId, 'initial', read);
});

function goalInquiry(repositoryDirectory = '/repository') {
  return { kind: 'inquiry' as const, inquiry: { target: { goalId: randomUUID(), repositoryDirectory }, objective: 'Export goal',
    question: { id: randomUUID(), body: 'Choose a format', kind: 'question' as const, questionType: 'routine' as const,
      recipient: 'human' as const, status: 'pending' as const } } };
}

async function displayRead(f: ReturnType<typeof fixture>, mode: 'initial' | 'delta', assignment?: SnapshotValue) {
  const items: unknown[] = [{ kind: 'state', state: f.state }, ...(assignment === undefined ? [] : [assignment])];
  if (mode === 'delta') {
    for (const frame of await f.frames(f.metadata(4, 1), items)) f.receiver.receive(frame);
    items.length = 0;
    f.observer.item.mockClear();
  }
  const read = { ...f.metadata(4, 2), mode };
  f.receiver.expectRead(read);
  return { read, items };
}

it.each(['initial', 'delta'] as const)('accepts director goal inquiries in a %s snapshot with no assigned repositories', async (mode) => {
  const f = fixture({ kind: 'daemon' });
  const { read, items } = await displayRead(f, mode, { kind: 'assignment', assignment: { kind: 'daemon', repositoryDirectories: [] } });
  const inquiry = goalInquiry();
  for (const frame of await f.frames(read, [...items, inquiry])) f.receiver.receive(frame);
  expect(f.observer.item).toHaveBeenCalledWith(inquiry, read.transferId, read);
  expect(f.observer.read).toHaveBeenLastCalledWith('complete', read.transferId, mode, read);
});

it.each(['initial', 'delta'] as const)('rejects ordinary goal details in a director %s snapshot', async (mode) => {
  const f = fixture({ kind: 'daemon' });
  const { read, items } = await displayRead(f, mode, { kind: 'assignment', assignment: { kind: 'daemon', repositoryDirectories: [] } });
  const goal = { kind: 'goal', goal: { id: randomUUID(), objective: 'Export goal', repositoryDirectory: '/repository',
    status: 'created', executionStatus: 'active', awaitingHumanMerge: false } };
  const values = await f.frames(read, [...items, goal]);
  expect(() => values.forEach(frame => f.receiver.receive(frame))).toThrow();
  expect(f.observer.item.mock.calls.some(([item]) => item.kind === 'goal')).toBe(false);
  expect(f.observer.read).toHaveBeenLastCalledWith('incomplete', read.transferId, mode, read);
});

for (const kind of ['repository', 'workspace'] as const) {
  for (const mode of ['initial', 'delta'] as const) {
    it.each(['/repository', '/other'])(`validates ${kind} inquiry membership in a ${mode} snapshot: %s`, async (repositoryDirectory) => {
      const assignment: ConversationAssignment = kind === 'repository' ? { kind, repositoryDirectory: '/repository' }
        : { kind, workspaceId: randomUUID() };
      const f = fixture(assignment);
      const display = assignment.kind === 'workspace' ? { ...assignment, name: 'Workspace', repositoryDirectories: ['/repository'] }
        : { ...assignment, repositoryDirectories: ['/repository'] };
      const { read, items } = await displayRead(f, mode, { kind: 'assignment', assignment: display });
      const inquiry = goalInquiry(repositoryDirectory);
      const values = await f.frames(read, [...items, inquiry]);
      if (repositoryDirectory === '/repository') {
        values.forEach(frame => f.receiver.receive(frame));
        expect(f.observer.item).toHaveBeenCalledWith(inquiry, read.transferId, read);
        expect(f.observer.read).toHaveBeenLastCalledWith('complete', read.transferId, mode, read);
      } else {
        expect(() => values.forEach(frame => f.receiver.receive(frame))).toThrow();
        expect(f.observer.item.mock.calls.some(([item]) => item.kind === 'inquiry')).toBe(false);
        expect(f.observer.read).toHaveBeenLastCalledWith('incomplete', read.transferId, mode, read);
      }
    });
  }
}

it.each(['initial', 'delta'] as const)('rejects director goal inquiries without a display assignment in a %s snapshot', async (mode) => {
  const f = fixture({ kind: 'daemon' });
  const { read, items } = await displayRead(f, mode);
  const values = await f.frames(read, [...items, goalInquiry()]);
  expect(() => values.forEach(frame => f.receiver.receive(frame))).toThrow();
  expect(f.observer.item).not.toHaveBeenCalled();
  expect(f.observer.read).toHaveBeenLastCalledWith('incomplete', read.transferId, mode, read);
});

it.each(['matching', 'other', 'director'] as const)('validates standalone inquiry ownership for %s conversation', async (owner) => {
  const assignment = { kind: 'repository' as const, repositoryDirectory: '/repository' };
  const f = fixture(owner === 'director' ? { kind: 'daemon' } : assignment);
  const read = f.metadata(4, 1);
  const inquiry = { kind: 'inquiry', inquiry: { question: goalInquiry().inquiry.question,
    target: { goalId: null, owner: { ...assignment, repositoryDirectory: owner === 'other' ? '/other' : '/repository' } } } };
  const directorInventory: SnapshotValue[] = owner === 'director' ? [
    { kind: 'assignment', assignment: { kind: 'daemon', repositoryDirectories: [] } },
    { kind: 'director_manager', manager: { ...assignment, repositoryDirectories: [assignment.repositoryDirectory] } },
  ] : [];
  const values = await f.frames(read, [{ kind: 'state', state: f.state }, ...directorInventory, inquiry]);
  if (owner === 'matching') {
    values.forEach(frame => f.receiver.receive(frame));
    expect(f.observer.item).toHaveBeenCalledWith(inquiry, read.transferId, read);
    expect(f.observer.read).toHaveBeenLastCalledWith('complete', read.transferId, 'initial', read);
  } else {
    expect(() => values.forEach(frame => f.receiver.receive(frame))).toThrow('Inquiry owner mismatch');
    expect(f.observer.item.mock.calls.some(([item]) => item.kind === 'inquiry')).toBe(false);
    expect(f.observer.read).toHaveBeenLastCalledWith('incomplete', read.transferId, 'initial', read);
  }
});

it.each(['recipient', 'status', 'objective', 'goalId', 'repositoryDirectory'] as const)('retains director inquiry validation for %s', async (field) => {
  const f = fixture({ kind: 'daemon' });
  const { read, items } = await displayRead(f, 'initial', { kind: 'assignment', assignment: { kind: 'daemon', repositoryDirectories: [] } });
  const inquiry = goalInquiry().inquiry;
  const invalid = field === 'recipient' ? { ...inquiry, question: { ...inquiry.question, recipient: 'director' } }
    : field === 'status' ? { ...inquiry, question: { ...inquiry.question, status: 'withdrawn' } }
      : field === 'objective' ? { ...inquiry, objective: undefined }
        : { ...inquiry, target: { ...inquiry.target, [field]: field === 'goalId' ? 'invalid' : 'relative/path' } };
  const values = await f.frames(read, [...items, { kind: 'inquiry', inquiry: invalid }]);
  expect(() => values.forEach(frame => f.receiver.receive(frame))).toThrow();
  expect(f.observer.item.mock.calls.some(([item]) => item.kind === 'inquiry')).toBe(false);
  expect(f.observer.read).toHaveBeenLastCalledWith('incomplete', read.transferId, 'initial', read);
});

function changeRead(changes: SnapshotChanges, values: SnapshotValue[]) {
  return changes.read({ transferId: randomUUID(), conversationId: 'conversation', revision: 0, stateSequence: 0, operationId: null },
    (async function* () { yield* values; })());
}
async function consumeChanges(read: ReturnType<typeof changeRead>) {
  const values = [];
  for await (const value of read.items) values.push(value);
  return values;
}
it('sends only changed values and removed keys after explicit completion and permits an empty delta', async () => {
  const changes = new SnapshotChanges();
  const first: SnapshotValue = { kind: 'display_event', event: { id: 'first', message: 'Original' } };
  const second: SnapshotValue = { kind: 'display_event', event: { id: 'second', message: 'Retained' } };
  const initial = changeRead(changes, [first, second]);
  expect(initial.mode).toBe('initial');
  expect(await consumeChanges(initial)).toEqual([first, second]);
  initial.complete();
  const unchanged = changeRead(changes, [first, second]);
  expect(unchanged.mode).toBe('delta');
  expect(await consumeChanges(unchanged)).toEqual([]);
  unchanged.complete();
  const changed = { ...first, event: { ...first.event, message: 'Updated' } };
  const delta = changeRead(changes, [changed]);
  expect(await consumeChanges(delta)).toEqual([changed, { kind: 'remove', key: snapshotItemKey(second) }]);
  delta.complete();
  expect(await consumeChanges(changeRead(changes, [changed]))).toEqual([]);
});
it('sends tool history on an unrequested read that replaces the first read before it completes', async () => {
  const changes = new SnapshotChanges();
  const operationId = randomUUID();
  const source = new ToolActivityHistory(() => 1000);
  source.apply({ type: 'tool_use', data: { id: 'tool', tool: 'Read', input: {} }, toolActivity: { callId: 'call', operationId, generation: 1 } });
  const tools: SnapshotValue = { kind: 'tool_history', history: { operationId, generation: 1, finished: false, history: { entries: source.entries() } } };
  const opened = changes.read({ transferId: randomUUID(), conversationId: 'conversation', revision: 0, stateSequence: 0, operationId: null },
    (async function* () { yield tools; })());

  const replacement = changeRead(changes, [tools]);
  opened.complete();

  expect(replacement.mode).toBe('initial');
  expect(await consumeChanges(replacement)).toEqual([tools]);
  replacement.complete();
  expect(await consumeChanges(changeRead(changes, [tools]))).toEqual([]);
});
it.each(['unconsumed', 'cancelled'] as const)('does not commit an %s read or a late completion', async (failure) => {
  const changes = new SnapshotChanges();
  const event: SnapshotValue = { kind: 'display_event', event: { id: 'change', message: 'Visible' } };
  const read = changeRead(changes, [event]);
  if (failure !== 'unconsumed') await consumeChanges(read);
  if (failure === 'cancelled') read.cancel();
  read.complete();
  const retry = changeRead(changes, [event]);
  expect(retry.mode).toBe('initial');
  expect(await consumeChanges(retry)).toEqual([event]);
});
it('rejects duplicate source keys instead of committing an ambiguous snapshot', async () => {
  const changes = new SnapshotChanges();
  const event: SnapshotValue = { kind: 'display_event', event: { id: 'same', message: 'Visible' } };
  const read = changeRead(changes, [event, event]);
  await expect(consumeChanges(read)).rejects.toThrow('Repeated snapshot item');
  read.complete();
  expect(changeRead(changes, []).mode).toBe('initial');
});
it('uses canonical inquiry identity and preserves assignment repository order and inquiry creation order', () => {
  const question = { id: randomUUID(), body: 'Choose', recipient: 'human' as const, status: 'pending' as const };
  const inquiry: SnapshotValue = { kind: 'inquiry', inquiry: { target: { goalId: 'goal', repositoryDirectory: '/second' }, question, objective: 'Goal' } };
  expect(snapshotItemKey(inquiry)).toBe(snapshotItemKey({ kind: 'inquiry', inquiry: { ...inquiry.inquiry,
    target: { repositoryDirectory: '/second', goalId: 'goal' } } }));
  const values: Exclude<SnapshotValue, { kind: 'state' }>[] = [
    { kind: 'goal', goal: { awaitingHumanMerge: false, id: 'a', objective: 'Second', repositoryDirectory: '/second', status: 'created', executionStatus: 'active' } },
    inquiry,
    { kind: 'assignment', assignment: { kind: 'repository', repositoryDirectory: '/first', repositoryDirectories: ['/first', '/second'] } },
    { kind: 'goal', goal: { awaitingHumanMerge: false, id: 'z', objective: 'First', repositoryDirectory: '/first', status: 'created', executionStatus: 'active' } },
    { kind: 'inquiry', inquiry: { ...inquiry.inquiry, question: { ...question, id: randomUUID(), createdAt: '2026-01-01T00:00:00Z' } } },
  ];
  expect(orderSnapshotItems(new Map(values.map((value) => [snapshotItemKey(value), value])))).toEqual([
    values[2], values[3], values[0], values[4], values[1],
  ]);
});
it('accepts empty deltas and validates changed repositories against the completed assignment', async () => {
  const { receiver, observer, metadata, state, frames } = fixture();
  const initial = metadata(4, 1);
  for (const frame of await frames(initial, [{ kind: 'state', state },
    { kind: 'assignment', assignment: { ...state.assignment, repositoryDirectories: ['/repository'] } }])) receiver.receive(frame);
  const delta = { ...metadata(4, 1), mode: 'delta' as const };
  receiver.expectRead(delta);
  for (const frame of await frames(delta, [])) receiver.receive(frame);
  expect(observer.read).toHaveBeenLastCalledWith('complete', delta.transferId, 'delta', delta);
  const invalid = { ...metadata(4, 1), mode: 'delta' as const };
  receiver.expectRead(invalid);
  const goal = { kind: 'goal', goal: { awaitingHumanMerge: false, id: randomUUID(), objective: 'Outside', repositoryDirectory: '/other', status: 'created', executionStatus: 'active' } };
  const values = await frames(invalid, [goal]);
  expect(() => values.forEach((frame) => receiver.receive(frame))).toThrow();
});
it('requires a completed initial read before delta and rejects a mode mismatch', async () => {
  const { receiver, metadata, state, frames } = fixture();
  const delta = { ...metadata(4, 1), mode: 'delta' as const };
  expect(() => receiver.expectRead(delta)).not.toThrow();
  const values = await frames(delta, []);
  expect(() => receiver.receive(values[0])).toThrow('Delta before initial snapshot');
  const initial = metadata(4, 1); receiver.expectRead(initial);
  const initialFrames = await frames(initial, [{ kind: 'state', state }]);
  receiver.receive(initialFrames[0]);
  expect(() => receiver.expectRead({ ...initial, mode: 'delta' })).toThrow('Read metadata mismatch');
});

it('accepts a repeated deletion on a later delta so a retried read remains idempotent', async () => {
  const { receiver, observer, metadata, state, frames } = fixture();
  const event = { kind: 'display_event', event: { id: 'removed', message: 'Visible' } } as const;
  for (const frame of await frames(metadata(4, 1), [{ kind: 'state', state }, event])) receiver.receive(frame);
  for (let attempt = 0; attempt < 2; attempt++) {
    const delta = { ...metadata(4, 1), mode: 'delta' as const };
    receiver.expectRead(delta);
    for (const frame of await frames(delta, [{ kind: 'remove', key: snapshotItemKey(event) }])) receiver.receive(frame);
    expect(observer.read).toHaveBeenLastCalledWith('complete', delta.transferId, 'delta', delta);
  }
  expect(observer.remove.mock.calls.map(([key]) => key)).toEqual([snapshotItemKey(event), snapshotItemKey(event)]);
});

it.each(['value', 'remove'] as const)('rejects a duplicate delta key from a second %s before publishing it', async (duplicate) => {
  const { receiver, observer, metadata, state, frames } = fixture();
  for (const frame of await frames(metadata(4, 1), [{ kind: 'state', state }])) receiver.receive(frame);
  const delta = { ...metadata(4, 1), mode: 'delta' as const };
  const event = { kind: 'display_event', event: { id: 'same', message: 'Visible' } } as const;
  const repeated = duplicate === 'value' ? event : { kind: 'remove', key: snapshotItemKey(event) };
  receiver.expectRead(delta);
  const values = await frames(delta, [event, repeated]);

  expect(() => values.forEach((frame) => receiver.receive(frame))).toThrow();
  expect(observer.item).toHaveBeenCalledExactlyOnceWith(event, delta.transferId, delta);
  expect(observer.remove).not.toHaveBeenCalled();
  expect(observer.read).toHaveBeenLastCalledWith('incomplete', delta.transferId, 'delta', delta);
});

it.each(['message', 'task_completed', 'watch_observation', 'turn'])('preserves active %s turn generation through a snapshot for interruption', async (kind) => {
  const { receiver, observer, state, metadata, frames } = fixture();
  const operationId = randomUUID();
  const read = metadata(4, 2, operationId);
  const running = { ...state, running: { kind, operationId, generation: 9 } };
  receiver.expectRead(read);
  for (const frame of await frames(read, [{ kind: 'state', state: running }])) receiver.receive(frame);
  expect(observer.state).toHaveBeenCalledExactlyOnceWith(running, read);
});


it.each(['director', 'manager'] as const)('transfers exclusive Director inventory to the %s snapshot boundary', async (viewer) => {
  const identity = { kind: 'repository' as const, repositoryDirectory: '/repository' };
  const manager = { ...identity, repositoryDirectories: ['/repository'] };
  const f = fixture(viewer === 'director' ? { kind: 'daemon' } : identity);
  const assignment: SnapshotValue = { kind: 'assignment', assignment: viewer === 'director'
    ? { kind: 'daemon', repositoryDirectories: [] } : manager };
  const managerItem: SnapshotValue = { kind: 'director_manager', manager };
  const preparedPr = { number: 313, url: 'https://github.com/team/repository/pull/313', head: 'a'.repeat(40) };
  const goalItem: SnapshotValue = { kind: 'director_goal', managerId: conversationId(manager), preparedPr, goal: {
    id: randomUUID(), objective: 'Export', status: 'awaiting_merge', executionStatus: 'active', repositoryDirectory: '/repository', awaitingHumanMerge: true,
  } };
  const initial = f.metadata(4, 1);
  const initialFrames = await f.frames(initial, [{ kind: 'state', state: f.state }, assignment, managerItem, goalItem]);
  if (viewer === 'manager') {
    expect(() => initialFrames.forEach((frame) => f.receiver.receive(frame))).toThrow('Manager inventory outside director assignment');
    expect(f.observer.item.mock.calls.map(([item]) => item)).toEqual([assignment]);
    return;
  }
  initialFrames.forEach((frame) => f.receiver.receive(frame));
  expect(f.observer.item.mock.calls.map(([item]) => item)).toEqual([assignment, managerItem, goalItem]);
  const read = { ...f.metadata(4, 2), mode: 'delta' as const };
  f.receiver.expectRead(read);
  const { preparedPr: _preparedPr, ...baseGoal } = goalItem;
  const changed = { ...baseGoal, goal: { ...goalItem.goal, executionStatus: 'paused' as const } };
  for (const frame of await f.frames(read, [changed])) f.receiver.receive(frame);
  expect(f.observer.item).toHaveBeenLastCalledWith(changed, read.transferId, read);
  expect(snapshotItemKey(changed)).toBe(snapshotItemKey(goalItem));
  const removal = { ...f.metadata(4, 3), mode: 'delta' as const };
  f.receiver.expectRead(removal);
  for (const frame of await f.frames(removal, [managerItem, goalItem].map((item) => ({ kind: 'remove', key: snapshotItemKey(item) })))) {
    f.receiver.receive(frame);
  }
  expect(f.observer.remove.mock.calls.map(([key]) => key)).toEqual([snapshotItemKey(managerItem), snapshotItemKey(goalItem)]);
});
