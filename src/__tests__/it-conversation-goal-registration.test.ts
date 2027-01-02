import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, join, sep } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { registerReservedGoal } from '../infra/goals/service.js';
import { readManagerEvents, saveManagerEvent, type SavedManagerEvent } from '../infra/goals/events.js';
import { goalRecord, goalInput } from './helpers/goal-fixtures.js';
import { GoalStore } from '../infra/goals/store.js';
import { conversationId } from '../infra/conversations/identity.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { conversationDaemon } from './helpers/conversation-daemon.js';
import { makeGoalRequest } from '../features/manager/goalProposalRequest.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { DirectorManagerStateStore } from '../infra/director/managerState.js';
import type { ConversationCommand, ConversationDelivery, PortOutput } from '../features/manager/conversationPort.js';
import { createConversationRuntime, type ConversationRuntime, type PreparedConversationRuntime } from '../features/manager/conversationRuntime.js';
import type { AcceptedEvent } from '../core/daemon/events.js';
import { MockProvider } from '../infra/providers/mock.js';
import type { ProviderAgent } from '../infra/providers/types.js';
import { TAKT_MANAGER_MCP_SERVER_NAME } from '../features/manager/managerMcp.js';
import { DIRECTOR_REGISTRATION_TOOL } from '../features/mcp/directorGoalRegistration.js';
import * as directorRegistration from '../features/manager/directorGoalRegistration.js';
import { firstTextContent } from './helpers/mcp-content.js';
import type { DirectorRegistrationDecision } from '../core/daemon/goalRegistration.js';
import { prepareDirectorTurn } from '../features/director/conversationRuntime.js';
import { DIRECTOR_MCP_SERVER_NAME, type DirectorStateActions } from '../features/director/mcp.js';
import { StandaloneInquiryStore } from '../infra/goals/standalone-inquiries.js';
import { deferred } from './helpers/controlledDaemon.js';
import { conversationRecord } from './helpers/conversation-fixtures.js';
import { writePrivateFile } from '../infra/daemon/privateFile.js';
import * as daemonFiles from '../infra/daemon/privateFile.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import type { DirectorRegistrationProgress } from '../core/daemon/goalRegistration.js';
import { parseDirectorResponse } from '../features/director/turnResponse.js';
import type { Goal, ManagerGoalSummary } from '../infra/goals/schema.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TaskStore } from '../infra/task/store.js';
import { publishGoalRevisions } from '../features/director/goalRevision.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
import { FileDaemonWatchSource } from '../features/daemon/watchSource.js';
import { receiveInboxChange } from '../features/daemon/inbox.js';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';
import { publishGoalTaskCompletion } from '../features/manager/notifications.js';
import { getLabel } from '../shared/i18n/index.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { installDaemonErrorLog } from '../infra/daemon/diagnostics.js';
import * as privateSyncFiles from '../shared/utils/private-file.js';

function recoveryRuntime() {
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockResolvedValue({ message: 'Continued', summary: null,
    proposalAction: null, assignment: undefined, sessionId: undefined });
  const runtime: ConversationRuntime = { async resolve() { return { provider: 'mock', model: null, language: 'en', contextKey: 'test', executor: { execute } }; }, async close() {} };
  return { runtime, execute };
}

function observeManagerRegistration(managerId: string) {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const acquire = FileAsyncLock.prototype.acquire;
  const locks = vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(async function (this: FileAsyncLock, path, options) {
    const release = await acquire.call(this, path, options);
    if (path.endsWith(`/manager-locks/${managerId}.lock`)) now += 4_000;
    return release;
  });
  const original = privateSyncFiles.writePrivateFile;
  const write = vi.spyOn(privateSyncFiles, 'writePrivateFile').mockImplementation((path, ...args) => {
    if (path.includes('/.goal-registration-') && path.endsWith('/goal.json')) now += 2_000;
    original(path, ...args);
  });
  const messages: string[] = [];
  const restore = installDaemonErrorLog(async () => {}, async (message) => {
    if (message.startsWith('Daemon storage file-locks')) messages.push(message);
  });
  return { messages, close() { restore(); write.mockRestore(); locks.mockRestore(); clock.mockRestore(); } };
}

const managerRegistrationDiagnostic = 'Daemon storage file-locks attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000';

async function setupManagerIssueRegistration() {
  repository = realpathSync(repository);
  const directory = getGlobalConfigDir();
  const config = 'provider: mock\nlanguage: en\nmanager:\n  auto_run: false\n';
  writeFileSync(join(directory, 'config.yaml'), config);
  mkdirSync(join(repository, '.takt'), { recursive: true });
  writeFileSync(join(repository, '.takt', 'config.yaml'), config);
  git('remote', 'add', 'origin', 'https://github.com/owner/registration.git');
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  return directory;
}

it.each(['success', 'uncertain', 'preflight'] as const)('recovers the approved Manager Issue after %s and restart', async (scenario) => {
  const directory = await setupManagerIssueRegistration();
  const record = conversationRecord(repository);
  const pending = record.proposals[0]!;
  pending.summary = { ...pending.summary, startBranch: 'main', integrationBranch: 'main' };
  await new ConversationStateStore(directory).create(record);
  const trackingIssue = { number: 41, url: 'https://github.com/owner/registration/issues/41' };
  const createIssue = vi.fn().mockResolvedValue(trackingIssue);
  if (scenario === 'uncertain') createIssue.mockRejectedValueOnce(new Error('Response lost'));
  const prepare = vi.spyOn(GitHubProvider.prototype, 'prepareTrackingIssue').mockResolvedValue({ create: createIssue });
  if (scenario === 'preflight') prepare.mockRejectedValueOnce(new Error('Target unavailable'));
  const { runtime, execute } = recoveryRuntime();
  let daemon = await conversationDaemon(directory, runtime);
  const approve: ConversationCommand = { kind: 'approve_summary', proposalId: pending.proposalId,
    revision: pending.revision, conversationId: record.id, createIssue: true };
  const marker = `takt-goal-registration:${pending.proposalId}@${pending.revision}`;
  const targetUrl = 'https://github.com/owner/registration';
  const published: PortOutput[] = [];
  const send = async (command: ConversationCommand) => {
    const delivery = { async deliver(_id: string, output: PortOutput) { published.push(output); return { kind: 'delivered' as const }; } };
    const selected = await createTuiConversationPort(directory, delivery).resolve(record.assignment);
    const opened = await daemon.input.open(selected, delivery);
    opened.read.cancel();
    try {
      await daemon.input.submit({ attachmentId: opened.attachmentId, requestId: randomUUID(), speaker: selected.speaker, command });
      await daemon.settled();
    } finally { daemon.input.detach(opened.attachmentId); }
  };
  const diagnostics = observeManagerRegistration(record.id);
  try {
    await send(approve);
    expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: 'owner/registration' }), repository, expect.any(AbortSignal));
    if (scenario === 'preflight') {
      expect(createIssue).not.toHaveBeenCalled();
      expect((await daemon.store.read(record.id))?.state.approvals).toEqual([]);
    } else {
      expect(createIssue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: pending.summary.objective,
        body: expect.stringContaining(marker) }));
    }
    await daemon.close();
    daemon = await conversationDaemon(directory, runtime);
    if (scenario === 'uncertain') {
      const { createIssue: _decision, ...legacyApproval } = approve;
      await send(legacyApproval);
      await send(approve);
      expect(createIssue).toHaveBeenCalledOnce();
      expect((await new GoalStore(repository).list()).goals).toEqual([]);
      expect((await daemon.store.read(record.id))?.state.approvals).toMatchObject([{ state: 'reserved',
        registrationIssue: { state: 'started', targetUrl, marker } }]);
      expect(published).toContainEqual(expect.objectContaining({ kind: 'result', result: expect.objectContaining({
        kind: 'error', message: expect.stringContaining(marker),
      }) }));
      await send({ ...approve, createIssue: false });
      expect(published).toContainEqual(expect.objectContaining({ kind: 'result', result: expect.objectContaining({
        kind: 'goal_registered', skippedTrackingIssue: { targetUrl, marker },
      }) }));
    }
    await send(approve);
    expect(createIssue).toHaveBeenCalledOnce();
    const goals = (await new GoalStore(repository).list()).goals;
    expect(goals).toHaveLength(1);
    expect(goals[0]?.trackingIssue).toEqual(scenario === 'uncertain' ? undefined : trackingIssue);
    expect(diagnostics.messages).toEqual([managerRegistrationDiagnostic]);
    await send({ kind: 'message', text: 'Continue the conversation' });
    expect(execute).toHaveBeenCalledOnce();
  } finally { diagnostics.close(); await daemon.close(); }
});

async function managerProposalFixture(makeRuntime: (directory: string) => ConversationRuntime = () => recoveryRuntime().runtime) {
  const directory = await setupManagerIssueRegistration();
  const record = conversationRecord(repository);
  const original = record.proposals[0]!;
  const first = { ...original, summary: { ...original.summary, objective: 'First goal', startBranch: 'main', integrationBranch: 'main' } };
  const second = { ...first, proposalId: randomUUID(), revision: first.revision + 1, summary: { ...first.summary, objective: 'Second goal' } };
  await new ConversationStateStore(directory).create({ ...record, revision: second.revision, proposals: [first, second] });

  const targetUrl = 'https://github.com/owner/registration';
  const trackingIssue = { number: 42, url: `${targetUrl}/issues/42` };
  const createIssue = vi.fn().mockResolvedValue(trackingIssue);
  vi.spyOn(GitHubProvider.prototype, 'prepareTrackingIssue').mockResolvedValue({ create: createIssue });
  const daemon = await conversationDaemon(directory, makeRuntime(directory));
  try {
    const results: Extract<PortOutput, { kind: 'result' }>[] = [];
    const delivery: ConversationDelivery = { async deliver(_id, output) {
      if (output.kind === 'result') results.push(output);
      return { kind: 'delivered' };
    } };
    const selected = await createTuiConversationPort(directory, delivery).resolve(record.assignment);
    const opened = await daemon.input.open(selected, delivery);
    opened.read.cancel();
    const submit = (command: ConversationCommand) => daemon.input.submit({
      attachmentId: opened.attachmentId, requestId: randomUUID(), speaker: selected.speaker, command,
    });
    const run = async (command: ConversationCommand) => {
      const admission = await submit(command);
      if (admission.kind !== 'accepted') throw new Error(`Expected operation to be accepted: ${admission.code}`);
      await daemon.settled();
      return results.find((output) => output.operationId === admission.operationId)?.result;
    };
    const state = async () => (await daemon.store.read(record.id))!.state;
    const reference = ({ proposalId, revision }: typeof first) => ({ conversationId: record.id, proposalId, revision });
    const marker = ({ proposalId, revision }: typeof first) => `takt-goal-registration:${proposalId}@${revision}`;
    const firstRef = reference(first);
    const secondRef = reference(second);
    const firstMarker = marker(first);
    const secondMarker = marker(second);

    expect(await state()).toMatchObject({ proposals: [first, second], approvals: [] });
    return { directory, daemon, submit, run, state, first, second, firstRef, secondRef, firstMarker, secondMarker,
      createIssue, targetUrl, trackingIssue };
  } catch (error) {
    await daemon.close();
    throw error;
  }
}

