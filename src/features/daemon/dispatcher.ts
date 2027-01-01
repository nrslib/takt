import { CLEAR_COMMAND } from '../../shared/conversations/commands.js';
import { conflictsWithWebOperation, isWebOperationRequestId, eventRequestKey, WebOperationConflictError } from '../../core/daemon/webOperation.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isDirectorDelegation, type ManagerDelegationRef, type ManagerResultEvent } from '../../core/daemon/managerResult.js';
import { assertDirectorManagerHumanMessage, isDirectorHumanInstruction } from '../../core/daemon/directorAuthorization.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { DAEMON_SAVE_RETRY_DELAYS_MS } from '../../core/daemon/io.js';
import { currentIpcTiming } from '../../shared/utils/ipc-request-timing.js';
import type { AcceptedEvent, Admission, ControlEvent, ControlReceipt, EventInput } from '../../core/daemon/events.js';
import type { ConversationSnapshot, RuntimeMessage, TurnIdentity, TurnOutcome, TurnResult } from '../../core/daemon/messages.js';
import type {
  ConversationOwner, ConversationSnapshotRequest, DaemonBus, DaemonIngress, DaemonResources, DispatchFailure,
  DaemonStateOwner, EventStore, StoredEvent, TrackSlackPost, TurnRunner,
} from '../../core/daemon/ports.js';
import type { DaemonStateRequest, DaemonStateReply } from '../../core/daemon/processProtocol.js';
import { admissionReply, effect, reply, type AdmissionReply, type DispatcherEffect, type DispatcherNotice, type Reply, type SettlementNotice } from './dispatcherMailbox.js';
import { createTurnQueues } from './turnQueues.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { isLegacyDirectorRegistration } from '../../infra/daemon/eventRecord.js';
import { DaemonSettlementReadError, isDaemonStorageDeadlineExhausted } from '../../infra/daemon/io.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import type { ConversationProgress } from '../../shared/types/conversation-activity.js';

export interface DispatcherDependencies {
  store: EventStore;
  conversations: ConversationOwner;
  runner: TurnRunner;
  stateRequests: DaemonStateOwner;
  resources: DaemonResources;
  limits: { maxPendingEvents: number; maxPendingBytes: number };
  onFailure(failure: DispatchFailure): void;
}

interface PendingAdmission {
  event: AcceptedEvent;
  reply: AdmissionReply;
  phase: 'saving' | 'accepted';
}

interface RestoredTurn {
  turn: TurnIdentity;
  outcome: TurnOutcome;
  preserveOutcome: boolean;
}

interface ActiveTurn {
  event: AcceptedEvent;
  turn: TurnIdentity;
  abort: AbortController;
  requestAbort: AbortController;
  interruption: 'requested' | 'shutdown' | 'restart' | undefined;
  launchPending: boolean;
  directorNotificationSaved: boolean;
  requests: Map<number, Reply<DaemonStateReply>>;
  progress: Map<number, { reply: Reply<void>; message: ConversationProgress }>;
  phase: 'starting' | 'reading' | 'running' | 'settling';
  result?: TurnResult;
  save: 'waiting' | 'waiting_for_admission' | 'saving' | 'retrying' | 'failed';
  settlementStage: SettlementNotice['kind'];
  settlementRetries: number;
  recoveringSettlement?: true;
  settlementRetryTimer?: ReturnType<typeof setTimeout>;
  slackPosts?: { attempt: symbol; pending: number };
  startSaveFailed?: 'unconfirmed' | 'deadline_exhausted';
  resultDeliveryStarted?: true;
  finishReply?: Reply<void>;
}

interface Shutdown {
  reply: Reply<ControlReceipt>;
  phase: 'runner' | 'draining' | 'replies' | 'resources' | 'closed';
  errors: unknown[];
}

/** 実 adapter の生成・結線は runDaemon 側で行う。 */
export async function createDaemonDispatcher(dependencies: DispatcherDependencies): Promise<DaemonDispatcher> {
  const dispatcher = new DaemonDispatcher(dependencies);
  const restored = await dependencies.store.restore();
  await dispatcher.restore(restored.lastAcceptedSequence, restored.pending);
  return dispatcher;
}

export class DaemonDispatcher implements DaemonIngress, DaemonBus {
  get activeTurnCount(): number { return this.active.size; }
  get hasPendingEvents(): boolean { return this.eventAdmissions.size > 0; }
  hasPendingPatrol(conversationId: string): boolean {
    return this.queues.pending(conversationId).some(({ event }) => event.kind === 'patrol');
  }
  private readonly queues = createTurnQueues();
  private readonly active = new Map<string, ActiveTurn>();
  private readonly restoredTurns = new Map<string, RestoredTurn>();
  private readonly restoringConversations = new Set<string>();
  private readonly admissions = new Map<string, PendingAdmission>();
  private readonly eventAdmissions = new Map<string, PendingAdmission>();
  private readonly idleReplies: Reply<void>[] = [];
  private readonly ancillaryEffects = new Set<number>();
  private readonly effectErrors: unknown[] = [];
  private sequence = 0;
  private generation = 0;
  private nextId = 0;
  private restoring = true;
  private shutdown?: Shutdown;
  private readonly mailbox: DispatcherNotice[] = [];
  private processing = false;

  constructor(private readonly dependencies: DispatcherDependencies) {
    const { maxPendingEvents, maxPendingBytes } = dependencies.limits;
    if (!Number.isSafeInteger(maxPendingEvents) || maxPendingEvents <= 0
      || !Number.isSafeInteger(maxPendingBytes) || maxPendingBytes <= 0) throw new Error('Invalid dispatcher capacity');
  }

