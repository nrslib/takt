import { randomUUID } from 'node:crypto';
import { recoverDirectorRegistration } from '../manager/directorGoalRegistrationRecovery.js';
import { getLabel } from '../../shared/i18n/index.js';
import { DaemonEpicFiles } from '../../infra/daemon/epicFiles.js';
import { epicEventId, epicEvents } from './epicEvents.js';
import { join } from 'node:path';
import { isDirectorDelegation } from '../../core/daemon/managerResult.js';
import { eventGoalReference, type TurnEvent } from '../../core/daemon/events.js';
import { DaemonPersistedFiles } from '../../infra/daemon/persistedFiles.js';
import { globalDaemonConfiguration, readDaemonConfiguration } from './configuration.js';
import type { ConversationSnapshotRequest, ConversationTurn, ConversationTurns, ConversationOwner, EventRestoreProgress, TrackSlackPost } from '../../core/daemon/ports.js';
import { conversationMessage, transcriptResultOf, usesProposalResultForTranscript, type ConversationSnapshot, type TurnIdentity, type TurnResult, type TurnStart } from '../../core/daemon/messages.js';
import { ConversationStateStore } from '../../infra/daemon/conversationStateStore.js';
import { DaemonDisplayFiles } from '../../infra/daemon/displayFiles.js';
import { DaemonNotifications, managerResultNotificationId, type NotificationHistoryProjection } from '../../infra/daemon/notifications.js';
import { readForSettlement } from '../../infra/daemon/io.js';
import { conversationId } from '../../infra/conversations/identity.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import type { ConversationState, OutputVersion, PortOutput, SnapshotItem } from '../manager/conversationPort.js';
import { conversationProjection, directorProjection } from './conversationProjection.js';
import { CLEAR_COMMAND } from '../manager/conversationCommands.js';
import { DaemonRouting } from './routing.js';
import type { ConversationProgress } from '../../shared/types/conversation-activity.js';
import { ToolTurn } from './toolTurn.js';
import type { ToolActivityEntry, ToolActivityTurnState } from '../../shared/tool-activity/types.js';
import { currentIpcTiming, type IpcRequestTiming } from '../../shared/utils/ipc-request-timing.js';
import { directorNoticeAttribution, directorReportFromNotice, directorReportOperationId, hasDirectorReportText } from '../director/notificationDisplay.js';
import { hasPreparedGoalPrNoticeHeading, isPreparedGoalPrNotice, recentPreparedGoalPrNotices } from './preparedGoalPrNotice.js';
import { transcriptResultText } from '../manager/conversationTranscript.js';
import type { WebConversationHistory } from '../../shared/conversations/history.js';
import { formatUnconfirmedIssue } from '../manager/registrationIssueOutcome.js';

function proposalNoticeId(operationId: string): string { return `proposal-${operationId}`; }

async function webTurnItems(turn: ConversationTurn, includeResult: boolean, hasReport: (operationId: string) => Promise<boolean>): Promise<SnapshotItem[]> {
  const items: SnapshotItem[] = [];
  const { operationId, acceptedSequence, message, pending, outcome, goalProposalRequest, proposalImages } = turn;
  if (message !== undefined || goalProposalRequest !== undefined) {
    items.push({ kind: 'user_message', operationId, acceptedSequence, message: message ?? '', pending, goalProposalRequest, proposalImages });
  }
  if (includeResult && outcome !== undefined && outcome.kind !== 'deferred') {
    const result = transcriptResultOf(outcome);
    if (transcriptResultText(result) !== '' || await hasReport(operationId)) {
      items.push({ kind: 'turn_result', operationId, acceptedSequence, result });
    }
  }
  return items;
}

function hasVisibleHumanMessage(event: TurnEvent): boolean {
  return conversationMessage(event) !== undefined || event.kind === 'human_command'
    && event.command.kind === 'message' && event.command.goalProposalRequest !== undefined;
}