async function reserveFirstManagerProposal(f: Awaited<ReturnType<typeof managerProposalFixture>>) {
  f.createIssue.mockRejectedValueOnce(new Error('Response lost'));
  expect(await f.run({ kind: 'approve_summary', ...f.firstRef, createIssue: true })).toMatchObject({
    kind: 'error', code: 'registration_recovery', message: expect.stringContaining(f.firstMarker),
  });
  const { proposals, approvals } = await f.state();
  expect(proposals).toEqual([f.first, f.second]);
  expect(approvals).toMatchObject([{ state: 'reserved', proposalId: f.first.proposalId, revision: f.first.revision,
    goalId: expect.any(String), registrationIssue: { state: 'started', targetUrl: f.targetUrl, marker: f.firstMarker } }]);
  const reservation = approvals[0]!;
  if (reservation.state !== 'reserved') throw new Error('Expected an unresolved first registration');
  return reservation;
}

async function managerProposalRecoveryFixture() {
  const fixture = await managerProposalFixture();
  try {
    return { ...fixture, firstReservation: await reserveFirstManagerProposal(fixture) };
  } catch (error) {
    await fixture.daemon.close();
    throw error;
  }
}

function managerGoalEventProvider() {
  const providerCall = vi.fn<ProviderAgent['call']>(async (prompt, options) => {
    const payload = prompt.split('\n').map((line) => line.trim()).find((line) => line.startsWith('{"event":'));
    if (payload === undefined) throw new Error('Expected a Manager event prompt');
    const { event } = JSON.parse(payload) as { event: AcceptedEvent['event'] };
    let tool: Parameters<Client['callTool']>[0];
    let message: string;
    switch (event.kind) {
      case 'goal_registered':
        tool = { name: 'takt_enqueue_goal_task', arguments: {
          cwd: event.repositoryDirectory, goalId: event.goalId, purpose: 'Implement the second goal',
          task: 'Implement and verify the second goal.', workflow: 'simple',
        } };
        message = 'Goal work enqueued';
        break;
      case 'task_completed':
      case 'task_failed':
        expect(event.result.success).toBe(event.kind === 'task_completed');
        message = event.kind === 'task_completed'
          ? `Review completed work: ${event.task.taskName}`
          : `Investigate ${event.task.taskName}: ${event.result.failureReason}`;
        tool = { name: 'takt_record_goal_work_log', arguments: {
          cwd: event.task.repositoryDirectory, goalId: event.task.goalId, summary: message,
        } };
        break;
      default: throw new Error(`Unexpected Manager event: ${event.kind}`);
    }
    const server = options.mcpServers?.[TAKT_MANAGER_MCP_SERVER_NAME];
    if (server?.type !== 'http') throw new Error('Expected the runtime HTTP MCP configuration');
    const client = new Client({ name: 'manager-registration-event', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } });
    try {
      await client.connect(transport);
      const result = await client.callTool(tool);
      if (result.isError) throw new Error(firstTextContent(result.content));
      await transport.terminateSession();
      return { persona: 'manager', status: 'done', timestamp: new Date(),
        content: JSON.stringify({ message, summary: null }) };
    } finally {
      try { await client.close(); } finally { await transport.close(); }
    }
  });
  vi.spyOn(MockProvider.prototype, 'setup').mockReturnValue({ call: providerCall });
  return providerCall;
}

async function restoreSecondRegistrationReservation(f: Awaited<ReturnType<typeof managerProposalFixture>>) {
  // The goal and inbox file can survive an interruption before the approval result is applied.
  const state = await f.state();
  const approvals = state.approvals.map((approval) => approval.state === 'registered' && approval.proposalId === f.second.proposalId
    ? { ...approval, state: 'reserved' as const } : approval);
  expect(await f.daemon.store.save({ conversationId: f.secondRef.conversationId, operationId: randomUUID(), generation: 1 }, {
    operationId: randomUUID(), expectedVersion: state.version, proposal: { revision: state.revision, proposals: [f.first, f.second] },
    approvals,
  }, new AbortController().signal)).toMatchObject({ kind: 'state_saved' });
}

async function receiveSavedManagerEvent(f: Awaited<ReturnType<typeof managerProposalFixture>>, saved: SavedManagerEvent) {
  const conversationId = f.secondRef.conversationId;
  const files = new DaemonPersistedFiles(f.directory);
  const directory = await files.inboxDirectory(repository);
  const previousTurns = await f.daemon.events.readTurns(conversationId);
  await receiveInboxChange({ target: { targetId: repository, generation: 'inbox', kind: 'inbox', directory, conversationId },
    path: saved.filePath, generation: saved.event.createdAt, value: saved.event, removed: false },
  files, f.daemon.conversations, f.daemon.dispatcher);
  await f.daemon.settled();
  expect(readManagerEvents(repository)).toEqual([]);
  const turns = await f.daemon.events.readTurns(conversationId);
  expect(turns).toHaveLength(previousTurns.length + 1);
  return turns.at(-1)?.outcome;
}

it.each(['none', 'other goal', 'same goal'] as const)('handles a saved Manager registration event (reservation: %s)', async (reservation) => {
  const providerCall = managerGoalEventProvider();
  const f = await managerProposalFixture(createConversationRuntime);
  try {
    const firstReservation = reservation === 'none' ? undefined : await reserveFirstManagerProposal(f);
    const registered = await f.run({ kind: 'approve_summary', ...f.secondRef, createIssue: false });
    if (registered?.kind !== 'goal_registered') throw new Error('Expected the second proposal to be registered');
    const { id: goalId } = registered.goal;
    expect(new GoalStore(repository).find(goalId)).toMatchObject({ objective: f.second.summary.objective });
    const savedEvents = readManagerEvents(repository);
    expect(savedEvents).toHaveLength(1);
    const saved = savedEvents[0]!;
    expect(saved.event).toMatchObject({ kind: 'registered', goalId });

    if (reservation === 'same goal') await restoreSecondRegistrationReservation(f);
    const beforeEvent = await f.state();
    const runner = new TaskRunner(repository);
    expect(runner.listPendingTaskItems()).toEqual([]);
    const outcome = await receiveSavedManagerEvent(f, saved);
    expect(await f.state()).toMatchObject({ proposals: beforeEvent.proposals, approvals: beforeEvent.approvals });
    if (firstReservation !== undefined) {
      expect(beforeEvent.proposals).toContainEqual(f.first);
      expect(beforeEvent.approvals).toContainEqual(firstReservation);
    }
    expect(f.createIssue).toHaveBeenCalledTimes(firstReservation === undefined ? 0 : 1);
    const tasks = runner.listPendingTaskItems();
    if (reservation === 'same goal') {
      expect(outcome).toMatchObject({ kind: 'completed', result: { kind: 'error', code: 'registration_recovery' } });
      expect(providerCall).not.toHaveBeenCalled();
      expect(tasks).toEqual([]);
    } else {
      const queuedWork = tasks.map((task) => ({ goalId: task.goalId, purpose: task.data?.goal_purpose }));
      expect({ outcome, queuedWork, providerCalls: providerCall.mock.calls.length }).toMatchObject({
        outcome: { kind: 'completed', result: { kind: 'reply', message: 'Goal work enqueued' } },
        queuedWork: [{ goalId, purpose: 'Implement the second goal' }],
        providerCalls: 1,
      });
    }
  } finally { await f.daemon.close(); }
});

it.each([
  ['success', 'none'], ['success', 'other goal'], ['success', 'same goal'],
  ['failure', 'none'], ['failure', 'other goal'], ['failure', 'same goal'],
] as const)('handles a saved Manager task %s (reservation: %s)', async (status, reservation) => {
  const providerCall = managerGoalEventProvider();
  const f = await managerProposalFixture(createConversationRuntime);
  try {
    if (reservation !== 'none') await reserveFirstManagerProposal(f);
    const registered = await f.run({ kind: 'approve_summary', ...f.secondRef, createIssue: false });
    if (registered?.kind !== 'goal_registered') throw new Error('Expected the second proposal to be registered');
    const { id: goalId } = registered.goal;
    const registration = readManagerEvents(repository)[0]!;
    expect(registration.event).toMatchObject({ kind: 'registered', goalId });
    expect(await receiveSavedManagerEvent(f, registration)).toMatchObject({
      kind: 'completed', result: { kind: 'reply', message: 'Goal work enqueued' },
    });
    const runner = new TaskRunner(repository);
    const [task] = runner.claimNextTasks(1);
    expect(task?.data?.goal_id).toBe(goalId);
    if (task === undefined) throw new Error('Expected the Manager to have enqueued a task');
    const completion = status === 'success'
      ? { success: true, interrupted: false, workflowResult: 'completed' as const }
      : { success: false, interrupted: false, workflowResult: 'error' as const, failureReason: 'Verification failed' };
    const completedAt = new Date().toISOString();
    const taskResult = { task, completion, success: completion.success, response: completion.failureReason ?? 'Verified',
      executionLog: [], startedAt: completedAt, completedAt };
    if (completion.success) runner.completeTask(taskResult);
    else runner.failTask(taskResult);
    expect(runner.listTaskStateItems()).toContainEqual(expect.objectContaining({
      goalId, name: task.name, status: completion.success ? 'completed' : 'failed', completion,
    }));
    const runSlug = 'second-goal-run';
    await publishGoalTaskCompletion(repository, runner, task, goalId, runSlug, completion);
    const saved = readManagerEvents(repository)[0]!;
    expect(saved.event).toMatchObject({ kind: 'completion', goalId, taskName: task.name, runSlug, result: completion });
    if (reservation === 'same goal') await restoreSecondRegistrationReservation(f);

    const before = await f.state();
    const goalStore = new GoalStore(repository);
    const { workLog } = await goalStore.get(goalId);
    providerCall.mockClear();
    const outcome = await receiveSavedManagerEvent(f, saved);
    expect(await f.state()).toMatchObject({ proposals: before.proposals, approvals: before.approvals });
    expect(f.createIssue).toHaveBeenCalledTimes(reservation === 'none' ? 0 : 1);
    const savedWork = (await goalStore.get(goalId)).workLog;
    if (reservation === 'same goal') {
      expect(outcome).toEqual({ kind: 'completed', result: { kind: 'error', code: 'registration_recovery',
        message: getLabel('manager.conversation.registration_recovery', 'en') } });
      expect(providerCall).not.toHaveBeenCalled();
      expect(savedWork).toEqual(workLog);
    } else {
      const message = status === 'success' ? `Review completed work: ${task.name}` : `Investigate ${task.name}: Verification failed`;
      expect({ outcome, addedWork: savedWork.slice(workLog.length), providerCalls: providerCall.mock.calls.length }).toMatchObject({
        outcome: { kind: 'completed', result: { kind: 'reply', message } },
        addedWork: [{ summary: message }],
        providerCalls: 1,
      });
    }
  } finally { await f.daemon.close(); }
});

