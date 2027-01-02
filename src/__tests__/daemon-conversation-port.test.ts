import { tellDirectorManager } from '../features/director/tellManager.js';
import type { DaemonStateReply } from '../core/daemon/processProtocol.js';
import { expect, it, vi } from 'vitest';
import { ManagerImageAttachments } from '../features/manager/imageAttachments.js';
import { createDaemonConversationInput } from '../features/manager/daemonConversationPort.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import type { DaemonIngress } from '../core/daemon/ports.js';
import type { ConversationSnapshot } from '../core/daemon/messages.js';
import type { Admission } from '../core/daemon/events.js';
import type { SnapshotRead } from '../features/manager/conversationPort.js';
import { ToolActivityHistory } from '../shared/tool-activity/history.js';
import { conversationId } from '../infra/conversations/identity.js';

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function fixture(kind: 'repository' | 'daemon' = 'repository', language: 'ja' | 'en' = 'en') {
  const delivery = { deliver: vi.fn().mockResolvedValue({ kind: 'delivered' }) };
  const selected = await createTuiConversationPort('/config', delivery).resolve(kind === 'daemon' ? { kind: 'daemon' }
    : { kind: 'repository', repositoryDirectory: '/repo' });
  const snapshot = (): ConversationSnapshot => ({ transferId: 'read', conversationId: selected.conversationId,
    revision: 3, stateSequence: 5, operationId: '11111111-1111-4111-8111-111111111111', generation: 7, mode: 'initial', complete: vi.fn(), cancel: vi.fn(),
    turnState: { version: 1, assignment: selected.assignment, session: { provider: 'mock', model: null, sessionId: null }, revision: 3, proposals: [], approvals: [] },
    items: (async function* () { yield { kind: 'state' as const, state: { conversationId: selected.conversationId, assignment: selected.assignment,
      revision: 3, proposals: [], approvals: [], running: { operationId: '11111111-1111-4111-8111-111111111111', kind: 'message', generation: 7 }, interrupted: false } }; })() });
  const loadSnapshot = vi.fn(async () => snapshot());
  const ingress: DaemonIngress = { accept: vi.fn().mockResolvedValue({ kind: 'accepted', eventId: 'event', operationId: 'queued', acceptedSequence: 2 }),
    snapshot: vi.fn(async (_id, request) => { const read = await loadSnapshot(); request?.capture?.(read); return read; }), control: vi.fn().mockResolvedValue({ kind: 'interrupted' }) };
  const historyRetention = { retain: vi.fn((_id: string) => vi.fn<() => void>()) };
  const port = createDaemonConversationInput({ language, configDirectory: '/config', historyRetention, images: new ManagerImageAttachments({ hasImageReference: async () => false }), onImageCleanupError: (error: unknown) => { throw error; }, ingress, resolveAssignment: async (assignment) => assignment });
  const opened = await port.open({ ...selected, agentOverrides: { provider: 'codex', model: 'selected-model' } }, delivery);
  const submit = (text: string, requestId: string) => port.submit({ attachmentId: opened.attachmentId, requestId, speaker: selected.speaker,
    command: { kind: 'message', text } });
  return { port, ingress, loadSnapshot, selected, opened, submit, delivery, historyRetention };
}
it('retains Manager history before the first snapshot and releases each attachment once without images', async () => {
  const f = await fixture();
  const snapshot = await f.loadSnapshot();
  const firstRelease = f.historyRetention.retain.mock.results[0]!.value;
  expect(f.historyRetention.retain).toHaveBeenCalledExactlyOnceWith(f.selected.conversationId);
  f.loadSnapshot.mockImplementationOnce(async () => {
    expect(f.historyRetention.retain).toHaveBeenCalledTimes(2);
    return snapshot;
  });
  const second = await f.port.open(f.selected, f.delivery);
  const secondRelease = f.historyRetention.retain.mock.results[1]!.value;
  f.port.detach(f.opened.attachmentId);
  f.port.detach(f.opened.attachmentId);
  expect(firstRelease).toHaveBeenCalledOnce();
  expect(secondRelease).not.toHaveBeenCalled();
  await f.port.close();
  f.port.detach(second.attachmentId);
  expect(firstRelease).toHaveBeenCalledOnce();
  expect(secondRelease).toHaveBeenCalledOnce();
});

it('does not reacquire detached history when a snapshot notification arrives', async () => {
  const f = await fixture();
  f.port.detach(f.opened.attachmentId);
  const read = await f.loadSnapshot();
  vi.mocked(f.ingress.snapshot).mockClear();
  await f.port.deliver(f.selected.conversationId, { kind: 'snapshot', read }, read);
  expect(read.cancel).toHaveBeenCalledOnce();
  expect(f.ingress.snapshot).not.toHaveBeenCalled();
  expect(f.historyRetention.retain).toHaveBeenCalledOnce();
  expect(f.historyRetention.retain.mock.results[0]!.value).toHaveBeenCalledOnce();
  await f.port.close();
});