function runningTurnState(turn: TurnIdentity, event: TurnEvent): RunningTurn['state'] {
  const state = { operationId: turn.operationId, generation: turn.generation, startedAt: Date.now() };
  if (event.kind === 'human_command' && event.command.kind === 'verify_summary_quint') {
    const { proposalId, revision } = event.command;
    return { ...state, kind: event.command.kind, verification: { proposalId, revision } };
  }
  return { ...state, kind: 'turn' };
}

interface RunningTurn {
  readonly state: NonNullable<ConversationState['running']> & { generation: number };
  readonly hasMessage: boolean;
  tools?: ToolTurn;
}

type ConversationOutputDelivery = (
  id: string, output: PortOutput, version: OutputVersion, signal?: AbortSignal, trackSlackPost?: TrackSlackPost,
) => Promise<void>;
type WebHistoryNotice = { kind: 'prepared'; id: string; recordedAt: string } | { kind: 'report'; id: string; operationId: string };
const directorId = conversationId({ kind: 'daemon' });

export class DaemonConversations implements ConversationOwner {
  private readonly webNotices: NotificationHistoryProjection<WebHistoryNotice>;
  private readonly displayFiles = new DaemonDisplayFiles();
  private readonly sequences = new Map<string, number>();
  private readonly deliveries = new Set<Promise<void>>();
  private readonly interrupted = new Set<string>();
  private readonly running = new Map<string, RunningTurn>();
  private readonly operations = new Map<string, Promise<void>>();
  private readonly pendingToolWrites = new Map<string, Array<{ turn: TurnIdentity; entry: ToolActivityEntry }>>();

  constructor(readonly store: ConversationStateStore, readonly routing: DaemonRouting,
    readonly notifications: DaemonNotifications,
    private readonly deliver: ConversationOutputDelivery,
    private readonly onError: (error: unknown) => void,
    private readonly turns: ConversationTurns,
    private readonly deliverDirectorResultNotifications?: (result: TurnResult, trackSlackPost?: TrackSlackPost) => Promise<void>) {
    this.webNotices = notifications.createHistoryProjection<WebHistoryNotice>((saved, recordedAt) => {
      if ((saved.conversationId ?? directorId) !== directorId) return undefined;
      if (isPreparedGoalPrNotice(saved.id) && hasPreparedGoalPrNoticeHeading(saved.message)) {
        return { kind: 'prepared', id: saved.id, recordedAt };
      }
      const operationId = directorReportOperationId(saved);
      return operationId === undefined ? undefined : { kind: 'report', id: saved.id, operationId };
    });
  }

  async ensure(assignment: ConversationAssignment, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const id = conversationId(assignment);
    if (await this.store.read(id) !== undefined) return;
    await this.store.create({ schemaVersion: 2, id, agent: assignment.kind === 'daemon' ? 'director' : 'manager', assignment,
      counterpart: { namespace: 'local', id: 'operator' }, lastSpeaker: null, provider: 'claude-sdk', model: null, sessionId: null,
      bindings: [], revision: 0, proposals: [], approvals: [], running: null }, signal);
  }

  private version(id: string, revision: number, operationId: string | null): OutputVersion {
    const stateSequence = (this.sequences.get(id) ?? 0) + 1;
    this.sequences.set(id, stateSequence);
    return { revision, stateSequence, operationId };
  }

  private ordered<T>(id: string, action: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(id) ?? Promise.resolve();
    const result = previous.then(action);
    // 失敗は呼出側へ返す。後続の読取・保存は失敗した操作の終了後にも実行できる。
    const completed = result.then(() => {}, () => {});
    this.operations.set(id, completed);
    void completed.then(() => {
      if (this.operations.get(id) === completed) this.operations.delete(id);
    });
    return result;
  }

  send(...args: Parameters<ConversationOutputDelivery>): Promise<void> {
    const pending = this.deliver(...args);
    this.deliveries.add(pending);
    return pending.then(() => { this.deliveries.delete(pending); }, (error: unknown) => {
      this.deliveries.delete(pending); this.onError(error);
    });
  }

  /** 送る read は配送の合図で、port は使わない。受け手ごとの読取は port が dispatcher を通して行う（main と同じ）。 */
  refresh(id: string): Promise<void> {
    return this.ordered(id, async () => {
      const read = await this.captureSnapshot(id, false);
      void this.send(id, { kind: 'snapshot', read }, read);
    });
  }