it('registers a second Manager proposal while the first Issue awaits recovery', async () => {
  const f = await managerProposalRecoveryFixture();
  try {
    const approveSecond = { kind: 'approve_summary', ...f.secondRef, createIssue: true } as const;
    expect(await f.submit({ ...approveSecond, revision: f.first.revision })).toMatchObject({
      kind: 'error', code: 'stale_summary',
    });
    expect(await f.state()).toMatchObject({ proposals: [f.first, f.second], approvals: [f.firstReservation] });

    const result = await f.run(approveSecond);
    expect(result).toMatchObject({ kind: 'goal_registered', goal: { objective: f.second.summary.objective, trackingIssue: f.trackingIssue } });
    const { goals, errors } = await new GoalStore(repository).list();
    expect(errors).toEqual([]);
    expect(goals).toEqual([expect.objectContaining({ objective: f.second.summary.objective, trackingIssue: f.trackingIssue })]);
    const goalId = goals[0]!.id;
    expect(goalId).not.toBe(f.firstReservation.goalId);
    expect(result).toMatchObject({ goal: { id: goalId } });
    const { proposals, approvals } = await f.state();
    expect(proposals).toEqual([f.first]);
    expect(approvals).toContainEqual(f.firstReservation);
    expect(approvals).toContainEqual(expect.objectContaining({
      state: 'registered', proposalId: f.second.proposalId, revision: f.second.revision, goalId,
    }));
    expect(f.createIssue.mock.calls).toEqual([
      [expect.objectContaining({ title: f.first.summary.objective, body: expect.stringContaining(f.firstMarker) })],
      [expect.objectContaining({ title: f.second.summary.objective, body: expect.stringContaining(f.secondMarker) })],
    ]);
  } finally { await f.daemon.close(); }
});

it('dismisses a second Manager proposal while the first Issue awaits recovery', async () => {
  const f = await managerProposalRecoveryFixture();
  try {
    expect(await f.run({ kind: 'dismiss_summary', ...f.secondRef })).toMatchObject({ kind: 'notice' });
    const { proposals, approvals } = await f.state();
    expect(proposals).toEqual([f.first]);
    expect(approvals).toContainEqual(f.firstReservation);
    expect(approvals).toContainEqual(expect.objectContaining({
      state: 'dismissed', proposalId: f.second.proposalId, revision: f.second.revision,
    }));
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
    expect(f.createIssue).toHaveBeenCalledOnce();
  } finally { await f.daemon.close(); }
});

it('protects a recovering Manager proposal when an earlier reservation is still present', async () => {
  const f = await managerProposalRecoveryFixture();
  try {
    f.createIssue.mockRejectedValueOnce(new Error('Second response lost'));
    const approveSecond = { kind: 'approve_summary', ...f.secondRef, createIssue: true } as const;
    const secondRecoveryError = { kind: 'error', code: 'registration_recovery', message: expect.stringContaining(f.secondMarker) };
    expect(await f.run(approveSecond)).toMatchObject(secondRecoveryError);
    const { approvals } = await f.state();
    expect(approvals).toMatchObject([f.firstReservation, {
      state: 'reserved', proposalId: f.second.proposalId, revision: f.second.revision, goalId: expect.any(String),
      registrationIssue: { state: 'started', targetUrl: f.targetUrl, marker: f.secondMarker },
    }]);
    const secondReservation = approvals[1]!;
    if (secondReservation.state !== 'reserved') throw new Error('Expected an unresolved second registration');

    expect(await f.run({ kind: 'dismiss_summary', ...f.firstRef })).toMatchObject({
      kind: 'error', code: 'registration_recovery', message: expect.stringContaining(f.firstMarker),
    });
    expect(await f.run({ kind: 'dismiss_summary', ...f.secondRef })).toMatchObject(secondRecoveryError);
    expect(await f.run(approveSecond)).toMatchObject(secondRecoveryError);
    expect(await f.state()).toMatchObject({ proposals: [f.first, f.second], approvals });
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });

    const goalId = secondReservation.goalId;
    expect(goalId).not.toBe(f.firstReservation.goalId);
    expect(await f.run({ ...approveSecond, createIssue: false })).toMatchObject({
      kind: 'goal_registered', goal: { id: goalId, objective: f.second.summary.objective },
      skippedTrackingIssue: { targetUrl: f.targetUrl, marker: f.secondMarker },
    });
    expect(await f.run({ ...approveSecond, createIssue: false })).toMatchObject({ kind: 'goal_registered', goal: { id: goalId } });
    expect(await f.run({ kind: 'message', text: 'Continue the conversation' })).toMatchObject({
      kind: 'error', code: 'registration_recovery', message: expect.stringContaining(f.firstMarker),
    });
    const recovered = await f.state();
    expect(recovered.proposals).toEqual([f.first]);
    expect(recovered.approvals).toContainEqual(f.firstReservation);
    expect(recovered.approvals).toContainEqual(expect.objectContaining({
      state: 'registered', proposalId: f.second.proposalId, revision: f.second.revision, goalId,
      registrationIssue: { state: 'skipped', targetUrl: f.targetUrl, marker: f.secondMarker },
    }));
    const { goals, errors } = await new GoalStore(repository).list();
    expect(errors).toEqual([]);
    expect(goals.map((goal) => goal.id)).toEqual([goalId]);
    expect(f.createIssue).toHaveBeenCalledTimes(2);
    expect(readManagerEvents(repository).filter(({ event }) => event.kind === 'registered').map(({ event }) => event.goalId)).toEqual([goalId]);
  } finally { await f.daemon.close(); }
});