it('releases a failed open without disturbing an existing attachment', async () => {
  const f = await fixture();
  const failure = new Error('snapshot failed');
  f.loadSnapshot.mockRejectedValueOnce(failure);
  await expect(f.port.open(f.selected, f.delivery)).rejects.toBe(failure);
  expect(f.historyRetention.retain.mock.results[1]!.value).toHaveBeenCalledOnce();
  expect(f.historyRetention.retain.mock.results[0]!.value).not.toHaveBeenCalled();
  expect(f.port.attachmentCount).toBe(1);
  await f.port.close();
});

it('releases a pending open on close and does not attach it after its snapshot completes', async () => {
  const f = await fixture();
  const snapshot = await f.loadSnapshot();
  const pending = gate<ConversationSnapshot>();
  const entered = gate<void>();
  f.loadSnapshot.mockImplementationOnce(async () => { entered.resolve(undefined); return pending.promise; });
  const opening = f.port.open(f.selected, f.delivery);
  const rejected = expect(opening).rejects.toMatchObject({ code: 'shutting_down' });
  await entered.promise;
  const release = f.historyRetention.retain.mock.results[1]!.value;
  await f.port.close();
  expect(release).toHaveBeenCalledOnce();
  pending.resolve(snapshot);
  await rejected;
  expect(release).toHaveBeenCalledOnce();
  expect(f.port.attachmentCount).toBe(0);
});

it('does not retain Manager history for Slack attachments or Director TUI attachments', async () => {
  const f = await fixture();
  const slack = await f.port.open({ ...f.selected, binding: { ...f.selected.binding, port: 'slack' } }, f.delivery);
  expect(f.historyRetention.retain).toHaveBeenCalledOnce();
  f.port.detach(slack.attachmentId);
  const director = await fixture('daemon');
  expect(director.historyRetention.retain).not.toHaveBeenCalled();
  await f.port.close();
  await director.port.close();
});

it('declines an image message if admission stops during image preparation', async () => {
  const f = await fixture();
  const preparing = gate<void>();
  const release = gate<void>();
  const images = vi.spyOn(ManagerImageAttachments.prototype, 'accept').mockImplementationOnce(async (_cwd, _id, _owner, _text, _ids, accept) => {
    preparing.resolve();
    await release.promise;
    return accept(['[Image #1]']);
  });
  const submission = f.port.submit({ attachmentId: f.opened.attachmentId, requestId: 'image', speaker: f.selected.speaker,
    command: { kind: 'message', text: '[Image #1]', imageAttachmentIds: ['11111111-1111-4111-8111-111111111111'] } });
  try {
    await preparing.promise;
    f.port.stopAccepting();
    release.resolve();
    await expect(submission).resolves.toMatchObject({ kind: 'error', code: 'shutting_down' });
    expect(f.ingress.accept).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    images.mockRestore();
    await f.port.close();
  }
});

it('preserves the notification time in the director TUI snapshot without altering diagnostics', async () => {
  const f = await fixture('daemon');
  const snapshot = await f.ingress.snapshot(f.selected.conversationId);
  const notice = { kind: 'display_event', directorNotificationRecordedAt: '2026-10-01T00:00:00Z', event: { id: 'notice', message: 'Saved' } } as const;
  const diagnostic = { kind: 'display_event', event: { id: 'diagnostic', message: 'Cannot read assignment' } } as const;
  f.loadSnapshot.mockImplementation(async () => ({ ...snapshot, items: (async function* () {
    yield { ...notice, recordedAt: '2026-10-01T00:00:00Z' };
    yield diagnostic;
  })() }));
  try {
    const read = await f.port.snapshot(f.opened.attachmentId);
    const items = [];
    for await (const item of read.items) items.push(item);
    expect(items).toEqual([notice, diagnostic]);
  } finally { f.port.close(); }
});

it('admits a director TUI question answer as an inquiry answer', async () => {
  const f = await fixture('daemon');
  const command = { kind: 'answer_question' as const, questionId: '11111111-1111-4111-8111-111111111111',
    target: { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/repo' }, answer: { text: 'CSV' } };
  expect(await f.port.submit({ attachmentId: f.opened.attachmentId, requestId: 'answer', speaker: f.selected.speaker, command }))
    .toMatchObject({ kind: 'accepted' });
  expect(f.ingress.accept).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source: 'tui',
    event: { kind: 'inquiry_answer', command } }));
  expect(f.ingress.accept).toHaveBeenCalledOnce();
  f.port.close();
});

it.each([
  { kind: 'message', text: 'Export the report', requestProposal: true, goalProposalRequest: { mode: 'single', comment: 'Export the report' } },
  { kind: 'message', text: 'Create the agreed proposals', requestProposal: true, requestProposalBatch: true, goalProposalRequest: { mode: 'batch' } },
] as const)('admits the human Manager $goalProposalRequest.mode request and rejects the same request from an agent', async (command) => {
  const f = await fixture();
  const agent = { namespace: 'agent', id: 'director' } as const;
  try {
    const agentAttachment = await f.port.open({ ...f.selected, speaker: agent }, f.delivery);
    await expect(f.port.submit({ attachmentId: agentAttachment.attachmentId, requestId: 'agent', speaker: agent, command }))
      .rejects.toMatchObject({ code: 'invalid_input' });
    expect(f.ingress.accept).not.toHaveBeenCalled();

    expect(await f.port.submit({ attachmentId: f.opened.attachmentId, requestId: 'human', speaker: f.selected.speaker, command }))
      .toMatchObject({ kind: 'accepted' });
    expect(f.ingress.accept).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      conversationId: f.selected.conversationId,
      event: expect.objectContaining({ kind: 'human_command', speaker: f.selected.speaker, command: expect.objectContaining(command) }),
    }));
  } finally { await f.port.close(); }
});