  async restore(lastSequence: number, pending: AsyncIterable<StoredEvent>): Promise<void> {
    this.send({ kind: 'restore_sequence', sequence: lastSequence });
    for await (const stored of pending) this.send({ kind: 'restore_event', stored });
    const response = reply<void>();
    this.send({ kind: 'restore_complete', reply: response });
    return response.promise;
  }

  accept(input: EventInput): Promise<Admission> {
    return this.acceptEvent(input).publicPromise;
  }

  private acceptEvent(input: EventInput): AdmissionReply {
    const response = { reply: admissionReply() };
    this.send({ kind: 'accept', input, operationId: randomUUID(), response });
    return response.reply;
  }

  post(message: RuntimeMessage): Promise<void> {
    const response = reply<void>();
    this.send({ kind: 'runtime', message, reply: response });
    return response.promise;
  }

  request(turn: TurnIdentity, request: DaemonStateRequest, signal: AbortSignal): Promise<DaemonStateReply> {
    const response = reply<DaemonStateReply>();
    this.send({ kind: 'request', turn, request, signal, reply: response });
    return response.promise;
  }

  snapshot(conversationId: string, request: ConversationSnapshotRequest = { toolHistory: false }): Promise<ConversationSnapshot> {
    const response = reply<ConversationSnapshot>();
    const timing = currentIpcTiming();
    timing?.mark('dispatcherQueued');
    const notice: DispatcherNotice = { kind: 'snapshot', conversationId, request, reply: response, timing };
    // Mailbox processing can launch unrelated effects. Restore timing only for this notice's read.
    if (timing === undefined) this.send(notice);
    else timing.runWithoutTracking(() => this.send(notice));
    return response.promise;
  }

  inquiry(notice: import('../../core/daemon/messages.js').InquiryNotice): Promise<void> {
    return this.dependencies.conversations.inquiry(notice);
  }

  control(event: ControlEvent): Promise<ControlReceipt> {
    const response = { reply: reply<ControlReceipt>() };
    this.send({ kind: 'control', event, response });
    return response.reply.promise;
  }

  /** 受付・状態読取・保存だけを待ち、実行中 provider の完了は待たない。 */
  drain(): Promise<void> {
    const response = reply<void>();
    this.send({ kind: 'drain', reply: response });
    return response.promise;
  }

  private send(notice: DispatcherNotice): void {
    this.mailbox.push(notice);
    if (this.processing) return;
    this.processing = true;
    const effects: DispatcherEffect[] = [];
    try {
      while (this.mailbox.length > 0) {
        const next = this.mailbox.shift()!;
        effects.push(...this.reduce(next));
      }
    } finally { this.processing = false; }
    // 外部呼出しによる再入は、同期の状態遷移が終わってから受け付ける。
    for (const run of effects) void run().then((completed) => this.send(completed));
  }

  /** この関数と、ここから同期的に呼ぶ関数だけが dispatcher の状態を変更する。 */
  private reduce(notice: DispatcherNotice): DispatcherEffect[] {
    const effects: DispatcherEffect[] = [];
    switch (notice.kind) {
      case 'restore_sequence': this.sequence = notice.sequence; break;
      case 'restore_event': this.restoreEvent(notice.stored); break;
      case 'restore_complete': this.restoring = false; notice.reply.resolve(); break;
      case 'accept': this.admit(notice, effects); break;
      case 'admission_saved': this.admissionSaved(notice, effects); break;
      case 'start_saved':
      case 'turn_state_read':
      case 'process_started': this.startCompleted(notice, effects); break;
      case 'runtime': this.runtime(notice, effects); break;
      case 'progress_delivered': {
        const active = this.current(notice.turn);
        const response = active?.progress.get(notice.id);
        if (active === undefined || response === undefined) break;
        active.progress.delete(notice.id);
        if (!notice.result.ok) {
          this.failure('progress', active.event, notice.result.error, effects);
        }
        response.reply.resolve();
        const next = active.progress.keys().next().value;
        if (next !== undefined) this.deliverProgress(active, effects, next);
        break;
      }
      case 'request': this.handleRequest(notice, effects); break;
      case 'request_completed': {
        const active = this.current(notice.turn);
        const response = active?.requests.get(notice.id);
        if (active === undefined || response === undefined) break;
        active.requests.delete(notice.id);
        if (notice.result.ok) {
          const receipt = notice.result.value;
          if (receipt.kind === 'notification_saved' && receipt.saved === true) active.directorNotificationSaved = true;
          response.resolve(receipt);
        } else response.reject(notice.result.error);
        break;
      }
      case 'result_start_confirmed':
      case 'result_saved':
      case 'result_applied':
      case 'turn_notifications_delivered':
      case 'manager_result_published':
      case 'result_settled':
      case 'result_committed':
      case 'settled_result_displayed':
      case 'settled_notifications_delivered': this.resultCompleted(notice, effects); break;
      case 'slack_post_wait': {
        const active = this.current(notice.turn);
        const posts = active?.slackPosts;
        if (active?.save === 'saving' && active.settlementStage === notice.stage && posts?.attempt === notice.attempt) {
          posts.pending += notice.waiting ? 1 : -1;
        }
        break;
      }
      case 'retry_settlement': {
        const active = this.current(notice.turn);
        if (active?.save === 'retrying' && active.settlementStage === notice.stage) {
          active.settlementRetryTimer = undefined;
          active.save = 'waiting';
        }
        break;
      }
      case 'snapshot': {
        const { conversationId, reply: response, timing } = notice;
        const id = ++this.nextId;
        this.ancillaryEffects.add(id);
        const read = () => this.dependencies.conversations.snapshot(conversationId, { ...notice.request, capture: (snapshot) => {
          snapshot.queuedMessageCount = this.queues.pending(conversationId).filter((event) => event.lane === 'human' && event.operationId !== snapshot.operationId).length;
          notice.request.capture?.(snapshot);
        } });
        effects.push(effect(() => {
          timing?.mark('dispatcherReadStarted');
          return timing === undefined ? read() : timing.run(read);
        }, (result) => ({ kind: 'snapshot_read', id, conversationId, reply: response, result })));
        break;
      }
      case 'snapshot_read': {
        this.ancillaryEffects.delete(notice.id);
        if (!notice.result.ok) notice.reply.reject(notice.result.error);
        else {
          notice.reply.resolve(notice.result.value);
        }
        break;
      }
      case 'control': this.handleControl(notice, effects); break;
      case 'runner_closed':
        if (this.shutdown?.phase === 'runner') {
          if (!notice.result.ok) this.shutdown.errors.push(notice.result.error);
          this.shutdown.phase = 'draining';
        }
        break;
      case 'shutdown_drained':
        if (this.shutdown?.phase === 'replies') {
          if (this.busy()) { this.shutdown.phase = 'draining'; break; }
          if (this.active.size > 0) this.shutdown.errors.push(new Error('Unsettled turns remain at shutdown'));
          this.shutdown.errors.push(...this.effectErrors.splice(0));
          this.shutdown.phase = 'resources';
          effects.push(effect(() => this.dependencies.resources.close(), (result) => ({ kind: 'resources_closed', result })));
        }
        break;
      case 'resources_closed':
        if (this.shutdown?.phase === 'resources') {
          const stop = this.shutdown;
          if (!notice.result.ok) stop.errors.push(notice.result.error);
          stop.phase = 'closed';
          if (stop.errors.length > 0) stop.reply.reject(new AggregateError(stop.errors, 'Daemon shutdown failed'));
          else stop.reply.resolve({ kind: 'stopped' });
        }
        break;
      case 'drain': this.idleReplies.push(notice.reply); break;
      case 'effect_completed':
        this.ancillaryEffects.delete(notice.id);
        if (!notice.result.ok) this.recordEffectError(notice.result.error);
        break;
    }
    // Settlement can publish additional events. Finish enumerating saved events first.
    if (!this.restoring) {
      for (const active of this.active.values()) this.beginSettlement(active, effects);
    }
    this.schedule(effects);
    this.advanceShutdown(effects);
    if (!this.busy() && this.idleReplies.length > 0) {
      const errors = this.effectErrors.splice(0);
      for (const response of this.idleReplies.splice(0)) {
        if (errors.length > 0) response.reject(new AggregateError(errors, 'Dispatcher effects failed'));
        else response.resolve();
      }
    }
    return effects;
  }