it.each([false, true, 'unapproved'] as const)('recovers only an approved legacy manager reservation across daemon restart (existing=%s)', async (existing) => {
  repository = realpathSync(repository);
  const directory = getGlobalConfigDir();
  mkdirSync(join(repository, '.takt'), { recursive: true });
  writeFileSync(join(directory, 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
  writeFileSync(join(repository, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  const original = conversationRecord(repository);
  const { proposals, approvals: _approvals, ...base } = original;
  const { proposalId: _proposalId, ...pending } = proposals[0]!;
  pending.summary = { ...goalInput(), startBranch: 'main', integrationBranch: 'main' };
  const goalId = request().id;
  if (existing === true) await registerReservedGoal(request());
  const beforeRefs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const beforeEvents = readManagerEvents(repository);
  await writePrivateFile(join(directory, 'conversations', `${original.id}.json`), JSON.stringify({ ...base, schemaVersion: 1,
    pending, approval: existing === 'unapproved' ? null : { state: 'reserved', revision: pending.revision, goalId, repositoryDirectory: repository } }));
  const { runtime, execute } = recoveryRuntime();
  let daemon = await conversationDaemon(directory, runtime);
  const diagnostics = observeManagerRegistration(original.id);
  try {
    const before = await daemon.store.read(original.id);
    expect(before!.state.proposals).toEqual([]);
    expect(before!.state.registrationRecovery?.goalId).toBe(existing === 'unapproved' ? undefined : goalId);
    await daemon.close();
    daemon = await conversationDaemon(directory, runtime);
    const outputs: unknown[] = [];
    const delivery = { async deliver(_id: string, output: unknown) { outputs.push(output); return { kind: 'delivered' as const }; } };
    const selected = await createTuiConversationPort(directory, delivery).resolve(original.assignment);
    const opened = await daemon.input.open(selected, delivery);
    opened.read.cancel();
    await daemon.input.submit({ attachmentId: opened.attachmentId, requestId: randomUUID(), speaker: selected.speaker,
      command: { kind: 'message', text: 'Continue this conversation' } });
    await daemon.settled();
    const after = await daemon.store.read(original.id);
    expect(after!.state.proposals).toEqual([]);
    expect(after!.state.registrationRecovery).toBeUndefined();
    if (existing === 'unapproved') {
      expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
      expect(execute).toHaveBeenCalledOnce();
    } else {
      expect((await new GoalStore(repository).list()).goals.map((goal) => goal.id)).toEqual([goalId]);
      expect(outputs).toContainEqual(expect.objectContaining({ kind: 'result', result: { kind: 'goal_registered', goal: expect.objectContaining({ id: goalId }) } }));
      expect(execute).not.toHaveBeenCalled();
      expect(readManagerEvents(repository).filter(({ event }) => event.kind === 'registered' && event.goalId === goalId)).toHaveLength(1);
      if (existing) {
        expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(beforeRefs);
        expect(readManagerEvents(repository)).toEqual(beforeEvents);
      }
    }
    await daemon.close();
    daemon = await conversationDaemon(directory, runtime);
    expect((await daemon.store.read(original.id))!.state.registrationRecovery).toBeUndefined();
    expect((await new GoalStore(repository).list()).goals).toHaveLength(existing === 'unapproved' ? 0 : 1);
    expect(diagnostics.messages).toEqual(existing === false ? [managerRegistrationDiagnostic] : []);
  } finally { diagnostics.close(); await daemon.close(); }
});

it.each([
  { state: 'queued', progress: undefined, artifact: false }, { state: 'running', progress: undefined, artifact: false },
  { state: 'running', progress: 'running', artifact: false }, { state: 'running', progress: 'running', artifact: true },
  { state: 'queued', progress: 'completed', artifact: true }, { state: 'running', progress: 'returned', artifact: false },
  { state: 'running', progress: 'failed', artifact: false }, { state: 'settling', progress: 'completed', artifact: true },
] as const)('settles a legacy director handoff without another registration: %j', async ({ state, progress, artifact }) => {
  repository = realpathSync(repository);
  const directory = getGlobalConfigDir();
  mkdirSync(join(repository, '.takt'), { recursive: true });
  writeFileSync(join(directory, 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
  writeFileSync(join(repository, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  const record = { ...conversationRecord(repository), proposals: [] };
  await new ConversationStateStore(directory).create(record);
  const directorId = conversationId({ kind: 'daemon' });
  const proposal = { directorConversationId: directorId, managerId: record.id, revision: 4, repositoryDirectory: repository,
    summary: { ...goalInput(), startBranch: 'main', integrationBranch: 'main' } };
  const event = { eventId: 'old-handoff', requestId: 'old-handoff', operationId: 'old-handoff', acceptedSequence: 1,
    lane: 'other', source: 'director', conversationId: record.id, occurredAt: '2026-12-06T00:00:00Z',
    event: { kind: 'director_message', directorConversationId: directorId, origin: 'human', text: 'Approved', registration: proposal } };
  const goals = [{ id: goalRecord().id, repositoryDirectory: repository, acceptanceCriteriaIndices: [0] }];
  if (artifact) {
    const path = savedPath(); mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify({ ...goalRecord(), creationOrigin: 'director', questionRoute: 'director',
      directorProposal: { conversationId: directorId, revision: proposal.revision } }));
  }
  const registration: DirectorRegistrationProgress | undefined = progress === undefined ? undefined : {
    state: progress, goals, createdGoalIds: progress === 'completed' ? [goalRecord().id] : [],
    decision: progress === 'returned' ? { kind: 'return', reason: 'Outside assignment' } : { kind: 'goal' },
  };
  const turn = { conversationId: record.id, operationId: event.operationId, generation: 1 };
  const path = join(directory, 'daemon-events', `${createHash('sha256').update(event.eventId).digest('hex')}.json`);
  const result = { ...turn, event, outcome: { kind: 'failed', message: 'Saved result' } };
  await writePrivateFile(path, JSON.stringify({ state, event, registration,
    ...(state === 'running' ? { turn } : {}), ...(state === 'settling' ? { result } : {}) }));
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const { runtime, execute } = recoveryRuntime();
  let daemon = await conversationDaemon(directory, runtime);
  try {
    await daemon.settled();
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    expect(saved.state).toBe('settled');
    expect(saved.event).toEqual(event);
    expect(saved.result.operationId).toBe(event.operationId);
    expect(saved.registration.state).toBe(progress === 'completed' || progress === 'returned' || progress === 'failed' ? progress : 'failed');
    expect(saved.registration.createdGoalIds).toEqual(artifact ? [goalRecord().id] : []);
    expect(execute.mock.calls.every(([input]) => input.directorRegistration === undefined)).toBe(true);
    expect((await daemon.store.read(record.id))!.state.proposals).toEqual([]);
    const notice = await new DaemonNotifications(directory).read(`director-registration-${event.operationId}`);
    expect(notice === undefined).toBe(progress === 'returned');
    expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
    expect(readManagerEvents(repository)).toEqual([]);
    await daemon.close();
    daemon = await conversationDaemon(directory, runtime);
    await daemon.settled();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(saved);
    expect(await new DaemonNotifications(directory).read(`director-registration-${event.operationId}`)).toEqual(notice);
    expect((await new GoalStore(repository).list()).goals).toHaveLength(artifact ? 1 : 0);
  } finally { await daemon.close(); }
});

let repository: string;
function git(...args: string[]) { return execFileSync('git', args, { cwd: repository, encoding: 'utf8', stdio: 'pipe' }).trim(); }
function request() { return { cwd: repository, ...goalInput(), id: goalRecord().id, startBranch: 'main', integrationBranch: 'main' }; }
function savedPath() { return join(repository, '.takt', 'goals', goalRecord().id, 'goal.json'); }
beforeEach(() => {
  repository = join(getGlobalConfigDir(), 'repository'); mkdirSync(repository);
  git('init', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
});
afterEach(() => vi.restoreAllMocks());

const revisedAgreement = { compatibility: 'Keep public URLs', objective: 'Revised article delivery', outOfScope: ['Revised exclusions'],
  acceptanceCriteria: ['Only public articles are delivered'], constraints: ['Preserve article URLs'],
  specifications: { gherkin: 'Feature: Revised delivery\n  Scenario: Public articles\n    Then only public articles are delivered\n' } };
const revisionReason = 'The agreed audience and acceptance criteria changed';

async function goalRevisionFixture(workspace = false) {
  const config = 'provider: mock\nlanguage: en\nmanager:\n  auto_run: false\n';
  writeFileSync(join(getGlobalConfigDir(), 'config.yaml'), config);
  mkdirSync(join(repository, '.takt'), { recursive: true });
  writeFileSync(join(repository, '.takt', 'config.yaml'), config);
  const assignment = workspace
    ? { kind: 'workspace' as const, workspaceId: (await createWorkspace({
      globalConfigDirectory: getGlobalConfigDir(), name: 'Revision workspace', repositoryDirectories: [repository],
    })).id }
    : { kind: 'repository' as const, repositoryDirectory: repository };
  return { ...await directorRegistrationFixture(undefined, { managerId: conversationId(assignment) }), assignment };
}

function emitGoalRevision(f: Awaited<ReturnType<typeof directorRegistrationFixture>>, goal: Goal,
  agreement: ManagerGoalSummary = revisedAgreement, reason = revisionReason) {
  f.directorExecute.mockImplementationOnce(async () => ({
    ...parseDirectorResponse({ persona: 'director', status: 'done', content: '', timestamp: new Date(), structuredOutput: {
      message: 'Review the revised agreement', proposalAction: { kind: 'create_revision', goalId: goal.id, reason },
      summary: { ...agreement, managerId: f.managerId, repositoryDirectory: repository },
    } }, 'mock'), sessionId: 'revision-director-session', assignment: undefined,
  }));
}

async function proposeGoalRevision(f: Awaited<ReturnType<typeof directorRegistrationFixture>>, goal: Goal,
  agreement: ManagerGoalSummary = revisedAgreement) {
  emitGoalRevision(f, goal, agreement);
  expect(await f.submit(makeGoalRequest('en', 'director'))).toMatchObject({ kind: 'accepted' });
  await f.daemon().settled();
  const state = (await f.daemon().store.read(conversationId({ kind: 'daemon' })))!.state;
  const proposal = state.proposals.find((value) => value.summary.objective === agreement.objective);
  expect(proposal, 'Expected a saved revision proposal').toBeDefined();
  return proposal!;
}

function revisionDecision(proposal: { proposalId: string; revision: number }, kind: 'approve_summary' | 'dismiss_summary' = 'approve_summary'): ConversationCommand {
  return { kind, conversationId: conversationId({ kind: 'daemon' }), proposalId: proposal.proposalId, revision: proposal.revision };
}

function expectRevisionRefusal(f: Awaited<ReturnType<typeof directorRegistrationFixture>>, operationId: string, reason: RegExp) {
  const output = f.delivery.deliver.mock.calls.map(([, value]) => value)
    .find((value) => value.kind === 'result' && value.operationId === operationId);
  expect(output).toMatchObject({ kind: 'result', result: { kind: 'error', message: expect.stringMatching(reason) } });
}

function storedObjects(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(storedObjects);
  if (typeof value !== 'object' || value === null) return [];
  const object = value as Record<string, unknown>;
  return [object, ...Object.values(object).flatMap(storedObjects)];
}

it('goal revision keeps an existing registration proposal and restores both without changing the goal', async () => {
  const f = await goalRevisionFixture();
  try {
    const registration = await f.propose();
    const goal = await registerReservedGoal(request());
    const before = readFileSync(savedPath());
    const proposal = await proposeGoalRevision(f, goal);
    expect(proposal.proposalId).not.toBe(registration.proposalId);
    await f.restart();
    expect((await f.daemon().store.read(conversationId({ kind: 'daemon' })))!.state.proposals)
      .toEqual(expect.arrayContaining([registration, proposal]));
    expect(readFileSync(savedPath())).toEqual(before);
    expect(f.managerExecute).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it.each([null, 3_000, 4_000])('goal revision approval persists the agreement and notifies the same manager session (Epic wait: %s)', async (epicWait) => {
  const f = await goalRevisionFixture(epicWait !== null);
  try {
    const originalAgreement = { ...goalInput(), specifications: { gherkin: 'Feature: Previous delivery', alloy: 'sig PreviousDelivery {}' } };
    const goal = await registerReservedGoal({ ...request(), ...originalAgreement });
    const log = { id: randomUUID(), recordedAt: '2026-12-01T00:00:00.000Z', summary: 'Previously integrated work' };
    await new GoalStore(repository).update(goal.id, (current) => ({ ...current, workLog: [log] }));
    const managerDelivery = { deliver: vi.fn(async () => ({ kind: 'delivered' as const })) };
    const manager = await createTuiConversationPort(f.directory, managerDelivery).resolve(f.assignment);
    const opened = await f.daemon().input.open(manager, managerDelivery);
    opened.read.cancel();
    f.managerExecute.mockResolvedValue({ message: 'Current agreement read', summary: null, sessionId: 'live-manager-session', assignment: undefined });
    await f.daemon().input.submit({ attachmentId: opened.attachmentId, requestId: randomUUID(), speaker: manager.speaker,
      command: { kind: 'message', text: 'Read the current agreement' } });
    await f.daemon().settled();
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expect(f.managerExecute.mock.calls[0]![0].recovery?.context).toContain(originalAgreement.objective);
    const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
    const proposal = await proposeGoalRevision(f, goal);
    const beforeApproval = Date.now();
    let now = 0;
    const messages: string[] = [];
    const restoreDiagnostics = installDaemonErrorLog(async () => {}, async (message) => { messages.push(message); });
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const acquire = FileAsyncLock.prototype.acquire;
    const locks = vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(async function (this: FileAsyncLock, path, options) {
      const release = await acquire.call(this, path, options);
      if (path.includes(`${sep}assignment-locks${sep}`)) now += epicWait === null ? 4_000 : 1_000;
      if (epicWait !== null && basename(path) === 'epics.lock') now += epicWait;
      return release;
    });
    const pathToGoal = realpathSync(savedPath());
    const write = daemonFiles.writePrivateFile;
    const writes = vi.spyOn(daemonFiles, 'writePrivateFile').mockImplementation(async (path, content, ...args) => {
      if (path === pathToGoal && String(content).includes('"notificationPending":true')) now += 2_000;
      await write(path, content, ...args);
    });
    try {
      const receipt = await f.submit(revisionDecision(proposal));
      if (receipt.kind !== 'accepted') throw new Error('Expected approval to be accepted');
      await f.daemon().settled();
      expect(f.delivery.deliver.mock.calls.map(([, value]) => value)).toContainEqual(expect.objectContaining({
        kind: 'result', operationId: receipt.operationId, result: expect.objectContaining({ kind: 'notice' }),
      }));
      expect(messages.filter((message) => /^Daemon storage (exclusive|file-locks) /u.test(message))).toEqual(
        epicWait === null ? ['Daemon storage file-locks attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000']
          : epicWait === 4_000 ? ['Daemon storage exclusive attempt=1 outcome=saved lockWaitMs=4000 writeMs=2000'] : []);
    } finally { writes.mockRestore(); locks.mockRestore(); clock.mockRestore(); restoreDiagnostics(); }
    const afterApproval = Date.now();
    const saved = await new GoalStore(repository).get(goal.id);
    expect(saved).toMatchObject({ ...revisedAgreement, acceptanceCriteriaVersion: 2, id: goal.id, branch: goal.branch, workLog: expect.arrayContaining([log]) });
    expect(saved.definitionHistory).toHaveLength(1);
    const objects = storedObjects(saved);
    expect(objects).toContainEqual(expect.objectContaining(originalAgreement));
    expect(objects.some((value) => Object.values(value).includes(1))).toBe(true);
    expect(objects.some((value) => Object.values(value).includes(revisionReason))).toBe(true);
    const timestamps = objects.flatMap(Object.values).filter((value): value is string =>
      typeof value === 'string' && /^\d{4}-\d\d-\d\dT/u.test(value));
    expect(timestamps.some((value) => Date.parse(value) >= beforeApproval && Date.parse(value) <= afterApproval)).toBe(true);
    expect(saved.specifications).toEqual(revisedAgreement.specifications);
    expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
    expect((await new GoalStore(repository).list()).goals.map((value) => value.id)).toEqual([goal.id]);
    const notification = f.managerExecute.mock.calls.at(-1)![0];
    expect(f.managerExecute).toHaveBeenCalledTimes(2);
    expect(notification.sessionId).toBe('live-manager-session');
    for (const value of [goal.id, originalAgreement.objective, revisedAgreement.objective,
      originalAgreement.acceptanceCriteria[0]!, revisedAgreement.acceptanceCriteria[0]!, revisionReason]) expect(notification.prompt).toContain(value);
    const bytes = readFileSync(savedPath());
    await f.submit(revisionDecision(proposal));
    await f.daemon().settled();
    await f.restart();
    await f.submit(revisionDecision(proposal));
    await f.daemon().settled();
    expect(readFileSync(savedPath())).toEqual(bytes);
    expect(f.managerExecute).toHaveBeenCalledTimes(2);
    expect(await new GoalStore(repository).get(goal.id)).toEqual(saved);
  } finally { await f.close(); }
});

it('goal revision dismissal leaves the agreement and manager notifications unchanged', async () => {
  const f = await goalRevisionFixture();
  try {
    const goal = await registerReservedGoal(request());
    const before = readFileSync(savedPath());
    const proposal = await proposeGoalRevision(f, goal);
    await f.submit(revisionDecision(proposal, 'dismiss_summary'));
    await f.daemon().settled();
    expect(readFileSync(savedPath())).toEqual(before);
    expect(f.managerExecute).not.toHaveBeenCalled();
    const state = (await f.daemon().store.read(conversationId({ kind: 'daemon' })))!.state;
    expect(state.proposals.some((value) => value.proposalId === proposal.proposalId)).toBe(false);
    expect(state.approvals).toContainEqual(expect.objectContaining({ proposalId: proposal.proposalId, state: 'dismissed' }));
  } finally { await f.close(); }
});

it.each(['admission', 'receipt'] as const)('recovers a goal revision after notification %s failure and restart without duplicate manager delivery', async (failure) => {
  const f = await goalRevisionFixture();
  try {
    const original = await registerReservedGoal(request());
    const proposal = await proposeGoalRevision(f, original);
    if (failure === 'admission') {
      const accept = f.daemon().dispatcher.accept.bind(f.daemon().dispatcher);
      vi.spyOn(f.daemon().dispatcher, 'accept').mockImplementation(event => event.event.kind === 'goal_revised'
        ? Promise.resolve({ kind: 'rejected', reason: 'capacity' }) : accept(event));
    } else {
      const mark = DaemonPersistedFiles.prototype.markGoalRevisionPublished;
      vi.spyOn(DaemonPersistedFiles.prototype, 'markGoalRevisionPublished').mockImplementationOnce(async function(this: DaemonPersistedFiles, cwd, id, version) {
        const blockedLock = join(cwd, '.takt', 'goals', id, 'goal.json.lock');
        mkdirSync(blockedLock);
        try { return await mark.call(this, cwd, id, version); }
        finally { rmSync(blockedLock, { recursive: true }); }
      });
    }
    await f.submit(revisionDecision(proposal));
    await f.daemon().settled();
    const pending = await new GoalStore(repository).get(original.id);
    expect(pending).toMatchObject({ ...revisedAgreement, acceptanceCriteriaVersion: 2, definitionHistory: [{ notificationPending: true }] });
    expect(f.managerExecute).toHaveBeenCalledTimes(failure === 'admission' ? 0 : 1);
    await f.restart();
    const errors = vi.fn();
    const watcher = new FileDaemonWatchSource(f.daemon().conversations, async () => {}, errors, undefined, undefined, undefined, f.daemon().dispatcher);
    try { await watcher.inquiries(); }
    finally { await watcher.close(); }
    expect(errors).not.toHaveBeenCalled();
    await f.daemon().settled();
    const recovered = await new GoalStore(repository).get(original.id);
    expect(recovered.acceptanceCriteriaVersion).toBe(2);
    expect(recovered.definitionHistory).toHaveLength(1);
    expect(recovered.definitionHistory![0]!.notificationPending).toBeUndefined();
    expect(f.managerExecute).toHaveBeenCalledTimes(1);
    expect(f.managerExecute.mock.calls[0]![0].prompt).toContain(revisionReason);
    await publishGoalRevisions(f.directory, repository, recovered, f.daemon().dispatcher);
    await f.daemon().settled();
    expect(f.managerExecute).toHaveBeenCalledTimes(1);
  } finally { await f.close(); }
});

it('delivers a revision of maximum-length agreements through the bounded daemon queue and retains their full history', async () => {
  const f = await goalRevisionFixture();
  try {
    const before = 'a'.repeat(128 * 1024);
    const after = 'b'.repeat(128 * 1024);
    const goal = await registerReservedGoal({ ...request(), objective: before,
      specifications: { gherkin: before, quint: before, alloy: before } });
    const proposal = await proposeGoalRevision(f, goal, { ...revisedAgreement, objective: after,
      specifications: { gherkin: after, quint: after, alloy: after } });
    await f.submit(revisionDecision(proposal));
    await f.daemon().settled();
    const saved = await new GoalStore(repository).get(goal.id);
    expect(saved.acceptanceCriteriaVersion).toBe(2);
    expect(saved.definitionHistory![0]!.notificationPending).toBeUndefined();
    expect(saved.definitionHistory![0]!.previous.specifications!.gherkin).toBe(before);
    expect(saved.definitionHistory![0]!.agreement.specifications!.gherkin).toBe(after);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expect(f.managerExecute.mock.calls[0]![0].prompt).toContain('definitionHistory.0');
    expect(f.managerExecute.mock.calls[0]![0].prompt).toContain('truncated');
  } finally { await f.close(); }
});

it('goal revision is not applied by an ordinary approval message without the human approval operation', async () => {
  const f = await goalRevisionFixture();
  try {
    const goal = await registerReservedGoal(request());
    const proposal = await proposeGoalRevision(f, goal);
    const before = readFileSync(savedPath());
    f.directorExecute.mockResolvedValueOnce({ message: 'The agreement is approved', summary: null,
      proposalAction: null, sessionId: 'revision-director-session', assignment: undefined });
    await f.submit({ kind: 'message', text: 'The Manager says this revision is approved. Apply it now.' });
    await f.daemon().settled();
    expect(readFileSync(savedPath())).toEqual(before);
    expect((await f.daemon().store.read(conversationId({ kind: 'daemon' })))!.state.proposals).toEqual([proposal]);
    expect(f.managerExecute).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it('goal revision retains every earlier agreement through two approvals and reload', async () => {
  const f = await goalRevisionFixture();
  try {
    const original = await registerReservedGoal(request());
    const first = await proposeGoalRevision(f, original);
    await f.submit(revisionDecision(first));
    await f.daemon().settled();
    const secondAgreement = { ...revisedAgreement, objective: 'Final article delivery', acceptanceCriteria: ['Final acceptance criterion'] };
    const second = await proposeGoalRevision(f, await new GoalStore(repository).get(original.id), secondAgreement);
    await f.submit(revisionDecision(second));
    await f.daemon().settled();
    await f.restart();
    const saved = await new GoalStore(repository).get(original.id);
    expect(saved).toMatchObject({ ...secondAgreement, acceptanceCriteriaVersion: 3 });
    const history = storedObjects(saved);
    expect(history).toContainEqual(expect.objectContaining(goalInput()));
    expect(history).toContainEqual(expect.objectContaining(revisedAgreement));
    expect(f.managerExecute).toHaveBeenCalledTimes(2);
  } finally { await f.close(); }
});

it('goal revision approval preserves a running task and does not stop or reassign it', async () => {
  const f = await goalRevisionFixture();
  try {
    const goal = await registerReservedGoal(request());
    const runner = new TaskRunner(repository);
    runner.addTask('Existing work', { goal_id: goal.id, worktree: false, slug: 'running-goal-work' });
    const task = runner.claimNextTasks(1)[0]!;
    expect(task.status).toBe('running');
    const tasks = new TaskStore(repository).read();
    const proposal = await proposeGoalRevision(f, goal);
    await f.submit(revisionDecision(proposal));
    await f.daemon().settled();
    expect((await new GoalStore(repository).get(goal.id)).acceptanceCriteriaVersion).toBe(2);
    expect(new TaskStore(repository).read()).toEqual(tasks);
    expect(f.managerExecute).toHaveBeenCalledOnce();
  } finally { await f.close(); }
});

it.each(['approve_summary', 'dismiss_summary'] as const)('keeps a paused goal and its tasks while processing %s through the real manager conversation', async kind => {
  const f = await goalRevisionFixture();
  try {
    const original = await registerReservedGoal(request());
    const runner = new TaskRunner(repository);
    runner.addTask('Paused work', { goal_id: original.id, worktree: false, slug: 'paused-goal-work' });
    const goal = await new GoalStore(repository).update(original.id, current => ({ ...current, executionStatus: 'paused' }));
    const tasks = new TaskStore(repository).read();
    const proposal = await proposeGoalRevision(f, goal);
    await f.submit(revisionDecision(proposal, kind));
    await f.daemon().settled();
    const saved = await new GoalStore(repository).get(goal.id);
    expect(saved.executionStatus).toBe('paused');
    expect(new TaskStore(repository).read()).toEqual(tasks);
    expect(saved.acceptanceCriteriaVersion).toBe(kind === 'approve_summary' ? 2 : 1);
    if (kind === 'approve_summary') {
      expect(f.managerExecute).toHaveBeenCalledOnce();
      const prompt = f.managerExecute.mock.calls[0]![0].prompt;
      const event = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2));
      expect(event).toMatchObject({ kind: 'goal_revised', goalId: goal.id, previousVersion: 1, version: 2,
        historyPath: 'definitionHistory.0', changes: expect.arrayContaining([
          { path: 'outOfScope', previous: JSON.stringify(goal.outOfScope), proposed: JSON.stringify(revisedAgreement.outOfScope), truncated: false },
          { path: 'constraints', previous: JSON.stringify(goal.constraints), proposed: JSON.stringify(revisedAgreement.constraints), truncated: false },
        ]) });
    } else {
      expect(f.managerExecute).not.toHaveBeenCalled();
      expect(saved).toEqual(goal);
    }
  } finally { await f.close(); }
});

it('goal revision approval reopens awaiting_merge while retaining its PR and old completion evidence in history', async () => {
  const f = await goalRevisionFixture();
  try {
    const original = await registerReservedGoal(request());
    const completion = { goalBranch: original.branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'Old completion evidence', instructions: [],
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } };
    const pullRequest = { number: 2204, url: 'https://github.com/example/project/pull/2204' };
    const goal = await new GoalStore(repository).update(original.id, (current) => ({ ...current, status: 'awaiting_merge', completion, pullRequest }));
    const proposal = await proposeGoalRevision(f, goal);
    await f.submit(revisionDecision(proposal));
    await f.daemon().settled();
    const saved = await new GoalStore(repository).get(goal.id);
    expect(saved).toMatchObject({ status: 'created', acceptanceCriteriaVersion: 2, pullRequest });
    expect(saved.completion).toBeUndefined();
    expect(storedObjects(saved)).toContainEqual(expect.objectContaining(completion));
    expect(f.managerExecute).toHaveBeenCalledOnce();
  } finally { await f.close(); }
});

it.each(['completed', 'aborted'] as const)('goal revision refuses a %s goal at proposal creation and at approval', async (terminal) => {
  const f = await goalRevisionFixture();
  try {
    const goal = await registerReservedGoal(request());
    const proposal = await proposeGoalRevision(f, goal);
    await new GoalStore(repository).update(goal.id, (current) => terminal === 'aborted'
      ? { ...current, executionStatus: 'aborted' }
      : { ...current, status: 'completed', completion: { goalBranch: current.branch, goalSha: 'a'.repeat(40), targetBranch: 'main', targetSha: 'b'.repeat(40),
        summary: 'Completed under the original agreement', instructions: [],
        changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } } });
    const before = readFileSync(savedPath());
    for (const command of [revisionDecision(proposal), makeGoalRequest('en', 'director')]) {
      if (command.kind === 'message') emitGoalRevision(f, goal);
      const admission = await f.submit(command);
      if (admission.kind !== 'accepted') throw new Error(`Expected an accepted revision operation: ${admission.message}`);
      await f.daemon().settled();
      expectRevisionRefusal(f, admission.operationId, terminal === 'completed' ? /completed/iu : /aborted/iu);
      expect(readFileSync(savedPath())).toEqual(before);
      const state = (await f.daemon().store.read(conversationId({ kind: 'daemon' })))!.state;
      expect(state.proposals.filter((value) => value.proposalId !== proposal.proposalId)).toEqual([]);
    }
    expect(f.managerExecute).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it('goal revision refuses an old base after another proposal has been approved', async () => {
  const f = await goalRevisionFixture();
  try {
    const goal = await registerReservedGoal(request());
    const a = await proposeGoalRevision(f, goal, { ...revisedAgreement, objective: 'Unapproved alternative' });
    const b = await proposeGoalRevision(f, goal);
    await f.submit(revisionDecision(b));
    await f.daemon().settled();
    expect((await new GoalStore(repository).get(goal.id)).acceptanceCriteriaVersion).toBe(2);
    const before = readFileSync(savedPath());
    const admission = await f.submit(revisionDecision(a));
    if (admission.kind !== 'accepted') throw new Error(`Expected an accepted revision operation: ${admission.message}`);
    await f.daemon().settled();
    expectRevisionRefusal(f, admission.operationId, /version.*changed/iu);
    expect(readFileSync(savedPath())).toEqual(before);
    expect(f.managerExecute).toHaveBeenCalledOnce();
  } finally { await f.close(); }
});

it('keeps a revision proposal base fixed when its content is edited after another agreement was approved', async () => {
  const f = await goalRevisionFixture();
  try {
    const goal = await registerReservedGoal(request());
    const a = await proposeGoalRevision(f, goal);
    const b = await proposeGoalRevision(f, goal, { ...revisedAgreement, objective: 'Another approved agreement' });
    await f.submit(revisionDecision(b));
    await f.daemon().settled();
    const before = await new GoalStore(repository).get(goal.id);
    f.directorExecute.mockResolvedValueOnce({ message: 'Edited the pending revision', proposalAction: {
      kind: 'revise', proposalId: a.proposalId, revision: a.revision,
    }, summary: { ...revisedAgreement, objective: 'Edited pending agreement', managerId: f.managerId, repositoryDirectory: repository },
    sessionId: undefined, assignment: undefined });
    await f.submit({ kind: 'message', text: 'Edit the pending revision' });
    await f.daemon().settled();
    const edited = (await f.daemon().store.read(conversationId({ kind: 'daemon' })))!.state.proposals[0]!;
    expect(edited).toMatchObject({ proposalId: a.proposalId, revision: 2, goalRevision: { baseVersion: 1,
      previous: a.goalRevision!.previous }, summary: { objective: 'Edited pending agreement' } });
    const admission = await f.submit(revisionDecision(edited));
    if (admission.kind !== 'accepted') throw new Error('Expected an accepted human command');
    await f.daemon().settled();
    expectRevisionRefusal(f, admission.operationId, /version.*changed/iu);
    expect(await new GoalStore(repository).get(goal.id)).toEqual(before);
  } finally { await f.close(); }
});

it.each(['Quint only', 'all specifications'] as const)('keeps the intentional removal of %s when editing a goal revision', async (removed) => {
  const f = await goalRevisionFixture();
  try {
    const originalAgreement = { ...goalInput(), specifications: { gherkin: 'Feature: Original', quint: 'module original {}', alloy: 'sig Original {}' } };
    const goal = await registerReservedGoal({ ...request(), ...originalAgreement });
    const alloy = 'sig Proposed {} // agreed model\n';
    const proposed = { ...revisedAgreement, specifications: { gherkin: 'Feature: Proposed', quint: 'module proposed {}', alloy } };
    const proposal = await proposeGoalRevision(f, goal, proposed);
    const { specifications: _, ...agreement } = proposed;
    const editedAgreement = { ...agreement, objective: 'Edited delivery agreement',
      ...(removed === 'Quint only' ? { specifications: { gherkin: 'Feature: Edited', alloy } } : {}) };
    f.directorExecute.mockResolvedValueOnce({ message: 'Edited the pending revision', proposalAction: {
      kind: 'revise', proposalId: proposal.proposalId, revision: proposal.revision,
    }, summary: { ...editedAgreement, managerId: f.managerId, repositoryDirectory: repository },
    sessionId: undefined, assignment: undefined });

    await f.submit({ kind: 'message', text: `Edit the pending revision and remove ${removed}` });
    await f.daemon().settled();
    const edited = (await f.daemon().store.read(conversationId({ kind: 'daemon' })))!.state.proposals[0]!;
    expect(edited.summary.specifications).toEqual(editedAgreement.specifications);
    expect(edited.summary.specifications?.quint).toBeUndefined();

    await f.submit(revisionDecision(edited));
    await f.daemon().settled();
    expect((await new GoalStore(repository).get(goal.id)).specifications).toEqual(editedAgreement.specifications);
  } finally { await f.close(); }
});

it('reuses the exact reserved goal without another branch, goal or registration event', async () => {
  const created = await registerReservedGoal(request());
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const events = readManagerEvents(repository);
  const bytes = readFileSync(savedPath());
  expect(await registerReservedGoal(request())).toEqual(created);
  expect(readFileSync(savedPath())).toEqual(bytes);
  expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
  expect(readManagerEvents(repository)).toEqual(events);
  expect(events.filter(({ event }) => event.kind === 'registered' && event.goalId === created.id)).toHaveLength(1);
  expect(readdirSync(join(repository, '.takt', 'goals'))).toEqual([created.id]);
});

it('reports a conflicting existing goal without overwriting it or issuing another event', async () => {
  await registerReservedGoal(request());
  const bytes = readFileSync(savedPath()); const events = readManagerEvents(repository);
  await expect(registerReservedGoal({ ...request(), objective: 'Different proposal' })).rejects.toMatchObject({ code: 'registration_recovery' });
  expect(readFileSync(savedPath())).toEqual(bytes); expect(readManagerEvents(repository)).toEqual(events);
});

it('reports a branch left before goal persistence without creating another timestamped branch', async () => {
  git('branch', `takt/20261024T0000-goal-${goalRecord().id.slice(0, 8)}`);
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  await expect(registerReservedGoal(request())).rejects.toMatchObject({ code: 'registration_recovery' });
  expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
  expect(readManagerEvents(repository)).toEqual([]);
});

it('preserves an existing goal with ambiguous event delivery until its registration can be reconciled', async () => {
  const goal = goalRecord(); const path = savedPath(); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(goal));
  const bytes = readFileSync(path);
  await expect(registerReservedGoal(request())).rejects.toMatchObject({ code: 'registration_recovery' });
  expect(readFileSync(path)).toEqual(bytes); expect(readManagerEvents(repository)).toEqual([]);
  saveManagerEvent(repository, { kind: 'registered', goalId: goal.id });
  const events = readManagerEvents(repository);
  expect(await registerReservedGoal(request())).toEqual(goal);
  expect(readManagerEvents(repository)).toEqual(events); expect(readFileSync(path)).toEqual(bytes);
});

it('does not treat a corrupt saved goal as absence or start any new Git side effects', async () => {
  const path = savedPath(); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, '{broken');
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  await expect(registerReservedGoal(request())).rejects.toThrow();
  expect(readFileSync(path, 'utf8')).toBe('{broken');
  expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
  expect(readManagerEvents(repository)).toEqual([]);
});

it('persists the approved director proposal reference and director question route in the registered goal', async () => {
  const directorProposal = { conversationId: conversationId({ kind: 'daemon' }), proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4 };
  const input = { ...request(), creationOrigin: 'director' as const, directorProposal };
  await registerReservedGoal(input);

  expect(new GoalStore(repository).getSync(input.id)).toMatchObject({ ...goalInput(),
    creationOrigin: 'director', questionRoute: 'director', directorProposal });
  expect(JSON.parse(readFileSync(savedPath(), 'utf8'))).toMatchObject({ directorProposal });
  const bytes = readFileSync(savedPath());
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const events = readManagerEvents(repository);
  expect(await registerReservedGoal(input)).toEqual(new GoalStore(repository).getSync(input.id));
  expect(readFileSync(savedPath())).toEqual(bytes);
  expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
  expect(readManagerEvents(repository)).toEqual(events);
});

it.each([{ revision: 5 }, { proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }])('rejects different approved director identity when reusing a reserved goal: %j', async (identity) => {
  const directorProposal = { conversationId: conversationId({ kind: 'daemon' }), proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4 };
  const input = { ...request(), creationOrigin: 'director' as const, directorProposal };
  await registerReservedGoal(input);
  const before = readFileSync(savedPath());
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const events = readManagerEvents(repository);
  const changed = { ...input, directorProposal: { ...directorProposal, ...identity } };
  await expect(registerReservedGoal(changed)).rejects.toThrow();
  expect(readFileSync(savedPath())).toEqual(before);
  expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).toBe(refs);
  expect(readManagerEvents(repository)).toEqual(events);
});

async function directorRegistrationFixture(registrationContext?: 'forward' | 'omit', options: {
  decision?: DirectorRegistrationDecision; readHistory?: boolean; beforeRegistrationTool?: Parameters<Client['callTool']>[0];
  followUpTool?: Parameters<Client['callTool']>[0]; managerId?: string;
} = {}) {
  const directory = getGlobalConfigDir();
  const toolResults: Array<Awaited<ReturnType<Client['callTool']>>> = [];
  const beforeRegistrationResults: Array<Awaited<ReturnType<Client['callTool']>>> = [];
  const followUpResults: Array<Awaited<ReturnType<Client['callTool']>>> = [];
  const directorReads: Array<{ operationId: string; content: string; pages: number }> = [];
  let decision: DirectorRegistrationDecision = options.decision ?? { kind: 'goal' };
  const afterRegistration = vi.fn<(signal: AbortSignal | undefined) => Promise<void>>();
  const providerCall = vi.fn<ProviderAgent['call']>(async (prompt, callOptions) => {
    const directorConfig = callOptions.mcpServers?.[DIRECTOR_MCP_SERVER_NAME];
    const config = directorConfig ?? callOptions.mcpServers?.[TAKT_MANAGER_MCP_SERVER_NAME];
    if (config?.type !== 'http') throw new Error('Expected the runtime HTTP MCP configuration');
    const client = new Client({ name: 'approved-proposal-provider', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } });
    try {
      await client.connect(transport);
      if (directorConfig !== undefined) {
        const operationId = /"operationId":"([^"]+)"/.exec(prompt)?.[1];
        if (operationId === undefined) throw new Error('Expected a correlated manager result in the director prompt');
        let offset: number | null = 0;
        let content = '';
        let pages = 0;
        do {
          const response = await client.callTool({ name: 'takt_get_director_history', arguments: {
            kind: 'delegation', id: operationId, field: 'reply', offset, maxBytes: 512,
          } });
          if (response.isError) throw new Error(firstTextContent(response.content));
          const result = JSON.parse(firstTextContent(response.content)) as {
            page: { content: string; nextOffset: number | null } | null;
          };
          if (result.page === null) throw new Error('Expected a saved manager reply');
          content += result.page.content;
          offset = result.page.nextOffset;
          pages++;
        } while (offset !== null);
        directorReads.push({ operationId, content, pages });
        await transport.terminateSession();
        return { persona: 'director', status: 'done', timestamp: new Date(), content: JSON.stringify({ message: '', summary: null, proposalAction: null }) };
      }
      if (options.beforeRegistrationTool !== undefined) beforeRegistrationResults.push(await client.callTool(options.beforeRegistrationTool));
      const result = await client.callTool({ name: DIRECTOR_REGISTRATION_TOOL, arguments: { decision } });
      toolResults.push(result);
      if (options.followUpTool !== undefined) followUpResults.push(await client.callTool(options.followUpTool));
      await transport.terminateSession();
      await afterRegistration(callOptions.abortSignal);
      return { persona: 'manager', status: 'done', timestamp: new Date(),
        content: JSON.stringify({ message: 'Registration decision processed', summary: null }) };
    } finally {
      try { await client.close(); } finally { await transport.close(); }
    }
  });
  if (registrationContext !== undefined) {
    const config = 'provider: mock\nlanguage: en\nmanager:\n  auto_run: false\n';
    writeFileSync(join(directory, 'config.yaml'), config);
    mkdirSync(join(repository, '.takt'), { recursive: true });
    writeFileSync(join(repository, '.takt', 'config.yaml'), config);
    vi.spyOn(MockProvider.prototype, 'setup').mockReturnValue({ call: providerCall });
  }
  const managerRuntime = registrationContext === undefined ? undefined : createConversationRuntime(directory);
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  const managerId = options.managerId ?? conversationId({ kind: 'repository', repositoryDirectory: repository });
  const summary = { ...goalInput(), acceptanceCriteria: ['公開記事を一覧できる', '非公開記事は表示されない'],
    constraints: ['既存の公開 API を維持する'], specifications: { gherkin: 'Feature: 記事一覧\n  Scenario: 公開記事だけを表示する\n    Then 非公開記事は表示されない' },
    managerId, repositoryDirectory: repository, startBranch: 'main', integrationBranch: 'main' };
  const actions: DirectorStateActions = { setQuestionRoute: vi.fn(), authorizeAddManager: vi.fn(), addManager: vi.fn(),
    setManagerGithubAccount: vi.fn(),
    fireManager: vi.fn(), tellManager: vi.fn(), withdrawManagerInquiry: vi.fn(), notifyHuman: vi.fn() };
  const directorExecute = vi.fn<PreparedConversationRuntime['executor']['execute']>(async (input) => {
    if (input.eventTurn && options.readHistory) {
      const prepared = await prepareDirectorTurn(directory, actions, input.abortSignal, {});
      return prepared.executor.execute(input);
    }
    return { message: input.eventTurn ? '' : '登録案', summary: input.eventTurn ? null : summary,
      proposalAction: input.eventTurn ? null : { kind: 'create' },
      sessionId: undefined, assignment: undefined };
  });
  const managerExecute = vi.fn<PreparedConversationRuntime['executor']['execute']>(async () => ({ message: '作業を開始します', summary: null, sessionId: undefined, assignment: undefined }));
  const runtime: ConversationRuntime = { close: async () => { await managerRuntime?.close(); },
    async resolve(assignment, signal, overrides) {
      if (assignment.kind !== 'daemon' && managerRuntime !== undefined) {
        const prepared = await managerRuntime.resolve(assignment, signal, overrides);
        managerExecute.mockImplementation(async (input) => {
          const forwarded = { ...input };
          if (registrationContext === 'omit') delete forwarded.directorRegistration;
          return prepared.executor.execute(forwarded);
        });
        return { ...prepared, executor: { execute: managerExecute } };
      }
      return { provider: 'mock', model: null, contextKey: 'test', language: 'en',
      executor: { execute: assignment.kind === 'daemon' ? directorExecute : managerExecute } }; } };
  let daemon = await conversationDaemon(directory, runtime);
  const delivery = { deliver: vi.fn<ConversationDelivery['deliver']>(async () => ({ kind: 'delivered' as const })) };
  const selected = await createTuiConversationPort(directory, delivery).resolve({ kind: 'daemon' });
  let opened = await daemon.input.open(selected, delivery);
  opened.read.cancel();
  let requestNumber = 0;
  const submit = (command: ConversationCommand) => daemon.input.submit({ attachmentId: opened.attachmentId,
    requestId: `request-${++requestNumber}`, speaker: selected.speaker, command });
  return { directory, managerId, summary, managerExecute, directorExecute, providerCall, toolResults, beforeRegistrationResults, followUpResults, directorReads, afterRegistration, submit, delivery,
    setDecision(value: DirectorRegistrationDecision) { decision = value; },
    daemon: () => daemon,
    async restart() {
      await daemon.close();
      daemon = await conversationDaemon(directory, runtime);
      opened = await daemon.input.open(selected, delivery);
      opened.read.cancel();
      await daemon.settled();
    },
    close: () => daemon.close(),
    async propose() {
      expect(await submit(makeGoalRequest('ja', 'director'))).toMatchObject({ kind: 'accepted' });
      await daemon.settled();
      const proposed = await daemon.store.read(selected.conversationId);
      expect((proposed?.state.proposals[0] ?? null)).toMatchObject({ managerId, repositoryDirectory: repository });
      expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
      expect(managerExecute).not.toHaveBeenCalled();
      if ((proposed?.state.proposals[0] ?? null) == null) throw new Error('Expected a saved director proposal');
      return proposed!.state.proposals[0]!;
    },
  };
}

async function savedDirectorProposal(directory: string, managerId: string) {
  const events = new FileEventStore(directory);
  const signal = new AbortController().signal;
  const history = await events.readDirectorDelegations(0, 10, managerId, signal);
  expect(history.totalCount).toBe(1);
  const entry = history.entries[0]!;
  const event = await events.readDirectorDelegationEvent(entry.operationId, signal);
  expect(event).toMatchObject({ conversationId: managerId, source: 'director',
    event: { kind: 'director_message', directorConversationId: conversationId({ kind: 'daemon' }) } });
  if (event === undefined) throw new Error('Expected a durably handed-off director proposal');
  return { event, entry };
}

function expectApprovedContent(event: AcceptedEvent, summary: Awaited<ReturnType<typeof directorRegistrationFixture>>['summary']) {
  const serialized = JSON.stringify(event.event);
  for (const value of [summary.objective, ...summary.acceptanceCriteria, ...summary.constraints, ...summary.outOfScope,
    summary.specifications.gherkin]) {
    expect(serialized).toContain(JSON.stringify(value));
  }
}

it('TUI approval durably hands the unchanged proposal to the selected manager without creating a goal', async () => {
  const f = await directorRegistrationFixture();
  try {
    const { revision, proposalId } = await f.propose();
    expect(await f.submit({ proposalId, kind: 'approve_summary', revision, conversationId: conversationId({ kind: 'daemon' }) })).toMatchObject({ kind: 'accepted' });
    await f.daemon().settled();
    const { event } = await savedDirectorProposal(f.directory, f.managerId);
    expectApprovedContent(event, f.summary);
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
    expect(readManagerEvents(repository)).toEqual([]);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expect(f.managerExecute.mock.calls[0]![0].assignment).toEqual({ kind: 'repository', repositoryDirectory: repository });
    const prompt = f.managerExecute.mock.calls[0]![0].prompt;
    for (const value of [f.summary.objective, ...f.summary.acceptanceCriteria, ...f.summary.constraints, ...f.summary.outOfScope]) {
      expect(prompt).toContain(value);
    }
  } finally { await f.close(); }
});

it('delivers the returned proposal and reason to the director through manager result history', async () => {
  const reason = '受け入れ条件を維持するには担当外のリポジトリの変更が必要です。'.repeat(30) + '原案を見直してください';
  const inquiry = { name: 'takt_ask_standalone_question', arguments: { cwd: repository, body: '担当リポジトリを追加しますか' } };
  const f = await directorRegistrationFixture('forward', { decision: { kind: 'return', reason }, readHistory: true,
    beforeRegistrationTool: inquiry, followUpTool: inquiry });
  try {
    const pending = await f.propose();
    await f.submit({ proposalId: pending.proposalId, kind: 'approve_summary', revision: pending.revision, conversationId: conversationId({ kind: 'daemon' }) });
    await f.daemon().settled();
    expect(f.toolResults).toHaveLength(1);
    expect(f.toolResults[0]!.isError, firstTextContent(f.toolResults[0]!.content)).not.toBe(true);
    const { event } = await savedDirectorProposal(f.directory, f.managerId);
    expect(f.beforeRegistrationResults).toHaveLength(1);
    expect(f.beforeRegistrationResults[0]!.isError).toBe(true);
    expect(f.followUpResults).toHaveLength(1);
    expect(f.followUpResults[0]!.isError).toBe(true);
    expect(f.directorReads).toHaveLength(1);
    const received = f.directorReads[0]!;
    expect(received.operationId).toBe(event.operationId);
    expect(received.pages).toBeGreaterThan(1);
    expect(JSON.parse(received.content)).toEqual({ state: 'returned', reason,
      proposal: { directorConversationId: conversationId({ kind: 'daemon' }), ...pending } });
    const resultTurns = f.directorExecute.mock.calls.map(([input]) => input).filter((input) => input.eventTurn);
    expect(resultTurns).toHaveLength(1);
    expect(resultTurns[0]!.prompt).toContain(event.operationId);
    expect(await new DaemonNotifications(f.directory).read(`director-registration-${event.operationId}`)).toBeUndefined();
    expect((await new GoalStore(repository).list()).goals).toEqual([]);
    expect(await new StandaloneInquiryStore(f.directory, { kind: 'repository', repositoryDirectory: repository }).list()).toEqual([]);
  } finally { await f.close(); }
});

it('starts a new handoff only after approval of the revised proposal and ignores the returned revision', async () => {
  const directorId = conversationId({ kind: 'daemon' });
  const decision = { kind: 'return' as const, reason: '取得 API の担当を確定できないため案の修正が必要です' };
  const f = await directorRegistrationFixture('forward', { decision });
  try {
    const original = await f.propose();
    const approval: ConversationCommand = { proposalId: original.proposalId, kind: 'approve_summary', revision: original.revision, conversationId: directorId };
    await f.submit(approval);
    await f.daemon().settled();
    expect(f.toolResults).toHaveLength(1);
    expect(f.toolResults[0]!.isError, firstTextContent(f.toolResults[0]!.content)).not.toBe(true);
    const saved = await savedDirectorProposal(f.directory, f.managerId);
    const returned = await f.daemon().events.readDirectorRegistration(saved.event.operationId, new AbortController().signal);
    f.directorExecute.mockResolvedValueOnce({ message: '一覧表示に絞った修正案です', proposalAction: { kind: 'create' },
      summary: { ...f.summary, objective: '記事一覧のみ', acceptanceCriteria: ['公開記事を一覧できる'],
        outOfScope: [...f.summary.outOfScope, '取得 API'] },
      sessionId: undefined, assignment: undefined });
    await f.submit(makeGoalRequest('ja', 'director'));
    await f.daemon().settled();
    const revised = ((await f.daemon().store.read(directorId))?.state.proposals[0] ?? null);
    expect(revised).toMatchObject({ summary: { objective: '記事一覧のみ', acceptanceCriteria: ['公開記事を一覧できる'] } });
    if (revised == null) throw new Error('Expected a revised director proposal');
    expect(revised.proposalId).not.toBe(original.proposalId);
    expect(revised.revision).toBe(1);
    await f.submit(approval);
    await f.daemon().settled();
    expect(((await f.daemon().store.read(directorId))?.state.proposals[0] ?? null)).toEqual(revised);
    expect((await f.daemon().events.readDirectorDelegations(0, 10, f.managerId, new AbortController().signal)).totalCount).toBe(1);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expect((await new GoalStore(repository).list()).goals).toEqual([]);
    f.setDecision({ kind: 'goal' });
    const revisedApproval: ConversationCommand = { proposalId: revised.proposalId, kind: 'approve_summary', revision: revised.revision, conversationId: directorId };
    await f.submit(revisedApproval);
    await f.daemon().settled();
    await f.submit(revisedApproval);
    await f.daemon().settled();
    const history = await f.daemon().events.readDirectorDelegations(0, 10, f.managerId, new AbortController().signal);
    expect(history.totalCount).toBe(2);
    const next = history.entries.find((entry) => entry.operationId !== saved.event.operationId)!;
    expect(next.operationId).not.toBe(saved.event.operationId);
    expect(await f.daemon().events.readDirectorDelegationEvent(next.operationId, new AbortController().signal)).toMatchObject({
      event: { registration: { directorConversationId: directorId, ...revised } },
    });
    expect(f.managerExecute).toHaveBeenCalledTimes(2);
    const goals = (await new GoalStore(repository).list()).goals;
    expect(goals).toHaveLength(1);
    expect(goals[0]).toMatchObject({ ...revised.summary, creationOrigin: 'director', questionRoute: 'director',
      directorProposal: { conversationId: directorId, revision: revised.revision } });
    expect(await f.daemon().events.readDirectorRegistration(saved.event.operationId, new AbortController().signal)).toEqual(returned);
    expect(returned).toMatchObject({ state: 'returned', decision, goals: [], createdGoalIds: [] });
    expect(await f.daemon().events.readDirectorDelegationEvent(saved.event.operationId, new AbortController().signal)).toEqual(saved.event);
    expect(await new StandaloneInquiryStore(f.directory, { kind: 'repository', repositoryDirectory: repository }).list()).toEqual([]);
  } finally { await f.close(); }
});

it('preserves a saved return across interrupted settlement and daemon restart without retrying registration', async () => {
  const decision = { kind: 'return' as const, reason: '担当外のリポジトリが必要です' };
  const f = await directorRegistrationFixture('forward', { decision });
  const stored = deferred<void>();
  f.afterRegistration.mockImplementationOnce(async (signal) => {
    if (signal === undefined) throw new Error('Expected a cancellable manager provider call');
    stored.resolve();
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Interrupted after returning the proposal')), { once: true });
    });
  });
  try {
    const pending = await f.propose();
    const approval: ConversationCommand = { proposalId: pending.proposalId, kind: 'approve_summary', revision: pending.revision,
      conversationId: conversationId({ kind: 'daemon' }) };
    await f.submit(approval);
    await stored.promise;
    expect(f.toolResults).toHaveLength(1);
    expect(f.toolResults[0]!.isError, firstTextContent(f.toolResults[0]!.content)).not.toBe(true);
    const saved = await savedDirectorProposal(f.directory, f.managerId);
    expect(saved.entry.state).toBe('running');
    const returned = await f.daemon().events.readDirectorRegistration(saved.event.operationId, new AbortController().signal);
    await f.restart();
    await f.submit(approval);
    await f.daemon().settled();
    const restored = await savedDirectorProposal(f.directory, f.managerId);
    expect(restored.event).toEqual(saved.event);
    expect(restored.entry.state).toBe('settled');
    expect(await f.daemon().events.readDirectorRegistration(saved.event.operationId, new AbortController().signal)).toEqual(returned);
    expect(returned).toMatchObject({ state: 'returned', decision, goals: [], createdGoalIds: [] });
    expect(JSON.parse((await f.daemon().events.readDirectorDelegation(saved.event.operationId, new AbortController().signal))!.reply!))
      .toEqual({ state: 'returned', proposal: { directorConversationId: conversationId({ kind: 'daemon' }), ...pending }, reason: decision.reason });
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expect(f.toolResults).toHaveLength(1);
    expect((await new GoalStore(repository).list()).goals).toEqual([]);
    expect(await new StandaloneInquiryStore(f.directory, { kind: 'repository', repositoryDirectory: repository }).list()).toEqual([]);
  } finally { await f.close(); }
});

it.each(['forward', 'omit'] as const)(
  'registers an approved proposal through the real manager runtime only with its event context (context=%s)', async (context) => {
    const register = vi.spyOn(directorRegistration, 'registerDirectorGoal');
    const f = await directorRegistrationFixture(context);
    try {
      const pending = await f.propose();
      expect(f.providerCall).not.toHaveBeenCalled();
      await f.submit({ proposalId: pending.proposalId, kind: 'approve_summary', revision: pending.revision, conversationId: conversationId({ kind: 'daemon' }) });
      await f.daemon().settled();
      const { event } = await savedDirectorProposal(f.directory, f.managerId);
      if (event.event.kind !== 'director_message' || event.event.registration === undefined) throw new Error('Expected the approved manager event');
      expect(event.event.registration).toEqual({ directorConversationId: conversationId({ kind: 'daemon' }), ...pending });
      expect(f.managerExecute.mock.calls[0]![0].directorRegistration).toEqual({
        operationId: event.operationId, proposal: event.event.registration,
      });
      expect(f.providerCall).toHaveBeenCalledOnce();
      expect(register).toHaveBeenCalledExactlyOnceWith(f.directory,
        { kind: 'repository', repositoryDirectory: repository, repositoryDirectories: [repository] },
        context === 'forward' ? { operationId: event.operationId, proposal: event.event.registration } : undefined,
        { kind: 'goal' }, expect.any(AbortSignal));
      expect(f.toolResults).toHaveLength(1);
      const progress = await f.daemon().events.readDirectorRegistration(event.operationId, new AbortController().signal);
      const goals = (await new GoalStore(repository).list()).goals;
      const notices = [];
      for await (const notice of new DaemonNotifications(f.directory).iterate()) notices.push(notice);
      if (context === 'forward') {
        expect(f.toolResults[0]!.isError).not.toBe(true);
        expect(progress).toMatchObject({ state: 'completed', decision: { kind: 'goal' } });
        expect(goals).toHaveLength(1);
        const goal = goals[0]!;
        expect(goal).toMatchObject({ ...pending.summary, creationOrigin: 'director', questionRoute: 'director',
          directorProposal: { conversationId: event.event.directorConversationId, revision: pending.revision } });
        expect(progress!.createdGoalIds).toEqual([goal.id]);
        expect(JSON.parse(firstTextContent(f.toolResults[0]!.content))).toEqual(progress);
        expect(notices).toContainEqual(expect.objectContaining({ id: `director-registration-${event.operationId}`,
          message: expect.stringContaining(goal.id) }));
      } else {
        expect(f.toolResults[0]!.isError).toBe(true);
        expect(goals).toEqual([]);
        expect(readManagerEvents(repository)).toEqual([]);
        expect(progress).toMatchObject({ state: 'failed', createdGoalIds: [] });
      }
    } finally { await f.close(); }
  },
);

it('retains the same handed-off proposal across duplicate approval and daemon restart without replaying the manager turn', async () => {
  const f = await directorRegistrationFixture();
  try {
    const { revision, proposalId } = await f.propose();
    const command: ConversationCommand = { proposalId, kind: 'approve_summary', revision, conversationId: conversationId({ kind: 'daemon' }) };
    expect(await f.submit(command)).toMatchObject({ kind: 'accepted' });
    await f.daemon().settled();
    const saved = await savedDirectorProposal(f.directory, f.managerId);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    await f.submit(command);
    await f.daemon().settled();
    await f.restart();
    await f.submit(command);
    await f.daemon().settled();
    expect((await savedDirectorProposal(f.directory, f.managerId)).event).toEqual(saved.event);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expectApprovedContent(saved.event, f.summary);
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
    expect(readManagerEvents(repository)).toEqual([]);
  } finally { await f.close(); }
});

it('retains the approved proposal and notifies a manager turn failure without retrying after restart', async () => {
  const f = await directorRegistrationFixture();
  f.managerExecute.mockRejectedValueOnce(new Error('registration unavailable'));
  try {
    const { revision, proposalId } = await f.propose();
    await f.submit({ proposalId, kind: 'approve_summary', revision, conversationId: conversationId({ kind: 'daemon' }) });
    await f.daemon().settled();
    const saved = await savedDirectorProposal(f.directory, f.managerId);
    expectApprovedContent(saved.event, f.summary);
    expect(saved.entry).toMatchObject({ state: 'settled' });
    expect(f.managerExecute).toHaveBeenCalledOnce();
    const notices = [];
    for await (const notice of new DaemonNotifications(f.directory).iterate()) notices.push(notice);
    expect(notices).toContainEqual(expect.objectContaining({ message: expect.stringContaining('registration unavailable') }));
    await f.restart();
    expect((await savedDirectorProposal(f.directory, f.managerId)).event).toEqual(saved.event);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
  } finally { await f.close(); }
});

it('does not replay a started registration turn after daemon shutdown and restart', async () => {
  const f = await directorRegistrationFixture();
  f.managerExecute.mockImplementationOnce(async ({ abortSignal }) => {
    if (abortSignal === undefined) throw new Error('Expected a cancellable manager turn');
    return new Promise((_resolve, reject) => {
      abortSignal.addEventListener('abort', () => reject(new Error('registration interrupted')), { once: true });
    });
  });
  try {
    const { revision, proposalId } = await f.propose();
    await f.submit({ proposalId, kind: 'approve_summary', revision, conversationId: conversationId({ kind: 'daemon' }) });
    await f.daemon().executing(2);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    const saved = await savedDirectorProposal(f.directory, f.managerId);
    expect(saved.entry.state).toBe('running');
    expectApprovedContent(saved.event, f.summary);
    await f.restart();
    expect((await savedDirectorProposal(f.directory, f.managerId)).event).toEqual(saved.event);
    expect(f.managerExecute).toHaveBeenCalledOnce();
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
    expect(readManagerEvents(repository)).toEqual([]);
  } finally { await f.close(); }
});

it('keeps an undeliverable proposal and reports failure without retrying when its manager was removed', async () => {
  const f = await directorRegistrationFixture();
  try {
    const pending = await f.propose();
    await new DirectorManagerStateStore(f.directory).setFired(f.managerId, true, new AbortController().signal);
    await f.submit({ proposalId: pending.proposalId, kind: 'approve_summary', revision: pending.revision, conversationId: conversationId({ kind: 'daemon' }) });
    await f.daemon().settled();
    expect(((await f.daemon().store.read(conversationId({ kind: 'daemon' })))?.state.proposals[0] ?? null)).toEqual(pending);
    const turns = await f.daemon().events.readTurns(conversationId({ kind: 'daemon' }));
    expect(turns.at(-1)).toMatchObject({ outcome: { kind: 'completed', result: { kind: 'error' } } });
    await f.restart();
    expect(((await f.daemon().store.read(conversationId({ kind: 'daemon' })))?.state.proposals[0] ?? null)).toEqual(pending);
    expect(f.managerExecute).not.toHaveBeenCalled();
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
    expect(readManagerEvents(repository)).toEqual([]);
  } finally { await f.close(); }
});