it('admits structured Director goal deletion only from the Director TUI', async () => {
  const command = { kind: 'delete_director_goal' as const, target: {
    managerId: conversationId({ kind: 'repository', repositoryDirectory: '/repo' }),
    repositoryDirectory: '/repo', goalId: '550e8400-e29b-41d4-a716-446655440000',
  } };
  const director = await fixture('daemon');
  const manager = await fixture('repository');
  const slack = await director.port.open({ ...director.selected, binding: { ...director.selected.binding, port: 'slack' } }, director.delivery);
  try {
    await expect(director.port.submit({ attachmentId: slack.attachmentId, requestId: 'slack-delete',
      speaker: director.selected.speaker, command })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(manager.port.submit({ attachmentId: manager.opened.attachmentId, requestId: 'manager-delete',
      speaker: manager.selected.speaker, command })).rejects.toMatchObject({ code: 'invalid_input' });
    expect(director.ingress.accept).not.toHaveBeenCalled();
    expect(manager.ingress.accept).not.toHaveBeenCalled();

    await expect(director.port.submit({ attachmentId: director.opened.attachmentId, requestId: 'director-delete',
      speaker: director.selected.speaker, command })).resolves.toMatchObject({ kind: 'accepted' });
    expect(director.ingress.accept).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source: 'tui', conversationId: director.selected.conversationId, event: expect.objectContaining({ kind: 'human_command', command }),
    }));
  } finally {
    await director.port.close();
    await manager.port.close();
  }
});

it('admits repository-specific goal deletion only from a human Manager TUI', async () => {
  const command = { kind: 'delete_goal' as const, goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/repo' };
  const manager = await fixture();
  const director = await fixture('daemon');
  const slack = await manager.port.open({ ...manager.selected, binding: { ...manager.selected.binding, port: 'slack' } }, manager.delivery);
  const agent = { namespace: 'agent', id: 'manager' };
  const automated = await manager.port.open({ ...manager.selected, speaker: agent }, manager.delivery);
  try {
    for (const [port, attachmentId, speaker] of [
      [manager.port, slack.attachmentId, manager.selected.speaker],
      [manager.port, automated.attachmentId, agent],
      [director.port, director.opened.attachmentId, director.selected.speaker],
    ] as const) {
      await expect(port.submit({ attachmentId, speaker, command, requestId: 'blocked-delete' })).rejects.toMatchObject({ code: 'invalid_input' });
    }
    expect(manager.ingress.accept).not.toHaveBeenCalled();
    expect(director.ingress.accept).not.toHaveBeenCalled();
    await expect(manager.port.submit({ attachmentId: manager.opened.attachmentId, requestId: 'human-delete',
      speaker: manager.selected.speaker, command })).resolves.toMatchObject({ kind: 'accepted' });
    expect(manager.ingress.accept).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source: 'tui',
      conversationId: manager.selected.conversationId, event: expect.objectContaining({ kind: 'human_command', command }) }));
  } finally { await manager.port.close(); await director.port.close(); }
});