  private receipt(event: AcceptedEvent): Extract<Admission, { kind: 'accepted' }> {
    const active = this.active.get(event.conversationId);
    const count = this.queues.pending(event.conversationId).filter((pending) => pending.lane === 'human'
      && (active === undefined ? pending.acceptedSequence < event.acceptedSequence
        : pending.operationId !== active.turn.operationId && pending.acceptedSequence <= event.acceptedSequence)).length;
    return { kind: 'accepted', eventId: event.eventId, operationId: event.operationId, acceptedSequence: event.acceptedSequence,
      ...(count === 0 ? {} : { queuedMessageCount: count }) };
  }

  private terminalQuintReplay(event: AcceptedEvent): Extract<Admission, { kind: 'accepted' }> | undefined {
    if (event.source !== 'slack' || event.event.kind !== 'human_command' || event.event.command.kind !== 'verify_summary_quint') return;
    return { ...this.receipt(event), terminalReplay: true };
  }

  private current(turn: TurnIdentity): ActiveTurn | undefined {
    const active = this.active.get(turn.conversationId);
    return active?.turn.operationId === turn.operationId && active.turn.generation === turn.generation ? active : undefined;
  }

  private indexAdmission(admission: PendingAdmission): void {
    this.admissions.set(eventRequestKey(admission.event), admission);
    this.eventAdmissions.set(admission.event.eventId, admission);
  }

  private forgetAdmission(event: AcceptedEvent): void {
    this.admissions.delete(eventRequestKey(event));
    this.eventAdmissions.delete(event.eventId);
  }

  private restoreEvent(stored: StoredEvent): void {
    const { event } = stored;
    this.queues.add(event);
    this.queues.confirm(event.eventId);
    const response = admissionReply();
    response.resolve(this.receipt(event));
    this.indexAdmission({ event, reply: response, phase: 'accepted' });
    const legacy = isLegacyDirectorRegistration(event);
    if (stored.state === 'queued' && !legacy) return;
    const turn = stored.state === 'queued'
      ? { conversationId: event.conversationId, operationId: event.operationId, generation: ++this.generation }
      : stored.state === 'running' ? stored.turn : stored.result;
    this.generation = Math.max(this.generation, turn.generation);
    this.restoredTurns.set(event.eventId, {
      turn,
      outcome: stored.state === 'settling' ? stored.result.outcome : legacy
        ? { kind: 'failed', message: 'Saved director registration uses a retired proposal format; automatic registration is disabled' }
        : { kind: 'interrupted' },
      preserveOutcome: stored.state === 'settling',
    });
    this.restoringConversations.add(event.conversationId);
  }

  private hasPendingQuintVerification(input: EventInput): boolean {
    const { conversationId, event } = input;
    if (event.kind !== 'human_command' || event.command.kind !== 'verify_summary_quint'
      || event.command.conversationId !== conversationId || event.speaker.namespace === 'agent') return false;
    const { proposalId, revision } = event.command;
    return this.queues.pending(conversationId).some(({ event: candidate }) =>
      candidate.kind === 'human_command' && candidate.command.kind === 'verify_summary_quint'
      && candidate.command.conversationId === conversationId && candidate.command.proposalId === proposalId && candidate.command.revision === revision
      && candidate.speaker.namespace !== 'agent');
  }