  notification(id: string, notice: Parameters<DaemonNotifications['save']>[0], signal: AbortSignal, duplicate?: 'match_content', recordProgress?: EventRestoreProgress): Promise<boolean> {
    return this.ordered(id, () => this.saveAndEnqueueNotice(notice, signal, async (pending) => {
      const current = await readForSettlement(() => this.store.read(id));
      // director の通知は、会話が初めて開かれるより先に保存されることもある。
      return () => {
        void this.send(id, { kind: 'notice', id: pending.id, message: pending.message, directorNotice: directorNoticeAttribution(pending) },
          this.version(id, current?.state.revision ?? 0, pending.turnOperationId ?? null));
      };
    }, duplicate, recordProgress));
  }

  /** Called inside the recipient's ordered operation. */
  private async saveAndEnqueueNotice(notice: Parameters<DaemonNotifications['save']>[0], signal: AbortSignal,
    prepare: Parameters<DaemonNotifications['enqueue']>[2],
    duplicate?: 'match_content', recordProgress?: EventRestoreProgress): Promise<boolean> {
    const saved = await this.notifications.save(notice, signal, duplicate, 'notice');
    await recordProgress?.();
    await this.notifications.enqueue(notice, signal, prepare);
    return saved;
  }

  begin(turn: TurnIdentity, event: TurnEvent): Promise<void> {
    return this.ordered(turn.conversationId, async () => {
      this.running.set(turn.conversationId, { state: runningTurnState(turn, event), hasMessage: hasVisibleHumanMessage(event) });
    });
  }

  async started(input: TurnStart): Promise<void> {
    await this.ordered(input.turn.conversationId, async () => {
      const { event, turn, state } = input;
      const running = runningTurnState(turn, event.event);
      this.running.set(turn.conversationId, { state: running, hasMessage: hasVisibleHumanMessage(event.event) });
      this.interrupted.delete(turn.conversationId);
      if (event.event.kind === 'human_command' && event.event.command.kind === 'message') {
        const { text, display, goalProposalRequest } = event.event.command;
        const { proposalImages } = event;
        if (display !== false || goalProposalRequest !== undefined) {
          void this.send(turn.conversationId, { kind: 'user_message', operationId: turn.operationId, message: display === false ? '' : text,
            ...(goalProposalRequest === undefined ? {} : { goalProposalRequest, ...(proposalImages === undefined ? {} : { proposalImages }) }) },
          this.version(turn.conversationId, state.revision, turn.operationId));
        }
      }
      void this.send(turn.conversationId, { kind: 'running', state: { conversationId: turn.conversationId, assignment: state.assignment,
        revision: state.revision, proposals: state.proposals, approvals: state.approvals, interrupted: false, running } },
        this.version(turn.conversationId, state.revision, turn.operationId));
    });
  }