it.each(['approve_summary', 'dismiss_summary'] as const)('admits director %s only for the currently saved proposal', async (kind) => {
  const f = await fixture('daemon');
  const snapshot = await f.ingress.snapshot(f.selected.conversationId);
  const pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 3, repositoryDirectory: '/blog',
    managerId: 'manager-' + 'b'.repeat(64),
    summary: { objective: '記事一覧', outOfScope: [], acceptanceCriteria: ['一覧できる'], constraints: [] } };
  f.loadSnapshot.mockResolvedValue({ ...snapshot, turnState: { ...snapshot.turnState, proposals: [pending] } });
  try {
    expect(await f.port.submit({ attachmentId: f.opened.attachmentId, requestId: 'old', speaker: f.selected.speaker,
      command: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind, revision: 2, conversationId: f.selected.conversationId } })).toMatchObject({ kind: 'error', code: 'stale_summary' });
    expect(f.ingress.accept).not.toHaveBeenCalled();
    const command = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind, revision: 3, conversationId: f.selected.conversationId };
    expect(await f.port.submit({ attachmentId: f.opened.attachmentId, requestId: 'current', speaker: f.selected.speaker, command }))
      .toMatchObject({ kind: 'accepted' });
    expect(f.ingress.accept).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source: 'tui',
      conversationId: f.selected.conversationId, event: expect.objectContaining({ kind: 'human_command', command }) }));
  } finally { f.port.close(); }
});
it('admits messages while an earlier save is paused and permits snapshot and interruption independently', async () => {
  const f = await fixture();
  const first = gate<Admission>();
  vi.mocked(f.ingress.accept).mockReturnValueOnce(first.promise);
  const waiting = f.submit('first', 'first');
  expect(await f.submit('second', 'second')).toMatchObject({ kind: 'accepted', operationId: 'queued', acceptedSequence: 2 });
  const read = await f.port.snapshot(f.opened.attachmentId);
  const items = [];
  for await (const item of read.items) items.push(item);
  expect(items[0]).toMatchObject({ kind: 'state', state: { running: { generation: 7 } } });
  expect(await f.port.submit({ attachmentId: f.opened.attachmentId, requestId: 'stop', speaker: f.selected.speaker,
    command: { kind: 'abort_turn', operationId: '11111111-1111-4111-8111-111111111111', generation: 7 } })).toMatchObject({ kind: 'accepted' });
  expect(f.ingress.control).toHaveBeenCalledExactlyOnceWith({ kind: 'interrupt', conversationId: f.selected.conversationId, operationId: '11111111-1111-4111-8111-111111111111', generation: 7 });
  expect(f.ingress.accept).toHaveBeenCalledTimes(2);
  first.resolve({ kind: 'accepted', eventId: 'first', operationId: 'first', acceptedSequence: 1 });
  expect(await waiting).toMatchObject({ kind: 'accepted', acceptedSequence: 1 });
  expect(f.ingress.accept).toHaveBeenNthCalledWith(1, expect.objectContaining({ requestId: 'first', source: 'tui', event: {
    kind: 'human_command', command: { kind: 'message', text: 'first' }, speaker: f.selected.speaker,
    agentOverrides: { provider: 'codex', model: 'selected-model' } } }));
});

it.each(['tui', 'slack'] as const)('exposes tool history through live output and snapshots only to TUI attachments (port: %s)', async (port) => {
  const f = await fixture(); f.opened.read.cancel();
  const snapshot = await f.ingress.snapshot(f.selected.conversationId);
  const source = new ToolActivityHistory();
  source.apply({ type: 'tool_use', data: { id: 'tool', tool: 'Bash', input: { command: 'private-tool-input' } },
    toolActivity: { callId: 'call', operationId: snapshot.operationId!, generation: snapshot.generation! } });
  const history = { operationId: snapshot.operationId!, generation: snapshot.generation!, finished: false, history: { entries: source.entries() } };
  f.loadSnapshot.mockImplementation(async () => ({ ...snapshot, items: (async function* () {
    yield { kind: 'tool_history' as const, history };
  })() }));
  const delivery = { deliver: vi.fn(async () => ({ kind: 'delivered' as const })) };
  const opened = await f.port.open({ ...f.selected, binding: { ...f.selected.binding, port } }, delivery);
  const items = [];
  for await (const item of opened.read.items) items.push(item);
  opened.read.complete();
  expect(items.filter((item) => item.kind === 'tool_history')).toEqual(port === 'tui' ? [{ kind: 'tool_history', history }] : []);
  const entry = history.history.entries[0]!;
  const outputs = [
    { kind: 'tool_started' as const, entry },
    { kind: 'tool_output' as const, key: entry.key, text: 'private-tool-output\n', tail: 'private-tool-tail' },
    { kind: 'tool_completed' as const, entry: { ...entry, status: 'success' as const, result: 'private-result-marker' } },
  ];
  const version = { revision: 3, stateSequence: 6, operationId: history.operationId };
  for (const output of outputs) await f.port.deliver(f.selected.conversationId, output, version);
  if (port === 'tui') expect(delivery.deliver.mock.calls).toEqual(outputs.map((output) => [f.selected.conversationId, output, version]));
  else expect(delivery.deliver).not.toHaveBeenCalled();
  f.port.close();
});

it('delivers activity only to TUI attachments of the same conversation', async () => {
  const f = await fixture();
  const slack = { deliver: vi.fn(async () => ({ kind: 'delivered' as const })) };
  const other = { deliver: vi.fn(async () => ({ kind: 'delivered' as const })) };
  const slackOpen = await f.port.open({ ...f.selected, binding: { ...f.selected.binding, port: 'slack' } }, slack);
  const otherSelected = await createTuiConversationPort('/config', other).resolve({ kind: 'repository', repositoryDirectory: '/other' });
  const snapshot = await f.ingress.snapshot(f.selected.conversationId);
  f.loadSnapshot.mockResolvedValueOnce({ ...snapshot, conversationId: otherSelected.conversationId,
    turnState: { ...snapshot.turnState, assignment: otherSelected.assignment },
    items: (async function* () { yield { kind: 'state' as const, state: {
      conversationId: otherSelected.conversationId, assignment: otherSelected.assignment,
      revision: 3, proposals: [], approvals: [], running: null, interrupted: false,
    } }; })() });
  const otherOpen = await f.port.open(otherSelected, other);
  const output = { kind: 'activity' as const, operationId: '11111111-1111-4111-8111-111111111111', generation: 7,
    activity: { kind: 'tool' as const, tool: 'Bash' } };
  const version = { revision: 3, stateSequence: 6, operationId: output.operationId };
  await f.port.deliver(f.selected.conversationId, output, version);
  expect(f.delivery.deliver).toHaveBeenCalledExactlyOnceWith(f.selected.conversationId, output, version);
  expect(slack.deliver).not.toHaveBeenCalled();
  expect(other.deliver).not.toHaveBeenCalled();
  slackOpen.read.cancel(); otherOpen.read.cancel(); f.opened.read.cancel();
});