  private admit(notice: Extract<DispatcherNotice, { kind: 'accept' }>, effects: DispatcherEffect[]): void {
    const { input, response } = notice;
    const settlementEvent = input.event.kind === 'manager_result';
    // A delegation result is part of settling an already accepted request, including at shutdown.
    if (this.shutdown !== undefined && !settlementEvent) { response.reply.resolve({ kind: 'rejected', reason: 'stopping' }); return; }
    const duplicate = this.admissions.get(eventRequestKey(input)) ?? this.eventAdmissions.get(input.eventId);
    if (duplicate !== undefined) {
      if (conflictsWithWebOperation(duplicate.event, input)) {
        response.reply.resolve({ kind: 'rejected', reason: 'request_conflict' });
        return;
      }
      if (input.event.kind === 'director_message' && input.event.registration !== undefined
        && !isDeepStrictEqual(duplicate.event.event, input.event)) {
        response.reply.resolve({ kind: 'rejected', reason: 'storage' });
        return;
      }
      const active = this.active.get(duplicate.event.conversationId);
      const replay = active?.event.eventId === duplicate.event.eventId && active.resultDeliveryStarted
        ? this.terminalQuintReplay(duplicate.event) : undefined;
      if (replay === undefined) response.reply = duplicate.reply;
      else response.reply.resolve(replay);
      return;
    }
    if (input.event.kind === 'human_command' && input.event.command.kind === 'message'
      && input.event.command.text.trim() === CLEAR_COMMAND && isWebOperationRequestId(input.requestId)
      && (this.active.has(input.conversationId) || this.queues.pending(input.conversationId).some((pending) => pending.lane === 'human'))) {
      response.reply.resolve({ kind: 'rejected', reason: 'conversation_busy' });
      return;
    }
    if (this.hasPendingQuintVerification(input)) {
      response.reply.resolve({ kind: 'rejected', reason: 'verification_pending' });
      return;
    }
    const event: AcceptedEvent = {
      ...input, operationId: notice.operationId, acceptedSequence: ++this.sequence,
      lane: input.event.kind === 'human_command' || input.event.kind === 'inquiry_answer' ? 'human' : 'other',
    };
    if (!settlementEvent) {
      const pending = this.queues.pending(input.conversationId).filter(({ event }) => event.kind !== 'manager_result');
      if (pending.length >= this.dependencies.limits.maxPendingEvents
        || Buffer.byteLength(JSON.stringify([...pending, event])) > this.dependencies.limits.maxPendingBytes) {
        response.reply.resolve({ kind: 'rejected', reason: 'capacity' });
        return;
      }
    }
    this.queues.add(event);
    const admission: PendingAdmission = { event, reply: response.reply, phase: 'saving' };
    this.indexAdmission(admission);
    effects.push(effect(() => this.dependencies.store.accept(event), (result) => ({ kind: 'admission_saved', event, result })));
  }

  private admissionSaved(notice: Extract<DispatcherNotice, { kind: 'admission_saved' }>, effects: DispatcherEffect[]): void {
    const admission = this.eventAdmissions.get(notice.event.eventId);
    if (admission === undefined || admission.event.operationId !== notice.event.operationId
      || admission.phase !== 'saving') return;
    if (!notice.result.ok) {
      this.queues.remove(admission.event.eventId);
      this.forgetAdmission(admission.event);
      if (notice.result.error instanceof WebOperationConflictError) {
        admission.reply.resolve({ kind: 'rejected', reason: 'request_conflict' });
        return;
      }
      admission.reply.resolve({ kind: 'storage_failed', error: notice.result.error });
      this.failure('accept', admission.event, notice.result.error, effects);
      if (this.shutdown !== undefined) this.shutdown.errors.push(notice.result.error);
      return;
    }
    const saved = notice.result.value;
    admission.phase = 'accepted';
    if (saved.kind === 'stored') this.queues.confirm(admission.event.eventId);
    else {
      this.queues.remove(admission.event.eventId);
      this.forgetAdmission(admission.event);
      this.sequence = Math.max(this.sequence, saved.event.acceptedSequence);
      const canonical = this.eventAdmissions.get(saved.event.eventId);
      if (canonical === undefined && saved.state === 'queued') {
        admission.event = saved.event;
        this.queues.add(saved.event);
        this.queues.confirm(saved.event.eventId);
        this.indexAdmission(admission);
      }
    }
    const accepted = saved.kind === 'stored' ? admission.event : saved.event;
    this.resumeFailedStart(accepted.conversationId);
    if (accepted.lane === 'human' && (saved.kind === 'stored' || saved.state === 'queued')) {
      const active = this.active.get(accepted.conversationId);
      if (active?.event.event.kind === 'patrol' && active.phase !== 'settling') this.interrupt(active, 'requested', effects);
    }
    const observed = accepted.event;
    if (observed.kind === 'watch_observation' && observed.observation.kind === 'director_state_changed' && observed.observation.goalId !== null) {
      this.queues.resumeGoal({ repositoryDirectory: observed.observation.repositoryDirectory, goalId: observed.observation.goalId });
    }
    const replay = saved.kind === 'duplicate' && (saved.state === 'settling' || saved.state === 'settled')
      ? this.terminalQuintReplay(accepted) : undefined;
    admission.reply.resolve(replay ?? this.receipt(accepted));
  }