  async apply(result: TurnResult, trackSlackPost?: TrackSlackPost): Promise<void> {
    await this.ordered(result.conversationId, () => this.store.apply(result));
    // Finish the fallible notification writes before queuing the terminal output.
    await this.notifyDirectorOfTurn(result);
    const { current, delivery } = await this.ordered(result.conversationId, async () => {
      const current = await readForSettlement(() => this.store.read(result.conversationId));
      if (current === undefined) throw new Error('Missing result conversation');
      const event = result.event.event;
      if (event.kind === 'epic_verification_result' || event.kind === 'epic_completed') {
        const assignment = current.state.assignment;
        if (assignment.kind !== 'workspace' || assignment.workspaceId !== event.workspaceId
          || !await readForSettlement(() => this.routing.permits(assignment, result.conversationId))) throw new Error('Epic event outside assignment');
        const epic = await readForSettlement(() => new DaemonEpicFiles(this.routing.directory).get(event.workspaceId, event.epicId));
        const id = epicEventId(event);
        if (result.outcome.kind === 'completed' && epicEvents(epic).some((candidate) => candidate.eventId === id)) {
          const run = epic.verificationRuns.find((entry) => entry.id === event.runId)!;
          await this.notifications.save({ id, conversationId: result.conversationId,
            message: `Epic ${epic.id} revision ${event.revision}: ${event.kind === 'epic_completed' ? 'completed' : `verification ${run.result!.outcome}`} (${event.runId})` }, new AbortController().signal);
        }
      }
      const outcome = result.outcome;
      if (current.state.assignment.kind === 'daemon' && outcome.kind === 'completed' && outcome.proposalEvent !== undefined) {
        const notice = { id: proposalNoticeId(result.operationId), conversationId: result.conversationId,
          turnOperationId: result.operationId, message: outcome.proposalEvent.message,
          proposalEvent: { proposals: outcome.proposalEvent.proposals } };
        const signal = new AbortController().signal;
        if (usesProposalResultForTranscript(outcome)) await this.notifications.save(notice, signal, undefined, 'history');
        else {
          await this.saveAndEnqueueNotice(notice, signal, (pending) => () => {
            void this.send(result.conversationId, { kind: 'notice', id: pending.id, message: pending.message },
              this.version(result.conversationId, current.state.revision, result.operationId));
          });
        }
      }
      this.running.delete(result.conversationId);
      if (outcome.kind === 'interrupted') this.interrupted.add(result.conversationId);
      else this.interrupted.delete(result.conversationId);
      void this.send(result.conversationId, { kind: 'pending', state: { conversationId: result.conversationId, assignment: current.state.assignment,
        revision: current.state.revision, proposals: current.state.proposals, approvals: current.state.approvals, running: null,
        interrupted: outcome.kind === 'interrupted' } }, this.version(result.conversationId, current.state.revision, result.operationId));
      const delivery = event.kind === 'manager_result' ? undefined : this.sendResult(result, current.state.revision, trackSlackPost);
      return { current, delivery };
    });
    if (delivery !== undefined && current.state.assignment.kind === 'daemon' && this.deliverDirectorResultNotifications !== undefined) {
      await delivery;
    }
    if (result.outcome.kind === 'failed' && current.state.assignment.kind !== 'daemon') {
      try {
        const reference = eventGoalReference(result.event.event);
        if (reference?.goalId !== undefined && reference.goalId !== null) {
          const assignment = await this.routing.display(current.state.assignment);
          if (!assignment.repositoryDirectories.includes(reference.repositoryDirectory)) throw new Error('Failed turn goal is outside assignment');
          const global = await globalDaemonConfiguration(this.routing.directory);
          const project = await readDaemonConfiguration(join(reference.repositoryDirectory, '.takt', 'config.yaml'));
          if (project.manager?.notifications?.blocked ?? global.manager?.notifications?.blocked ?? true) {
            await new DaemonPersistedFiles(this.routing.directory).saveTurnFailure(reference.repositoryDirectory, reference.goalId,
              result.operationId, result.outcome.message, project.language ?? global.language ?? 'en');
          }
        }
      } catch (error) { this.onError(error); }
    }
  }

  private async notifyDirectorOfTurn(result: TurnResult): Promise<void> {
    const { outcome, event: { event } } = result;
    if (outcome.kind === 'deferred' || event.kind !== 'director_message') return;
    const { registration } = event;
    if (registration !== undefined) {
      const reason = outcome.kind === 'failed' ? outcome.message : outcome.kind === 'interrupted' ? 'Registration interrupted'
        : outcome.result.kind === 'error' ? outcome.result.message : 'Manager finished without registering or returning the proposal';
      const progress = await recoverDirectorRegistration(this.routing.directory,
        { operationId: result.operationId, proposal: registration }, reason, new AbortController().signal);
      if (progress.state !== 'returned') {
        const ids = [...progress.createdGoalIds, ...(progress.epicId === undefined ? [] : [progress.epicId])].join(', ');
        const language = (await readForSettlement(() => globalDaemonConfiguration(this.routing.directory))).language ?? 'en';
        const failureReason = progress.registrationIssue?.state === 'started'
          ? formatUnconfirmedIssue(progress.registrationIssue, language) : progress.error ?? reason;
        const message = progress.state === 'failed'
          ? getLabel('director.registrationFailed', language, { reason: failureReason, ids })
          : getLabel('director.registrationCompleted', language, { kind: progress.decision?.kind === 'epic' ? 'Epic' : 'Goal', ids });
        const issue = progress.registrationIssue?.state === 'created'
          ? '\n' + getLabel('manager.trackingIssue', language, { url: progress.registrationIssue.issue.url }) : '';
        await this.notification(registration.directorConversationId,
          { id: `director-registration-${result.operationId}`, message: message + issue }, new AbortController().signal);
      }
    }
    if (!isDirectorDelegation(result.event)) await this.notifyResult(result);
  }