it('replays only the latest activity once after a new TUI finishes its initial read', async () => {
  const f = await fixture();
  f.port.detach(f.opened.attachmentId);
  const output = { kind: 'activity' as const, operationId: '11111111-1111-4111-8111-111111111111', generation: 7,
    activity: { kind: 'tool' as const, tool: 'CurrentTool' } };
  const version = { revision: 3, stateSequence: 7, operationId: output.operationId };
  await f.port.deliver(f.selected.conversationId, { ...output, activity: { kind: 'thinking' } }, { ...version, stateSequence: 6 });
  await f.port.deliver(f.selected.conversationId, output, version);
  await f.port.deliver(f.selected.conversationId, { ...output, activity: { kind: 'thinking' } }, { ...version, stateSequence: 6 });
  const tui = { deliver: vi.fn().mockResolvedValue({ kind: 'delivered' }) };
  const slack = { deliver: vi.fn().mockResolvedValue({ kind: 'delivered' }) };
  const queued: SnapshotRead[] = [];
  const enqueueSnapshot = (read: SnapshotRead): void => { queued.push(read); };
  for (const [port, delivery] of [['tui', tui], ['slack', slack]] as const) {
    const opened = await f.port.open({ ...f.selected, binding: { ...f.selected.binding, port } }, delivery, enqueueSnapshot);
    const read = queued.at(-1)!;
    expect(delivery.deliver).not.toHaveBeenCalled();
    for await (const _item of read.items) { /* 初期状態の配送完了を再現する。 */ }
    read.complete();
    read.complete();
    await f.port.snapshot(opened.attachmentId, { enqueueSnapshot });
    const refresh = queued.at(-1)!;
    for await (const _item of refresh.items) { /* 定期更新では再送しない。 */ }
    refresh.complete();
  }
  expect(tui.deliver).toHaveBeenCalledExactlyOnceWith(f.selected.conversationId, output, version);
  expect(slack.deliver).not.toHaveBeenCalled();
  expect(f.delivery.deliver).not.toHaveBeenCalled();
  f.port.close();
});

it.each(['pending', 'result', 'running', 'generation', 'cancelled', 'detached'] as const)(
  'does not replay obsolete activity after %s', async (change) => {
    const f = await fixture();
    const output = { kind: 'activity' as const, operationId: '11111111-1111-4111-8111-111111111111', generation: 7,
      activity: { kind: 'tool' as const, tool: 'OldTool' } };
    const version = { revision: 3, stateSequence: 6, operationId: output.operationId };
    await f.port.deliver(f.selected.conversationId, output, version);
    if (change === 'pending' || change === 'running') {
      await f.port.deliver(f.selected.conversationId, { kind: change, state: {
        conversationId: f.selected.conversationId, assignment: f.selected.assignment, revision: 3, proposals: [], approvals: [],
        running: change === 'pending' ? null : { operationId: output.operationId, kind: 'turn', generation: 8 }, interrupted: false,
      } }, version);
    } else if (change === 'result') {
      await f.port.deliver(f.selected.conversationId, { kind: 'result', operationId: output.operationId,
        result: { kind: 'reply', message: 'done' } }, version);
    } else if (change === 'generation') {
      const snapshot = await f.ingress.snapshot(f.selected.conversationId);
      f.loadSnapshot.mockResolvedValueOnce({ ...snapshot, generation: 8 });
    }
    const delivery = { deliver: vi.fn().mockResolvedValue({ kind: 'delivered' }) };
    const queued: SnapshotRead[] = [];
    const opened = await f.port.open(f.selected, delivery, (read) => { queued.push(read); });
    const [read] = queued;
    for await (const _item of read!.items) { /* 初期状態の配送完了を再現する。 */ }
    if (change === 'cancelled') read!.cancel();
    if (change === 'detached') f.port.detach(opened.attachmentId);
    read!.complete();
    expect(delivery.deliver).not.toHaveBeenCalled();
    f.port.close();
  },
);

it('does not replay an activity that was already delivered while the initial snapshot was being read', async () => {
  const f = await fixture();
  const delivery = { deliver: vi.fn().mockResolvedValue({ kind: 'delivered' }) };
  const queued: SnapshotRead[] = [];
  await f.port.open(f.selected, delivery, (read) => { queued.push(read); });
  const output = { kind: 'activity' as const, operationId: '11111111-1111-4111-8111-111111111111', generation: 7,
    activity: { kind: 'tool' as const, tool: 'CurrentTool' } };
  const version = { revision: 3, stateSequence: 6, operationId: output.operationId };
  await f.port.deliver(f.selected.conversationId, output, version);
  const [read] = queued;
  for await (const _item of read!.items) { /* 初期状態の配送完了を再現する。 */ }
  read!.complete();
  expect(delivery.deliver).toHaveBeenCalledExactlyOnceWith(f.selected.conversationId, output, version);
  f.port.close();
});