  private newTurn(event: AcceptedEvent, turn: TurnIdentity): ActiveTurn {
    return { event, turn, abort: new AbortController(), requestAbort: new AbortController(), interruption: undefined, launchPending: false,
      directorNotificationSaved: false, requests: new Map(), progress: new Map(), phase: 'starting', save: 'waiting',
      settlementStage: 'result_start_confirmed', settlementRetries: 0 };
  }

  private schedule(effects: DispatcherEffect[]): void {
    if (this.shutdown !== undefined || this.restoring) return;
    while (true) {
      const event = this.nextRestoredEvent() ?? this.queues.peekNext((id) => {
        const active = this.active.get(id);
        if (active === undefined) return 'ready';
        // Exclude the conversation from selection while retaining its active turn.
        const waitingForDirectorOutput = active.settlementStage === 'settled_result_displayed'
          || (active.slackPosts?.pending ?? 0) > 0;
        return active.save === 'failed' || active.recoveringSettlement === true || waitingForDirectorOutput
          ? 'settlement_failed' : 'busy';
      });
      if (event === undefined) return;
      const restored = this.restoredTurns.get(event.eventId);
      if (restored !== undefined) {
        this.restoredTurns.delete(event.eventId);
        this.queues.markStarted(event.eventId);
        const active = this.newTurn(event, restored.turn);
        active.interruption = 'restart';
        this.active.set(event.conversationId, active);
        this.finish(active, restored.outcome, effects, restored.preserveOutcome);
        continue;
      }
      const turn = { conversationId: event.conversationId, operationId: event.operationId, generation: ++this.generation };
      this.active.set(event.conversationId, this.newTurn(event, turn));
      this.queues.markStarted(event.eventId);
      effects.push(effect(async () => { await this.dependencies.conversations.begin(turn, event.event); await this.dependencies.store.markStarted(event.eventId, turn); }, (result) => ({ kind: 'start_saved', turn, result })));
    }
  }

  private nextRestoredEvent(): AcceptedEvent | undefined {
    const candidates: AcceptedEvent[] = [];
    for (const conversationId of this.restoringConversations) {
      if (this.active.has(conversationId)) continue;
      const pending = [...this.queues.pending(conversationId)].sort((left, right) => left.acceptedSequence - right.acceptedSequence);
      const next = pending.find((event) => this.restoredTurns.has(event.eventId));
      if (next === undefined) {
        this.restoringConversations.delete(conversationId);
        continue;
      }
      candidates.push(next);
    }
    return candidates.sort((left, right) => left.acceptedSequence - right.acceptedSequence)[0];
  }

  private startCompleted(notice: Extract<DispatcherNotice, { kind: 'start_saved' | 'turn_state_read' | 'process_started' }>, effects: DispatcherEffect[]): void {
    const active = this.current(notice.turn);
    if (active !== undefined && notice.kind === 'process_started') active.launchPending = false;
    const phase = notice.kind === 'start_saved' ? 'starting' : notice.kind === 'turn_state_read' ? 'reading' : 'running';
    if (active === undefined || active.phase !== phase) return;
    const { event, turn, abort } = active;
    if (notice.kind === 'start_saved' && !notice.result.ok) {
      const exhausted = isDaemonStorageDeadlineExhausted(notice.result.error);
      active.startSaveFailed = exhausted ? 'deadline_exhausted' : 'unconfirmed';
      this.failure('start', event, notice.result.error, effects);
      this.finish(active, active.interruption !== undefined ? { kind: 'interrupted' }
        : { kind: 'failed', message: 'Turn start could not be saved' }, effects);
      if (exhausted) {
        active.save = 'waiting_for_admission';
        this.resumeFailedStart(event.conversationId);
      }
      return;
    }
    if (notice.kind !== 'process_started' && active.interruption !== undefined) { this.finish(active, { kind: 'interrupted' }, effects); return; }
    if (!notice.result.ok) {
      this.finish(active, active.interruption !== undefined ? { kind: 'interrupted' }
        : { kind: 'failed', message: notice.result.error instanceof Error ? notice.result.error.message : String(notice.result.error) }, effects);
      return;
    }
    if (notice.kind === 'start_saved') {
      active.phase = 'reading';
      effects.push(effect(async () => {
        const snapshot = await this.dependencies.conversations.snapshot(event.conversationId, { toolHistory: false });
        try { return snapshot.turnState; } finally { snapshot.cancel(); }
      }, (result) => ({ kind: 'turn_state_read', turn, result })));
    } else if (notice.kind === 'turn_state_read') {
      active.phase = 'running';
      active.launchPending = true;
      const state = notice.result.value;
      const candidates = state.assignment.kind === 'daemon' && event.event.kind === 'human_command' && event.event.command.kind === 'message'
        ? this.managerResultCandidates(event.conversationId) : [];
      effects.push(effect(() => this.dependencies.runner.start({ event, turn, state,
        ...(candidates.length === 0 ? {} : { managerResultCandidates: candidates }) },
      abort.signal), (result) => ({ kind: 'process_started', turn, result })));
    }
  }

  private managerResultCandidates(directorId: string): ManagerDelegationRef[] {
    const candidates = new Map<string, ManagerDelegationRef>();
    for (const active of this.active.values()) {
      if (active.result !== undefined && active.result.outcome.kind !== 'deferred' && isDirectorDelegation(active.event)) {
        candidates.set(active.turn.operationId, { operationId: active.turn.operationId, managerId: active.turn.conversationId });
      }
    }
    for (const { event } of this.queues.pending(directorId)) {
      if (event.kind === 'manager_result') candidates.set(event.operationId, { operationId: event.operationId, managerId: event.managerId });
    }
    return [...candidates.values()];
  }