  private sendResult(result: TurnResult, revision: number, trackSlackPost?: TrackSlackPost): Promise<void> | undefined {
    if (result.outcome.kind === 'deferred') return undefined;
    const reopenProposal = result.outcome.kind === 'completed' ? result.outcome.proposalEvent?.reopenProposal : undefined;
    const options: [signal?: AbortSignal, trackSlackPost?: TrackSlackPost] = trackSlackPost === undefined ? [] : [undefined, trackSlackPost];
    return this.send(result.conversationId, { kind: 'result', operationId: result.operationId,
      result: transcriptResultOf(result.outcome),
      ...(reopenProposal === undefined ? {} : { reopenProposal }),
    }, this.version(result.conversationId, revision, result.operationId), ...options);
  }

  async deliverTurnNotifications(result: TurnResult, trackSlackPost?: TrackSlackPost): Promise<void> {
    if (result.conversationId === conversationId({ kind: 'daemon' }) && result.outcome.kind !== 'deferred') {
      await this.deliverDirectorResultNotifications?.(result, trackSlackPost);
    }
  }

  async publishSettledResult(result: TurnResult): Promise<void> {
    const { delivery } = await this.ordered(result.conversationId, async () => {
      const current = await readForSettlement(() => this.store.read(result.conversationId));
      if (current === undefined) throw new Error('Missing result conversation');
      return { delivery: this.sendResult(result, current.state.revision) };
    });
    await delivery;
  }

  async notifyResult(result: TurnResult, recordProgress?: EventRestoreProgress): Promise<void> {
    const outcome = result.outcome;
    const message = outcome.kind === 'completed' && 'message' in outcome.result ? outcome.result.message
      : outcome.kind === 'failed' ? outcome.message : outcome.kind === 'interrupted' ? 'Manager turn interrupted' : 'Manager operation completed';
    const id = managerResultNotificationId(result.operationId);
    await this.notification(conversationId({ kind: 'daemon' }), { id,
      message: `${result.conversationId} (${result.operationId}): ${message}` }, new AbortController().signal, undefined, recordProgress);
  }

  async progress(turn: TurnIdentity, message: ConversationProgress, signal: AbortSignal): Promise<void> {
    const { delivery } = await this.ordered(turn.conversationId, async () => {
      const running = this.running.get(turn.conversationId);
      if (signal.aborted || running?.state.operationId !== turn.operationId || running.state.generation !== turn.generation) return { delivery: Promise.resolve() };
      let outputs: PortOutput[];
      if (typeof message !== 'string' && message.kind === 'tool_event') {
        running.tools ??= new ToolTurn(turn);
        outputs = running.tools.apply(message);
        for (const output of outputs) {
          if (output.kind === 'tool_completed') {
            await this.appendCompletedTool(turn, output.entry);
          }
        }
      } else if (typeof message !== 'string' && message.kind === 'turn_text') {
        outputs = [{ ...message, operationId: turn.operationId, generation: turn.generation }];
      } else {
        running.tools ??= new ToolTurn(turn);
        outputs = [typeof message === 'string' ? { kind: 'progress', operationId: turn.operationId, message }
          : { kind: 'activity', operationId: turn.operationId, generation: turn.generation, activity: running.tools.maskActivity(message) }];
      }
      const current = await this.store.read(turn.conversationId);
      if (current === undefined) throw new Error('Missing progress conversation');
      // FIFO への投入は同じ区間内で呼ぶ。TUI の配送応答はソケット書込を待たない。
      const delivery = Promise.all(outputs.map((output) => this.deliver(turn.conversationId, output,
        this.version(turn.conversationId, current.state.revision, turn.operationId), signal))).then(() => {});
      return { delivery };
    });
    await delivery;
  }