it('replays cached activity after a cancelled initial read succeeds on retry, without repeating it on refresh', async () => {
  const f = await fixture();
  f.port.detach(f.opened.attachmentId);
  f.opened.read.cancel();
  const output = { kind: 'activity' as const, operationId: '11111111-1111-4111-8111-111111111111', generation: 7,
    activity: { kind: 'tool' as const, tool: 'RetriedTool' } };
  const version = { revision: 3, stateSequence: 6, operationId: output.operationId };
  await f.port.deliver(f.selected.conversationId, output, version);
  const delivery = { deliver: vi.fn().mockResolvedValue({ kind: 'delivered' }) };
  const queued: SnapshotRead[] = [];
  const enqueueSnapshot = (read: SnapshotRead): void => { queued.push(read); };
  const opened = await f.port.open(f.selected, delivery, enqueueSnapshot);
  const initial = queued.at(-1)!;
  for await (const _item of initial.items) { /* 最後のフレームの配送失敗を再現する。 */ }
  initial.cancel();
  initial.complete();
  expect(delivery.deliver).not.toHaveBeenCalled();
  await f.port.snapshot(opened.attachmentId, { enqueueSnapshot });
  const retry = queued.at(-1)!;
  for await (const _item of retry.items) { /* 再取得した状態の配送完了を再現する。 */ }
  retry.complete();
  retry.complete();
  expect(delivery.deliver).toHaveBeenCalledExactlyOnceWith(f.selected.conversationId, output, version);
  await f.port.snapshot(opened.attachmentId, { enqueueSnapshot });
  const refresh = queued.at(-1)!;
  for await (const _item of refresh.items) { /* 定期更新では再送しない。 */ }
  refresh.complete();
  expect(delivery.deliver).toHaveBeenCalledOnce();
  f.port.close();
});
it.each(['capacity', 'storage', 'stopping'] as const)('never reports a rejected %s save as accepted', async (reason) => {
  const f = await fixture();
  vi.mocked(f.ingress.accept).mockResolvedValue({ kind: 'rejected', reason });
  expect(await f.submit('not saved', 'request')).toMatchObject({ kind: 'error' });
});
it('rejects forged speakers, stale generations and attachments after detach', async () => {
  const f = await fixture();
  await expect(f.port.submit({ attachmentId: f.opened.attachmentId, requestId: 'forged', speaker: { namespace: 'agent', id: 'director' },
    command: { kind: 'message', text: 'forged' } })).rejects.toMatchObject({ code: 'invalid_input' });
  await expect(f.port.submit({ attachmentId: f.opened.attachmentId, requestId: 'stale', speaker: f.selected.speaker,
    command: { kind: 'abort_turn', operationId: '11111111-1111-4111-8111-111111111111', generation: 6 } })).rejects.toMatchObject({ code: 'invalid_input' });
  expect(f.ingress.control).not.toHaveBeenCalled();
  expect(f.port.connectedPorts(f.selected.conversationId)).toEqual(['tui']);
  f.port.detach(f.opened.attachmentId);
  expect(f.port.connectedPorts(f.selected.conversationId)).toEqual([]);
  await expect(f.submit('after detach', 'detached')).rejects.toMatchObject({ code: 'unavailable_attachment' });
});
it('admits approval with its revision and routes inquiry answers to the human queue', async () => {
  const f = await fixture();
  const snapshot = await f.ingress.snapshot(f.selected.conversationId);
  snapshot.turnState.proposals = [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',  revision: 3, repositoryDirectory: '/repo',
    summary: { objective: 'Current proposal', outOfScope: [], acceptanceCriteria: ['Ready'], constraints: [] } }];
  f.loadSnapshot.mockResolvedValueOnce(snapshot);
  await f.port.submit({ attachmentId: f.opened.attachmentId, requestId: 'approval', speaker: f.selected.speaker,
    command: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'approve_summary', revision: 3, requirePending: true, conversationId: f.selected.conversationId } });
  expect(f.ingress.accept).toHaveBeenCalledWith(expect.objectContaining({ event: expect.objectContaining({ kind: 'human_command',
    command: { kind: 'approve_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 3, requirePending: true, conversationId: f.selected.conversationId } }) }));
  await f.port.submit({ attachmentId: f.opened.attachmentId, requestId: 'answer', speaker: f.selected.speaker,
    command: { kind: 'answer_question', questionId: '11111111-1111-4111-8111-111111111111',
      target: { goalId: null, owner: { kind: 'repository', repositoryDirectory: '/repo' } }, answer: { text: 'answer' } } });
  expect(f.ingress.accept).toHaveBeenLastCalledWith(expect.objectContaining({ event: expect.objectContaining({ kind: 'inquiry_answer' }) }));
});

it.each(['approve_summary', 'dismiss_summary'] as const)(
  'rejects a %s command whose conversationId differs from the attached conversation before durable admission',
  async (kind) => {
    const f = await fixture();
    const snapshot = await f.ingress.snapshot(f.selected.conversationId);
    snapshot.turnState.proposals = [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',  revision: 3, repositoryDirectory: '/repo',
      summary: { objective: 'Current proposal', outOfScope: [], acceptanceCriteria: ['Ready'], constraints: [] } }];
    vi.mocked(f.ingress.snapshot).mockResolvedValue(snapshot);
    const foreign = conversationId({ kind: 'repository', repositoryDirectory: '/other' });

    expect(await f.port.submit({ attachmentId: f.opened.attachmentId, requestId: kind, speaker: f.selected.speaker,
      command: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind, revision: 3, conversationId: foreign } })).toMatchObject({ kind: 'error', code: 'invalid_assignment' });
    expect(f.ingress.accept).not.toHaveBeenCalled();
  },
);

it('rejects a withdrawn or replaced proposal before durable admission', async () => {
  const f = await fixture();
  for (const command of [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'approve_summary' as const, revision: 3, requirePending: true, conversationId: f.selected.conversationId },
    { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'dismiss_summary' as const, revision: 2, conversationId: f.selected.conversationId }]) {
    expect(await f.port.submit({ attachmentId: f.opened.attachmentId, requestId: command.kind,
      speaker: f.selected.speaker, command })).toMatchObject({ kind: 'error', code: 'stale_summary' });
  }
  expect(f.ingress.accept).not.toHaveBeenCalled();
});

it('rejects a re-approval of a registered revision only when the proposal must still be pending', async () => {
  const f = await fixture();
  const snapshot = await f.ingress.snapshot(f.selected.conversationId);
  snapshot.turnState.approvals = [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 3, goalId: '11111111-1111-4111-8111-111111111111', repositoryDirectory: '/repo', state: 'registered' }];
  vi.mocked(f.ingress.snapshot).mockResolvedValue(snapshot);
  const approve = (requirePending: boolean) => f.port.submit({ attachmentId: f.opened.attachmentId, requestId: `approve-${requirePending}`,
    speaker: f.selected.speaker, command: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'approve_summary', revision: 3, requirePending, conversationId: f.selected.conversationId } });

  expect(await approve(true)).toMatchObject({ kind: 'error', code: 'stale_summary' });
  expect(f.ingress.accept).not.toHaveBeenCalled();
  expect(await approve(false)).toMatchObject({ kind: 'accepted' });
});