  private runtime(notice: Extract<DispatcherNotice, { kind: 'runtime' }>, effects: DispatcherEffect[]): void {
    const { message, reply: response } = notice;
    const active = this.current(message.turn);
    if (active === undefined || active.phase !== 'running') { response.resolve(); return; }
    if (message.kind === 'turn_finished') {
      const outcome = active.interruption !== undefined && message.outcome.kind !== 'interrupted' ? { kind: 'interrupted' as const } : message.outcome;
      active.finishReply = response;
      this.finish(active, outcome, effects);
    } else if (active.interruption !== undefined || active.event.event.kind === 'patrol'
      && (typeof message.message === 'string' || message.message.kind === 'turn_text')) {
      // 見回りは完了結果だけを表示し、後から中断したターンの途中結果を残さない。
      response.resolve();
    } else {
      const id = ++this.nextId;
      const waiting = active.progress.size > 0;
      active.progress.set(id, { reply: response, message: message.message });
      if (!waiting) this.deliverProgress(active, effects, id);
    }
  }

  private deliverProgress(active: ActiveTurn, effects: DispatcherEffect[], id: number): void {
    const { message } = active.progress.get(id)!;
    const { turn, abort } = active;
    effects.push(effect(async () => {
      if (!abort.signal.aborted) await this.dependencies.conversations.progress(turn, message, abort.signal);
    }, (result) => ({ kind: 'progress_delivered', turn, id, result })));
  }

  private handleRequest(notice: Extract<DispatcherNotice, { kind: 'request' }>, effects: DispatcherEffect[]): void {
    const { turn, request, signal, reply: response } = notice;
    if (this.shutdown !== undefined) { response.resolve({ kind: 'error', code: 'stopping', message: 'Daemon is stopping' }); return; }
    const active = this.current(turn);
    if (active === undefined || active.phase !== 'running' || active.interruption !== undefined) {
      response.resolve({ kind: 'error', code: 'stale_turn', message: 'Turn is no longer active' });
      return;
    }
    if (signal.aborted) { response.reject(signal.reason); return; }
    const event = active.event.event;
    if (request.kind === 'add_director_manager') {
      try { assertDirectorManagerHumanMessage(event); }
      catch (error) {
        response.resolve({ kind: 'error', code: 'forbidden', message: getErrorMessage(error) });
        return;
      }
    }
    if (request.kind === 'fire_director_manager' && (event.kind !== 'human_command' || event.command.kind !== 'message')) {
      response.resolve({ kind: 'error', code: 'forbidden', message: 'Manager changes require a human message turn' });
      return;
    }
    if (event.kind === 'manager_result' && request.kind === 'accept_director_message' && request.origin === 'human') {
      response.resolve({ kind: 'error', code: 'forbidden', message: 'A manager result does not authorize a human instruction' });
      return;
    }
    const id = ++this.nextId;
    active.requests.set(id, response);
    const requestSignal = AbortSignal.any([signal, active.abort.signal, active.requestAbort.signal]);
    const context = (request.kind === 'handoff_director_goal' || request.kind === 'approve_goal_revision')
      && event.kind === 'human_command' && event.command.kind === 'approve_summary'
      ? [{ kind: 'human_approval', proposalId: event.command.proposalId, revision: event.command.revision,
        ...(request.kind === 'approve_goal_revision' ? { occurredAt: active.event.occurredAt } : {}),
        ...(request.kind === 'handoff_director_goal' && event.command.createIssue === true ? { createIssue: true as const } : {}) }] as const
      : event.kind === 'manager_result' && request.kind === 'notify_director' ? [event] as const
      : request.kind === 'accept_director_message' && request.origin === 'human' && isDirectorHumanInstruction(active.event)
        ? [{ kind: 'human_instruction', occurredAt: active.event.occurredAt }] as const : [];
    effects.push(effect(() => this.dependencies.stateRequests.handle(turn, request, requestSignal, ...context),
      (result) => ({ kind: 'request_completed', turn, id, result })));
  }

  private finish(active: ActiveTurn, outcome: TurnOutcome, effects: DispatcherEffect[], preserveOutcome = false): void {
    const event = active.event.event;
    if (active.directorNotificationSaved && active.event.lane === 'other' && event.kind !== 'manager_result'
      && outcome.kind === 'completed' && outcome.result.kind === 'reply' && outcome.result.message === '') {
      outcome = { ...outcome, result: { kind: 'notice', message: '' } };
    }
    if (!preserveOutcome && outcome.kind === 'interrupted' && active.event.lane === 'other'
      && (active.interruption === 'shutdown' || active.interruption === 'restart')
      && !(event.kind === 'director_message' && event.registration !== undefined)) {
      outcome = { kind: 'deferred' };
    }
    if (!preserveOutcome && outcome.kind === 'interrupted' && outcome.change?.interruptedMessage === undefined
      && event.kind === 'human_command' && event.command.kind === 'message'
      && event.command.text.trim() !== CLEAR_COMMAND
      && (event.command.text.trim() !== '/verify' || active.turn.conversationId === conversationId({ kind: 'daemon' }))) {
      outcome = { ...outcome, change: {
        // 子の変更結果がなくても、本文と画像参照を保存時に最新の版へ載せ直す。
        operationId: active.turn.operationId, expectedVersion: 0, ...outcome.change,
        interruptedMessage: event.command.text,
        ...(event.command.imageAttachmentIds === undefined ? {} : { interruptedImageAttachmentIds: event.command.imageAttachmentIds }),
      } };
    }
    active.phase = 'settling';
    active.result = { ...active.turn, event: active.event, outcome };
    if (active.startSaveFailed !== undefined) active.settlementStage = 'result_saved';
    const { requestAbort } = active;
    this.ancillary(() => requestAbort.abort(), effects);
  }