  async inquiry(notice: import('../../core/daemon/messages.js').InquiryNotice): Promise<void> {
    if (notice.conversationId === conversationId({ kind: 'daemon' })) await this.ensure({ kind: 'daemon' });
    const { delivery } = await this.ordered(notice.conversationId, async () => {
      const current = await this.store.read(notice.conversationId);
      if (current === undefined) throw new Error('Missing inquiry conversation');
      const outputs: Array<{ output: PortOutput; version: OutputVersion }> = [{
        output: { kind: 'inquiry', target: notice.target, question: notice.question },
        version: this.version(notice.conversationId, current.state.revision, null),
      }];
      if (notice.question.status !== 'pending' || notice.question.recipient !== 'human') {
        const read = await this.captureSnapshot(notice.conversationId, false);
        outputs.push({ output: { kind: 'snapshot', read }, version: read });
      }
      // snapshot の配送は同じ会話を読み直すため、直列化区間の外で完了を待つ。
      const delivery = Promise.allSettled(outputs.map(({ output, version }) => this.deliver(notice.conversationId, output, version)))
        .then((results) => {
          const failed = results.find(result => result.status === 'rejected');
          if (failed?.status === 'rejected') throw failed.reason;
        });
      this.deliveries.add(delivery);
      void delivery.then(() => { this.deliveries.delete(delivery); }, () => { this.deliveries.delete(delivery); });
      return { delivery };
    });
    await delivery;
  }

  snapshot(id: string, request: ConversationSnapshotRequest): Promise<ConversationSnapshot> {
    const timing = currentIpcTiming();
    timing?.mark('conversationQueued');
    return this.ordered(id, async () => {
      timing?.mark('conversationStarted');
      const snapshot = await this.captureSnapshot(id, request.toolHistory, timing, request.webHistory);
      timing?.mark('snapshotCaptured');
      request.capture?.(snapshot);
      return snapshot;
    });
  }

  private async appendCompletedTool(turn: TurnIdentity, entry: ToolActivityEntry): Promise<void> {
    let pending = this.pendingToolWrites.get(turn.conversationId);
    if (pending === undefined) { pending = []; this.pendingToolWrites.set(turn.conversationId, pending); }
    pending.push({ turn: { conversationId: turn.conversationId, operationId: turn.operationId, generation: turn.generation }, entry });
    await this.flushPendingToolWrites(turn.conversationId);
  }

  private async flushPendingToolWrites(id: string): Promise<void> {
    const pending = this.pendingToolWrites.get(id);
    if (pending === undefined) return;
    while (pending.length > 0) {
      const record = pending[0]!;
      try { await this.store.appendCompletedTool(record.turn, record.entry); }
      catch (error) { this.onError(error); return; }
      pending.shift();
    }
    this.pendingToolWrites.delete(id);
  }