it.each(['ja', 'en'] as const)('distinguishes handed-off and registered proposals before admission in %s', async (language) => {
  const f = await fixture('daemon', language);
  try {
    const snapshot = await f.ingress.snapshot(f.selected.conversationId);
    const proposalId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const managerId = conversationId({ kind: 'repository', repositoryDirectory: '/repo' });
    const other = { proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', revision: 3, managerId, repositoryDirectory: '/repo',
      summary: { objective: 'Other proposal', outOfScope: [], acceptanceCriteria: ['Ready'], constraints: [] } };
    snapshot.turnState.proposals = [other];
    f.loadSnapshot.mockResolvedValue(snapshot);
    for (const state of ['handed_off', 'registered'] as const) {
      snapshot.turnState.approvals = [state === 'handed_off'
        ? { state, proposalId, revision: 3, managerId, repositoryDirectory: '/repo', operationId: 'handoff' }
        : { state, proposalId, revision: 3, managerId, repositoryDirectory: '/repo', goalId: '11111111-1111-4111-8111-111111111111' }];
      for (const kind of ['approve_summary', 'dismiss_summary'] as const) {
        const reply = await f.port.submit({ attachmentId: f.opened.attachmentId, requestId: `${state}-${kind}`,
          speaker: f.selected.speaker, command: { kind, proposalId, revision: 3, conversationId: f.selected.conversationId,
            ...(kind === 'approve_summary' ? { requirePending: true } : {}) } });
        expect(reply).toMatchObject({ kind: 'error', code: 'stale_summary' });
        if (reply.kind !== 'error') throw new Error('Expected rejection');
        const handedOff = language === 'ja' ? '受け渡し済み' : 'handed off';
        const registered = language === 'ja' ? '登録済み' : 'registered';
        expect(reply.message).toContain(state === 'handed_off' ? handedOff : registered);
        expect(reply.message).not.toContain(state === 'handed_off' ? registered : handedOff);
        expect(snapshot.turnState.proposals).toEqual([other]);
      }
    }
    expect(f.ingress.accept).not.toHaveBeenCalled();
  } finally { f.port.close(); }
});

it('admits director messages through the bus and waits for durable admission without self IPC', async () => {
  const saved = gate<DaemonStateReply>();
  const request = vi.fn(() => saved.promise);
  const turn = { conversationId: 'director', operationId: 'turn', generation: 8 };
  const signal = new AbortController().signal;
  const pending = tellDirectorManager({ bus: { request }, turn }, 'manager', 'inspect goal', 'human', signal);
  expect(request).toHaveBeenCalledExactlyOnceWith(turn, expect.objectContaining({ kind: 'accept_director_message',
    conversationId: 'manager', text: 'inspect goal', origin: 'human', eventId: expect.any(String), requestId: expect.any(String) }), signal);
  saved.resolve({ kind: 'event_accepted', admission: { kind: 'accepted', eventId: 'event', operationId: 'admitted', acceptedSequence: 4 } });
  expect(await pending).toMatchObject({ kind: 'accepted', operationId: 'admitted', acceptedSequence: 4, managerId: 'manager' });
});