  private resumeFailedStart(conversationId: string): void {
    const active = this.active.get(conversationId);
    if (active?.save !== 'waiting_for_admission') return;
    const hasSavedLaterEvent = this.queues.pending(conversationId).some((event) =>
      event.acceptedSequence > active.event.acceptedSequence && this.eventAdmissions.get(event.eventId)?.phase === 'accepted');
    if (hasSavedLaterEvent) active.save = 'waiting';
  }

  private directorSlackPostArgs(active: ActiveTurn): [trackSlackPost?: TrackSlackPost] {
    const { turn, settlementStage: stage } = active;
    if (turn.conversationId !== conversationId({ kind: 'daemon' })) return [];
    const attempt = Symbol();
    active.slackPosts = { attempt, pending: 0 };
    return [async (response) => {
      this.send({ kind: 'slack_post_wait', turn, stage, attempt, waiting: true });
      try { return await response; }
      finally { this.send({ kind: 'slack_post_wait', turn, stage, attempt, waiting: false }); }
    }];
  }

  private beginSettlement(active: ActiveTurn, effects: DispatcherEffect[]): void {
    if (active.phase !== 'settling' || active.save !== 'waiting' || active.requests.size > 0 || active.progress.size > 0) return;
    const { turn, event, startSaveFailed, settlementStage, result } = active;
    if (result === undefined) throw new Error('Missing turn result');
    active.save = 'saving';
    const { store, conversations, runner } = this.dependencies;
    switch (settlementStage) {
      case 'result_start_confirmed':
        // 復元時は queued のイベントも精算前に開始済みとして記録する。
        effects.push(effect(() => store.markStarted(event.eventId, turn), (completion) => ({ kind: settlementStage, turn, result: completion })));
        break;
      case 'result_saved':
        effects.push(effect(async () => {
          if (startSaveFailed === 'unconfirmed') return store.saveResultIfStarted(event.eventId, result);
          if (startSaveFailed === 'deadline_exhausted') await store.saveResultAfterStartFailure(event.eventId, result);
          else await store.saveResult(event.eventId, result);
          return true;
        }, (completion) => ({ kind: settlementStage, turn, result: completion })));
        break;
      case 'result_applied': {
        active.resultDeliveryStarted = true;
        const slackPostArgs = this.directorSlackPostArgs(active);
        effects.push(effect(() => conversations.apply(result, ...slackPostArgs), (completion) => ({ kind: settlementStage, turn, result: completion })));
        break;
      }
      case 'turn_notifications_delivered':
      case 'settled_notifications_delivered': {
        const slackPostArgs = this.directorSlackPostArgs(active);
        effects.push(effect(() => conversations.deliverTurnNotifications?.(result, ...slackPostArgs), (completion) => ({ kind: settlementStage, turn, result: completion })));
        break;
      }
      case 'manager_result_published':
        effects.push(effect(() => this.publishManagerResult(result), (completion) => ({ kind: settlementStage, turn, result: completion })));
        break;
      case 'result_settled':
        effects.push(effect(() => store.markSettled(event.eventId, result), (completion) => ({ kind: settlementStage, turn, result: completion })));
        break;
      case 'result_committed':
        effects.push(effect(() => runner.resultCommitted(turn), (completion) => ({ kind: settlementStage, turn, result: completion })));
        break;
      case 'settled_result_displayed':
        effects.push(effect(() => conversations.publishSettledResult?.(result), (completion) => ({ kind: settlementStage, turn, result: completion })));
        break;
    }
  }

  private resultCompleted(notice: SettlementNotice, effects: DispatcherEffect[]): void {
    const active = this.current(notice.turn);
    if (active?.save !== 'saving' || active.settlementStage !== notice.kind) return;
    active.slackPosts = undefined;
    if (!notice.result.ok) {
      if (notice.kind === 'settled_result_displayed' && !(notice.result.error instanceof DaemonSettlementReadError)) {
        this.recordEffectError(notice.result.error);
        this.finishSettlement(active);
        return;
      }
      this.failure('settle', active.event, notice.result.error, effects);
      this.retrySettlement(active, notice.result.error);
      return;
    }
    active.save = 'waiting';
    active.settlementRetries = 0;
    switch (notice.kind) {
      case 'result_start_confirmed': active.settlementStage = 'result_saved'; break;
      case 'result_saved':
        if (!notice.result.value) this.failSettlement(active);
        else active.settlementStage = 'result_applied';
        break;
      case 'result_applied':
        active.settlementStage = active.event.event.kind === 'manager_result' ? 'manager_result_published' : 'turn_notifications_delivered';
        break;
      case 'turn_notifications_delivered': active.settlementStage = 'manager_result_published'; break;
      case 'manager_result_published': active.settlementStage = 'result_settled'; break;
      case 'result_settled': active.settlementStage = 'result_committed'; break;
      case 'result_committed':
        if (active.event.event.kind === 'manager_result' && active.result?.outcome.kind !== 'deferred') {
          active.settlementStage = 'settled_result_displayed';
        } else this.finishSettlement(active);
        break;
      case 'settled_result_displayed': active.settlementStage = 'settled_notifications_delivered'; break;
      case 'settled_notifications_delivered': this.finishSettlement(active); break;
    }
  }

  private retrySettlement(active: ActiveTurn, error: unknown): void {
    const stage = active.settlementStage;
    const delay = DAEMON_SAVE_RETRY_DELAYS_MS[active.settlementRetries];
    const transient = error instanceof DaemonSettlementReadError
      || stage !== 'settled_notifications_delivered' && ['EAGAIN', 'EINTR', 'EBUSY'].some((code) => hasCode(error, code));
    if (this.shutdown !== undefined || stage === 'result_committed' || delay === undefined
      || isDaemonStorageDeadlineExhausted(error) || !transient) {
      this.failSettlement(active);
      return;
    }
    const { turn } = active;
    active.save = 'retrying';
    active.recoveringSettlement = true;
    active.settlementRetries++;
    active.settlementRetryTimer = setTimeout(() => this.send({ kind: 'retry_settlement', turn, stage }), delay);
  }