  private async webHistoryItems(id: string, selection: WebConversationHistory, turn: RunningTurn | undefined,
    timing: IpcRequestTiming | undefined): Promise<SnapshotItem[]> {
    const items: SnapshotItem[] = [];
    const index: Extract<SnapshotItem, { kind: 'web_history' }> = { kind: 'web_history',
      interruptibleOperationId: turn?.hasMessage === true ? turn.state.operationId : undefined };
    const reportIds = new Map<string, string[]>();
    if (selection.kind === 'page' && selection.before === undefined) index.responseTools = turn?.tools?.responseToolPreviews();
    if (id === directorId) {
      const projection = await this.webNotices();
      if (projection.status !== 'ready') {
        index.notificationStatus = projection.status;
        if (selection.kind === 'page') index.page = { status: projection.status, hasOlder: false,
          clearedThrough: this.turns.knownClearBoundary?.(id) };
        return [index];
      }
      const prepared = [];
      for (const notice of projection.notices) {
        if (notice.kind === 'prepared') prepared.push(notice);
        else if (selection.kind === 'page') {
          const ids = reportIds.get(notice.operationId);
          if (ids === undefined) reportIds.set(notice.operationId, [notice.id]);
          else ids.push(notice.id);
        }
      }
      for (const entry of recentPreparedGoalPrNotices(prepared)) {
        const notice = await this.notifications.read(entry.id);
        if (notice === undefined || notice.recordedAt !== entry.recordedAt || (notice.conversationId ?? id) !== id) continue;
        items.push({ kind: 'display_event', event: { id: notice.id, message: notice.message },
          directorNotificationRecordedAt: notice.recordedAt, directorNotice: directorNoticeAttribution(notice) });
      }
    }
    timing?.mark('notificationHistoryRead');
    if (selection.kind === 'page') {
      if (this.turns.readTurnPage === undefined) throw new Error('Conversation page reader is unavailable');
      try {
        const loadedReports = new Map<string, Awaited<ReturnType<DaemonNotifications['read']>>>();
        const findReport = async (operationId: string) => {
          if (loadedReports.has(operationId)) return loadedReports.get(operationId);
          const ids = reportIds.get(operationId);
          if (ids === undefined) return undefined;
          for (let i = ids.length - 1; i >= 0; i--) {
            const notice = await this.notifications.read(ids[i]!);
            if (notice !== undefined && directorReportOperationId(notice) === operationId && hasDirectorReportText(notice)) {
              loadedReports.set(operationId, notice);
              return notice;
            }
          }
          loadedReports.set(operationId, undefined);
          return undefined;
        };
        const { entries, ...page } = await this.turns.readTurnPage(id, selection.before, reportIds,
          (saved, includeResult) => webTurnItems(saved, includeResult, async (operationId) => await findReport(operationId) !== undefined));
        const rendered: SnapshotItem[] = [];
        for (const entry of entries) {
          if (entry.kind !== 'turn_result') rendered.push(entry);
          else {
            const notice = await findReport(entry.operationId);
            const directorReport = notice === undefined ? undefined : directorReportFromNotice(notice);
            rendered.push({ ...entry, directorReport });
          }
        }
        index.page = page;
        items.push(...rendered);
      } catch (error) {
        this.onError(error);
        index.page = { status: 'unavailable', hasOlder: false, clearedThrough: this.turns.knownClearBoundary?.(id) };
      }
      timing?.mark('turnHistoryRead');
    }
    return [index, ...items];
  }