it('forwards selected director image IDs to durable admission', async () => {
  const request = vi.fn(async (): Promise<DaemonStateReply> => ({ kind: 'event_accepted',
    admission: { kind: 'accepted', eventId: 'event', operationId: 'operation', acceptedSequence: 1 } }));
  const turn = { conversationId: 'director', operationId: 'turn', generation: 1 };
  const signal = new AbortController().signal;
  const imageAttachmentIds = ['11111111-1111-4111-8111-111111111111'];
  expect(await tellDirectorManager({ bus: { request }, turn }, 'manager', 'Inspect', 'director', signal, '/repo', imageAttachmentIds))
    .toMatchObject({ kind: 'accepted', managerId: 'manager' });
  expect(request).toHaveBeenCalledExactlyOnceWith(turn, expect.objectContaining({ kind: 'accept_director_message',
    conversationId: 'manager', text: 'Inspect', origin: 'director', repositoryDirectory: '/repo', imageAttachmentIds }), signal);
});

it('reports image admission errors while preserving text-only daemon refusals', async () => {
  const refusal: DaemonStateReply = { kind: 'error', code: 'forbidden', message: 'Image unavailable' };
  const request = vi.fn(async (): Promise<DaemonStateReply> => refusal);
  const context = { bus: { request }, turn: { conversationId: 'director', operationId: 'turn', generation: 1 } };
  const signal = new AbortController().signal;

  await expect(tellDirectorManager(context, 'manager', 'Inspect', 'director', signal, undefined,
    ['11111111-1111-4111-8111-111111111111'])).rejects.toThrow();
  expect(await tellDirectorManager(context, 'manager', 'Text only', 'director', signal)).toEqual(refusal);
});

it('keeps closed and director inquiries off the human live wire while allowing pending human questions', async () => {
  const f = await fixture();
  const question = { id: '11111111-1111-4111-8111-111111111111', body: 'Question', status: 'pending' as const, recipient: 'human' as const };
  const target = { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/repo' };
  const version = { revision: 3, stateSequence: 6, operationId: null };
  await f.port.deliver(f.selected.conversationId, { kind: 'inquiry', target, question: { ...question, recipient: 'director' } }, version);
  await f.port.deliver(f.selected.conversationId, { kind: 'inquiry', target, question: { ...question, status: 'withdrawn' } }, version);
  expect(f.delivery.deliver).not.toHaveBeenCalled();
  await f.port.deliver(f.selected.conversationId, { kind: 'inquiry', target, question }, version);
  expect(f.delivery.deliver).toHaveBeenCalledExactlyOnceWith(f.selected.conversationId, { kind: 'inquiry', target, question }, version);
  f.port.close();
});
it('does not resend a rejected director message or submit after cancellation', async () => {
  const request = vi.fn(async (): Promise<DaemonStateReply> => ({ kind: 'event_accepted', admission: { kind: 'rejected', reason: 'storage' } }));
  const turn = { conversationId: 'director', operationId: 'turn', generation: 8 };
  const controller = new AbortController();
  expect(await tellDirectorManager({ bus: { request }, turn }, 'manager', 'once', 'director', controller.signal)).toEqual({ kind: 'rejected', reason: 'storage' });
  controller.abort();
  await expect(tellDirectorManager({ bus: { request }, turn }, 'manager', 'cancelled', 'director', controller.signal)).rejects.toThrow();
  expect(request).toHaveBeenCalledOnce();
});

it('awaits each progress delivery and delivers the final result to both slow and fast attachments', async () => {
  const f = await fixture();
  const stalled = gate<void>();
  const slow = { deliver: vi.fn(async () => { await stalled.promise; return { kind: 'delivered' as const }; }) };
  const opened = await f.port.open(f.selected, slow); opened.read.cancel();
  const version = { revision: 3, stateSequence: 6, operationId: '11111111-1111-4111-8111-111111111111' };
  const progress = Array.from({ length: 40 }, () => f.port.deliver(f.selected.conversationId,
    { kind: 'progress', operationId: version.operationId, message: 'progress' }, version));
  // 速い接続は次の発言の配送までに完了する。
  await Promise.resolve(); await Promise.resolve();
  const final = f.port.deliver(f.selected.conversationId, { kind: 'result', operationId: version.operationId,
    result: { kind: 'reply', message: 'final' } }, version);
  expect(slow.deliver).toHaveBeenCalledTimes(41);
  expect(f.delivery.deliver).toHaveBeenLastCalledWith(f.selected.conversationId, expect.objectContaining({ kind: 'result' }), version);
  stalled.resolve(); await Promise.all([...progress, final]); f.port.close();
});