  private failSettlement(active: ActiveTurn): void {
    clearTimeout(active.settlementRetryTimer);
    active.settlementRetryTimer = undefined;
    if (active.settlementStage === 'settled_result_displayed' || active.settlementStage === 'settled_notifications_delivered') {
      // The event is already settled even if display or notification delivery cannot finish.
      this.finishSettlement(active);
      return;
    }
    active.save = 'failed';
    active.finishReply?.resolve();
    active.finishReply = undefined;
  }

  private finishSettlement(active: ActiveTurn): void {
    const { event, result } = active;
    if (result === undefined) throw new Error('Missing turn result');
    if (result.outcome.kind === 'deferred') {
      // 起動時は queued と同じ順序で戻し、停止中は次の起動まで実行しない。
      if (active.interruption === 'restart') this.queues.confirm(event.eventId);
      else this.queues.defer(event.eventId);
    } else {
      this.queues.remove(event.eventId);
      if (event.event.kind === 'goal_resumed') this.queues.resumeGoal(event.event);
      if (event.event.kind === 'human_command' && event.event.command.kind === 'abort_goal') {
        // 中止済みの結果も再読取し、通常の保存経路で終端化する。
        this.queues.resumeGoal({ conversationId: event.conversationId, goalId: event.event.command.goalId });
      }
      this.forgetAdmission(event);
    }
    this.active.delete(event.conversationId);
    active.finishReply?.resolve();
  }

  private async publishManagerResult(result: TurnResult): Promise<void> {
    const { event: request, outcome } = result;
    if (!isDirectorDelegation(request) || outcome.kind === 'deferred') return;
    const id = `manager-result-${result.operationId}`;
    const status = outcome.kind === 'completed' && outcome.result.kind === 'error'
      ? outcome.result.code === 'interrupted' ? 'interrupted' : 'failed'
      : outcome.kind;
    const event: ManagerResultEvent = {
      kind: 'manager_result', managerId: result.conversationId, operationId: result.operationId, outcome: status,
    };
    const admission = await this.acceptEvent({ eventId: id, requestId: randomUUID(), conversationId: request.event.directorConversationId,
      source: 'daemon', occurredAt: new Date().toISOString(), event }).promise;
    if (admission.kind === 'storage_failed') throw admission.error;
    if (admission.kind !== 'accepted') throw new Error(`Manager result event was not accepted: ${admission.reason}`);
  }

  private handleControl(notice: Extract<DispatcherNotice, { kind: 'control' }>, effects: DispatcherEffect[]): void {
    const { event, response } = notice;
    if (event.kind === 'stop') {
      if (this.shutdown !== undefined && (this.shutdown.phase !== 'closed' || this.shutdown.errors.length === 0)) {
        response.reply = this.shutdown.reply; return;
      }
      this.shutdown = { reply: response.reply, phase: 'runner', errors: [] };
      for (const active of this.active.values()) {
        if (active.save === 'retrying') this.failSettlement(active);
        else if (active.phase !== 'settling') this.interrupt(active, 'shutdown', effects);
      }
      effects.push(effect(() => this.dependencies.runner.close(), (result) => ({ kind: 'runner_closed', result })));
      return;
    }
    const active = this.current(event);
    if (active === undefined || active.phase === 'settling' || active.interruption !== undefined) { response.reply.resolve({ kind: 'ignored' }); return; }
    this.interrupt(active, 'requested', effects);
    response.reply.resolve({ kind: 'interrupted' });
  }

  private interrupt(active: ActiveTurn, reason: 'requested' | 'shutdown', effects: DispatcherEffect[]): void {
    if (active.interruption !== undefined) return;
    active.interruption = reason;
    const { abort, turn, phase } = active;
    this.ancillary(() => {
      abort.abort();
      if (phase === 'running') this.dependencies.runner.interrupt(turn);
    }, effects);
  }

  private failure(phase: DispatchFailure['phase'], event: AcceptedEvent, error: unknown, effects: DispatcherEffect[]): void {
    this.ancillary(() => this.dependencies.onFailure({ phase, event, error }), effects);
  }

  private ancillary(action: () => void | Promise<void>, effects: DispatcherEffect[]): void {
    const id = ++this.nextId;
    this.ancillaryEffects.add(id);
    effects.push(effect(action, (result) => ({ kind: 'effect_completed', id, result })));
  }

  private recordEffectError(error: unknown): void {
    if (this.shutdown !== undefined && this.shutdown.phase !== 'closed') this.shutdown.errors.push(error);
    else this.effectErrors.push(error);
  }

  private busy(): boolean {
    return this.ancillaryEffects.size > 0
      || [...this.eventAdmissions.values()].some((admission) => admission.phase === 'saving')
      || [...this.active.values()].some((active) => active.launchPending || active.phase === 'starting' || active.phase === 'reading'
        || active.phase === 'settling' && (active.save === 'waiting' || active.save === 'saving' || active.save === 'retrying') || active.progress.size > 0);
  }

  private advanceShutdown(effects: DispatcherEffect[]): void {
    const stop = this.shutdown;
    if (stop?.phase !== 'draining' || this.busy() || [...this.active.values()].some((active) => active.requests.size > 0)) return;
    stop.phase = 'replies';
    // 解決した accepted/終了の返答を呼出側が受け取ってから、通信を閉じる。
    effects.push(effect(() => undefined, () => ({ kind: 'shutdown_drained' })));
  }
}