  private async captureSnapshot(id: string, withTools: boolean, timing?: IpcRequestTiming,
    webHistory?: WebConversationHistory): Promise<ConversationSnapshot> {
    const current = await this.store.read(id);
    if (current === undefined) throw new Error('Unknown conversation');
    timing?.mark('conversationStateRead');
    const turn = this.running.get(id);
    const running = turn === undefined ? null : { ...turn.state };
    const state: ConversationState = { conversationId: id, assignment: current.state.assignment, revision: current.state.revision,
      proposals: current.state.proposals, approvals: current.state.approvals, running, interrupted: this.interrupted.has(id) };
    let items: Array<SnapshotItem & { recordedAt?: string }> = [{ kind: 'state', state }];
    if (withTools) {
      const histories = await this.store.readToolHistories(id).catch((error: unknown) => {
        this.onError(error);
        return [];
      });
      const merged = new Map<string, { turn: Omit<ToolActivityTurnState, 'history'>; entries: Map<string, ToolActivityEntry> }>();
      const include = (history: ToolActivityTurnState): void => {
        const key = JSON.stringify([history.operationId, history.generation]);
        const known = merged.get(key) ?? { turn: history, entries: new Map<string, ToolActivityEntry>() };
        known.turn = history;
        for (const entry of history.history.entries) known.entries.set(entry.key, entry);
        merged.set(key, known);
      };
      for (const history of histories) include(history);
      for (const record of this.pendingToolWrites.get(id) ?? []) {
        include({ operationId: record.turn.operationId, generation: record.turn.generation, finished: true, history: { entries: [record.entry] } });
      }
      const currentHistory = turn?.tools?.snapshot();
      if (currentHistory !== undefined) include(currentHistory);
      for (const { turn, entries } of merged.values()) {
        if (entries.size > 0) items.push({ kind: 'tool_history', history: { ...turn, history: { entries: [...entries.values()] } } });
      }
    }
    timing?.mark('projectionStarted');
    let projectionError: unknown;
    try {
      if (current.state.assignment.kind !== 'daemon') {
        for await (const item of conversationProjection(this.routing, this.displayFiles, current.state.assignment)) items.push(item);
      } else {
        items.push({ kind: 'assignment', assignment: await this.routing.display(current.state.assignment) });
        for await (const item of directorProjection(this.routing, this.displayFiles)) items.push(item);
      }
    } catch (error) { projectionError = error; }
    timing?.mark('projectionFinished');
    if (webHistory !== undefined) {
      items.push(...await this.webHistoryItems(id, webHistory, turn, timing));
    } else {
      for await (const notice of this.notifications.iterateHistory()) {
        if ((notice.conversationId ?? conversationId({ kind: 'daemon' })) === id) {
          items.push({ kind: 'display_event', event: { id: notice.id, message: notice.message },
            directorNotificationRecordedAt: notice.recordedAt,
            ...(current.state.assignment.kind === 'daemon' ? { directorNotice: directorNoticeAttribution(notice) } : {}) });
        }
      }
      timing?.mark('notificationHistoryRead');
    }
    if (withTools) {
      const turns = await this.turns.readTurns(id);
      timing?.mark('turnHistoryRead');
      const cleared = turns.filter(({ message, outcome }) => message?.trim() === CLEAR_COMMAND
        && outcome?.kind === 'completed' && outcome.result.kind === 'notice').at(-1);
      const duplicateNotices = new Set<string>();
      for (const { outcome, retainResultAfterClear, suppressProposalNotice, ...saved } of turns) {
        if (suppressProposalNotice === true || outcome !== undefined && usesProposalResultForTranscript(outcome)) {
          duplicateNotices.add(proposalNoticeId(saved.operationId));
        }
        for (const item of items) {
          if (item.kind === 'tool_history' && item.history.operationId === saved.operationId) item.acceptedSequence = saved.acceptedSequence;
        }
        // 切断時に受け取れなかった削除結果は、会話の本文を消した後も操作 ID で復元する。
        if (cleared !== undefined && saved.acceptedSequence < cleared.acceptedSequence && !retainResultAfterClear) continue;
        if (saved.message !== undefined || saved.goalProposalRequest !== undefined) {
          items.push({ kind: 'user_message', ...saved, message: saved.message ?? '' });
        }
        if (outcome !== undefined && outcome.kind !== 'deferred') {
          items.push({ kind: 'turn_result', operationId: saved.operationId, acceptedSequence: saved.acceptedSequence, result: transcriptResultOf(outcome) });
        }
      }
      items = items.filter((item) => {
        if (item.kind === 'display_event') return !duplicateNotices.has(item.event.id);
        return cleared === undefined || item.kind !== 'tool_history' || item.acceptedSequence === undefined
          || item.acceptedSequence >= cleared.acceptedSequence;
      });
    }
    const frozen = structuredClone(items);
    const version = this.version(id, current.state.revision, running?.operationId ?? null);
    return { ...version, transferId: randomUUID(), conversationId: id, mode: 'initial', turnState: structuredClone(current.state),
      generation: running?.generation ?? null,
      items: { async *[Symbol.asyncIterator]() { yield* frozen; if (projectionError !== undefined) throw projectionError; } },
      complete() {}, cancel() {} };
  }

  async close(): Promise<void> {
    await Promise.all([...this.operations.values()]);
    for (const id of [...this.pendingToolWrites.keys()]) await this.ordered(id, () => this.flushPendingToolWrites(id));
    await Promise.all([...this.deliveries]);
  }
}
