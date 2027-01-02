import { conflictsWithWebOperation, eventRequestKey, WebOperationConflictError, webOperationEventId, webOperationEventIdFromRequest, webOperationKey } from '../../core/daemon/webOperation.js';
import { createHash } from 'node:crypto';
import { DirectorRegistrationProgressSchema, type DirectorRegistrationProgress } from '../../core/daemon/goalRegistration.js';
import { lstat, opendir, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { reportDaemonError } from './diagnostics.js';
import { currentIpcTiming } from '../../shared/utils/ipc-request-timing.js';
import { conversationMessage, transcriptResultOf, usesProposalResultForTranscript, type TurnIdentity, type TurnResult } from '../../core/daemon/messages.js';
import { isDirectorDelegation, type ManagerDelegationRef } from '../../core/daemon/managerResult.js';
import type { AcceptedEvent } from '../../core/daemon/events.js';
import { CONVERSATION_PAGE_SIZE, type ConversationHistoryCursor } from '../../shared/conversations/history.js';
import { CLEAR_COMMAND } from '../../shared/conversations/commands.js';
import type { ConversationTurn, ConversationTurnPage, ConversationTurns, EventRestoreProgress, EventStore, StoredEvent } from '../../core/daemon/ports.js';
import { conversationId as idForAssignment } from '../conversations/identity.js';
import type { ConversationAssignment } from '../conversations/schema.js';
import { AcceptedEventSchema, EventRecordSchema, EventRecordWriteSchema, isRetiredWatchEvent, isRetiredProposalEvent, isLegacyDirectorRegistration, storedStandaloneInboxAnswer, TurnResultSchema, StoredTurnSchema, type EventRecord } from './eventRecord.js';
import { ensurePrivateDirectory, hasCode, readEntirePrivateFile, syncPrivateDirectory } from './privateFile.js';
import { readForSettlement } from './io.js';
import { FileAsyncLock, waitWithSignal, type DaemonSaveAttempt, type MeasureSaveWrite } from './lock.js';
import { ConversationStateStore } from './conversationStateStore.js';
import { DaemonPersistedFiles } from './persistedFiles.js';
import { restoreLegacyGoalProposalRequest } from './legacyGoalProposalHistory.js';

async function eventFileIdentity(path: string) {
  try { return await lstat(path, { bigint: true }); }
  catch (error) { if (hasCode(error, 'ENOENT')) return undefined; throw error; }
}

const fileKey = (id: string): string => createHash('sha256').update(id).digest('hex');
const directorId = idForAssignment({ kind: 'daemon' });
interface IndexedConversationEvent {
  path: string;
  sequence: number;
  operationId: string;
  hasMessage: boolean;
  hasSettledResult: boolean;
  hasVisibleResult: boolean;
  clearsHistory: boolean;
}

interface ConversationEventIndex {
  events: Map<string, IndexedConversationEvent>;
  ordered: IndexedConversationEvent[] | undefined;
  clearedThrough?: number;
}
interface ManagerHistoryRetention {
  owners: Set<symbol>;
  turns: Map<string, ConversationTurn>;
}

function toConversationTurn(record: EventRecord): ConversationTurn {
  const { event } = record;
  const command = event.event.kind === 'human_command' && event.event.command.kind === 'message' ? event.event.command : undefined;
  const legacyRequest = command?.goalProposalRequest === undefined ? restoreLegacyGoalProposalRequest(event) : undefined;
  const goalProposalRequest = command?.goalProposalRequest ?? legacyRequest;
  const message = conversationMessage(event.event);
  return { operationId: event.operationId, ...(message === undefined ? {} : { message }),
    ...(goalProposalRequest === undefined ? {} : { goalProposalRequest, ...(event.proposalImages === undefined ? {} : { proposalImages: event.proposalImages }) }),
    acceptedSequence: event.acceptedSequence, pending: record.state === 'queued',
    ...(event.event.kind === 'human_command' && (event.event.command.kind === 'delete_director_goal'
      || event.event.command.kind === 'delete_goal' && event.event.command.repositoryDirectory !== undefined)
      ? { retainResultAfterClear: true } : {}),
    ...(record.state === 'settled' ? { outcome: record.result.outcome } : {}),
    ...(record.state === 'settling' && usesProposalResultForTranscript(record.result.outcome) ? { suppressProposalNotice: true } : {}) };
}

function toDirectorDelegation(record: EventRecord) {
  const { event, state } = record;
  if (!isDirectorDelegation(event)) throw new Error('Stored director delegation identity mismatch');
  const outcome = state === 'settled' || state === 'settling' ? record.result.outcome : undefined;
  const result = outcome?.kind === 'completed' ? outcome.result : outcome;
  let reply = result !== undefined && 'message' in result ? result.message ?? null : null;
  if (record.registration?.state === 'returned') {
    if (event.event.registration === undefined || record.registration.decision?.kind !== 'return') {
      throw new Error('Returned director registration requires the approved proposal and return reason');
    }
    reply = JSON.stringify({ state: 'returned', proposal: event.event.registration, reason: record.registration.decision.reason });
  }
  return {
    operationId: event.operationId, managerId: event.conversationId, requestedAt: event.occurredAt, origin: event.event.origin ?? null,
    request: event.event.text, state, outcome: result?.kind ?? null,
    reply,
  };
}
function summarizeDirectorDelegation(record: EventRecord) {
  const { request, reply, ...details } = toDirectorDelegation(record);
  return { ...details, requestPreview: truncateUtf8(request, 384).value, requestBytes: Buffer.byteLength(request),
    replyPreview: reply === null ? null : truncateUtf8(reply, 384).value, replyBytes: reply === null ? null : Buffer.byteLength(reply) };
}

export class FileEventStore implements EventStore, ConversationTurns {
  private readonly directory: string;
  private readonly ids = new Map<string, string>();
  private readonly requests = new Map<string, string>();
  private readonly sequences = new Map<number, string>();
  private readonly byConversation = new Map<string, ConversationEventIndex>();
  private readonly directorDelegations = new Map<string, { path: string; sequence: number; managerId: string }>();
  private readonly directorObservations = new Map<string, string>();
  private readonly knownFiles = new Map<string, EventRecord['state']>();
  private readonly settledTurns = new Map<string, ConversationTurn>();
  private readonly managerHistories = new Map<string, ManagerHistoryRetention>();
  private readonly lock = new FileAsyncLock();
  private readonly conversations: ConversationStateStore;
  private readonly files: DaemonPersistedFiles;
  private lastSequence = 0;
  private indexReady = false;
  private initialHistory?: Promise<{ conversationId?: string; turns: Map<string, ConversationTurn> }>;
  private pagePreparation?: Promise<void>;
  private pagePreparationFailed = false;

  constructor(configDirectory: string, private readonly routing?: {
    permits(assignment: ConversationAssignment, id: string): Promise<boolean>;
  }) {
    this.directory = join(configDirectory, 'daemon-events');
    this.conversations = new ConversationStateStore(configDirectory);
    this.files = new DaemonPersistedFiles(configDirectory);
  }

  private exclusive<T>(action: (attempt: DaemonSaveAttempt) => Promise<T>,
    { signal = new AbortController().signal, retryIo, recoverCommittedReleaseIo }:
      { signal?: AbortSignal; retryIo?: true; recoverCommittedReleaseIo?: true } = {}): Promise<T> {
    return this.lock.save([join(this.directory, '.lock')], { signal, operation: 'events', retryIo, recoverCommittedReleaseIo }, action);
  }

  private async read(path: string): Promise<EventRecord> {
    const record = await this.readStored(path);
    if (record === undefined) throw new Error(`Missing stored event: ${path}`);
    return record;
  }

  // The rollback in accept() unlinks after releasing the lock, so a file
  // another instance has just confirmed in refresh() can still disappear
  // before it is read. Callers that iterate stored events tolerate the
  // disappearance through this variant instead of failing the whole read.
  private async readStored(path: string): Promise<EventRecord | undefined> {
    const content = await readEntirePrivateFile(path);
    if (content === undefined) return undefined;
    const input: unknown = JSON.parse(content.toString('utf8'));
    const record = EventRecordSchema.parse(input);
    if (path !== this.path(record.event.eventId)) throw new Error('Stored event identity mismatch');
    if (record.state === 'running') this.assertTurn(record.event, record.turn);
    if (record.state === 'settling' || record.state === 'settled') this.assertResult(record.event, record.result);
    const event = await this.restoreStandaloneInboxAnswer(record.event);
    if (record.state === 'settling' || record.state === 'settled') return { ...record, event, result: { ...record.result, event } };
    return { ...record, event };
  }

  private async restoreStandaloneInboxAnswer(saved: AcceptedEvent): Promise<AcceptedEvent> {
    const answer = storedStandaloneInboxAnswer(saved);
    if (answer === undefined || saved.event.kind !== 'director_message' || this.routing === undefined) return saved;
    const savedAssignment = (await this.conversations.read(saved.conversationId))?.state.assignment;
    if (savedAssignment === undefined || savedAssignment.kind === 'daemon') return saved;
    const repositories = savedAssignment.kind === 'repository' ? [savedAssignment.repositoryDirectory]
      : await this.files.readWorkspaceRepositories(savedAssignment.workspaceId);
    // 保存済み assignment は探索候補であり、現在の配送先を保証しない。
    for (const repository of repositories) {
      let inboxDirectory: string;
      try {
        if (!await this.routing.permits({ kind: 'repository', repositoryDirectory: repository }, saved.conversationId)) continue;
        inboxDirectory = await this.files.inboxDirectory(repository);
      } catch (error) { if (hasCode(error, 'ENOENT')) continue; throw error; }
      const expected = `standalone-answer-${createHash('sha256').update(JSON.stringify([inboxDirectory, answer.questionId])).digest('hex')}`;
      // 旧 inbox の createdAt は回答日時とは別に採番される。
      if (saved.eventId === expected) return { ...saved, event: { ...saved.event, inquiryAnswer: answer } };
    }
    return saved;
  }

  private path(eventId: string): string { return join(this.directory, `${fileKey(eventId)}.json`); }

  retainHistory(conversationId: string): () => void {
    let history = this.managerHistories.get(conversationId);
    if (history === undefined) {
      history = { owners: new Set<symbol>(), turns: new Map<string, ConversationTurn>() };
      this.managerHistories.set(conversationId, history);
    }
    const retained = history;
    const owner = Symbol();
    retained.owners.add(owner);
    return () => {
      retained.owners.delete(owner);
      if (retained.owners.size === 0 && this.managerHistories.get(conversationId) === retained) {
        retained.turns.clear();
        this.managerHistories.delete(conversationId);
      }
    };
  }

  private index(record: EventRecord, path: string): void {
    const { event } = record;
    const request = eventRequestKey(event);
    const previous = this.requests.get(request);
    const sequence = this.sequences.get(event.acceptedSequence);
    if (previous !== undefined && previous !== path || sequence !== undefined && sequence !== event.eventId) throw new Error('Conflicting stored event index');
    this.ids.set(event.eventId, path);
    this.requests.set(request, path);
    this.sequences.set(event.acceptedSequence, event.eventId);
    let conversation = this.byConversation.get(event.conversationId);
    if (conversation === undefined) {
      conversation = { events: new Map(), ordered: undefined };
      this.byConversation.set(event.conversationId, conversation);
    }
    const message = conversationMessage(event.event);
    const outcome = record.state === 'settled' ? record.result.outcome : undefined;
    const result = outcome === undefined || outcome.kind === 'deferred' ? undefined : transcriptResultOf(outcome);
    const clearsHistory = message?.trim() === CLEAR_COMMAND && outcome?.kind === 'completed' && outcome.result.kind === 'notice';
    const indexed = conversation.events.get(event.eventId);
    const hasProposalRequest = event.event.kind === 'human_command' && event.event.command.kind === 'message'
      && event.event.command.goalProposalRequest !== undefined;
    const visibility = { hasMessage: message !== undefined || hasProposalRequest, hasSettledResult: result !== undefined,
      hasVisibleResult: result !== undefined && (result.kind === 'goal_registered' || result.message !== ''), clearsHistory };
    if (indexed === undefined) {
      conversation.events.set(event.eventId, { path, sequence: event.acceptedSequence, operationId: event.operationId, ...visibility });
      conversation.ordered = undefined;
    } else {
      Object.assign(indexed, visibility);
    }
    if (clearsHistory && (conversation.clearedThrough === undefined || event.acceptedSequence > conversation.clearedThrough)) {
      conversation.clearedThrough = event.acceptedSequence;
    }
    if (isDirectorDelegation(event)) {
      this.directorDelegations.set(event.operationId, { path, sequence: event.acceptedSequence, managerId: event.conversationId });
    } else if (event.conversationId === directorId && event.event.kind === 'watch_observation'
      && event.event.observation.kind === 'director_state_changed') {
      this.directorObservations.set(event.operationId, path);
    }
    this.lastSequence = Math.max(this.lastSequence, event.acceptedSequence);
    this.knownFiles.set(path, record.state);
    if (event.conversationId === directorId) this.cacheSettledTurn(path, record, this.settledTurns);
  }

  private cacheSettledTurn(path: string, record: EventRecord, cache: Map<string, ConversationTurn>): ConversationTurn | undefined {
    // 他のストアが更新する登録進捗は履歴に含まれず、settled の結果は確定後に変わらない。
    if (record.state !== 'settled') return undefined;
    const turn = toConversationTurn(record);
    cache.set(path, turn);
    return turn;
  }

  private async eventPaths(): Promise<string[]> {
    const names = await readdir(this.directory);
    return names.filter((name) => name.endsWith('.json')).map((name) => join(this.directory, name));
  }

  // Fresh turn processes have no event index. Do not monopolize the daemon-wide
  // lock while reading and decoding the entire archive. Only settled history is
  // immutable; refresh still reconciles removals, new files and mutable events.
  private async prepareHistory(signal?: AbortSignal, conversationId?: string, cache?: Map<string, ConversationTurn>) {
    signal?.throwIfAborted();
    // The first batch populates knownFiles before the rest of the archive is ready.
    // Cancelling one reader must not cancel the scan for the others.
    if (!this.indexReady) {
      const initial = this.scanInitialHistory(conversationId);
      const prepared = await (signal === undefined ? initial : waitWithSignal(initial, signal));
      if (prepared.conversationId === conversationId) return prepared.turns;
    }
    if (conversationId === undefined) return new Map<string, ConversationTurn>();
    const paths = [...(this.byConversation.get(conversationId)?.events.values() ?? [])].map(({ path }) => path)
      .filter((path) => !cache?.has(path) && this.knownFiles.get(path) === 'settled');
    return this.prefetchSettled(paths, conversationId);
  }

  private scanInitialHistory(conversationId?: string, recordProgress?: EventRestoreProgress) {
    return this.initialHistory ??= this.prepareInitialHistory(conversationId, recordProgress)
      .finally(() => { this.initialHistory = undefined; });
  }

  private async prepareInitialHistory(conversationId: string | undefined, recordProgress: EventRestoreProgress | undefined) {
    await ensurePrivateDirectory(this.directory);
    const turns = await this.prefetchSettled(await this.eventPaths(), conversationId, recordProgress);
    this.indexReady = true;
    return { conversationId, turns };
  }

  private async prefetchSettled(paths: string[], conversationId: string | undefined, recordProgress?: EventRestoreProgress) {
    const turns = new Map<string, ConversationTurn>();
    const batchSize = 8;
    for (let offset = 0; offset < paths.length; offset += batchSize) {
      const batch = await Promise.all(paths.slice(offset, offset + batchSize).map(async (path) => {
        const before = await eventFileIdentity(path);
        if (!before) return undefined;
        const record = await this.readStored(path);
        return record?.state === 'settled' ? { path, before, record } : undefined;
      }));
      const settled = batch.filter((entry) => entry !== undefined);
      if (settled.length > 0) {
        await this.exclusive(async () => {
          const current = await Promise.all(settled.map(({ path }) => eventFileIdentity(path)));
          for (const [index, { path, before, record }] of settled.entries()) {
            const after = current[index];
            if (!after || after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs) continue;
            if (!this.knownFiles.has(path)) this.index(record, path);
            if (record.event.conversationId === conversationId && conversationId !== directorId) turns.set(path, toConversationTurn(record));
          }
        });
      }
      await recordProgress?.();
    }
    return turns;
  }

  async readTurns(conversationId: string): ReturnType<ConversationTurns['readTurns']> {
    const retained = this.managerHistories.get(conversationId);
    const cache = conversationId === directorId ? this.settledTurns : retained?.turns;
    const timing = currentIpcTiming();
    const prepared = await this.prepareHistory(undefined, conversationId, cache);
    timing?.mark('eventStoreLockRequested');
    const turns = await this.exclusive(async () => {
      timing?.mark('eventStoreLockAcquired');
      await this.refresh();
      timing?.mark('eventStoreIndexUpdated');
      const history: ConversationTurn[] = [];
      const index = this.byConversation.get(conversationId);
      if (index === undefined) return history;
      for (const { path } of [...index.events.values()]) {
        const settled = cache?.get(path) ?? prepared.get(path);
        if (settled !== undefined) {
          if (prepared.has(path) && retained !== undefined && this.managerHistories.get(conversationId) === retained) retained.turns.set(path, settled);
          history.push(settled);
          continue;
        }
        const record = await this.readStored(path);
        if (record === undefined) {
          this.forget(path);
          continue;
        }
        const active = conversationId === directorId || retained !== undefined && this.managerHistories.get(conversationId) === retained;
        history.push(active && cache !== undefined ? this.cacheSettledTurn(path, record, cache) ?? toConversationTurn(record) : toConversationTurn(record));
      }
      return history.sort((left, right) => left.acceptedSequence - right.acceptedSequence);
    });
    return structuredClone(turns);
  }

  knownClearBoundary(conversationId: string): number | undefined {
    return this.byConversation.get(conversationId)?.clearedThrough;
  }

  async readTurnPage<T>(conversationId: string, before: ConversationHistoryCursor | undefined,
    reportedOperations: Pick<ReadonlySet<string>, 'has'>, select: (turn: ConversationTurn, includeResult: boolean) => Promise<readonly T[]>): Promise<ConversationTurnPage<T>> {
    if (!this.indexReady) {
      this.pagePreparation ??= this.prepareHistory().then(() => { this.pagePreparationFailed = false; }, (error: unknown) => {
        this.pagePreparationFailed = true;
        reportDaemonError(error);
      }).finally(() => { this.pagePreparation = undefined; });
      return { status: this.pagePreparationFailed ? 'unavailable' : 'preparing', entries: [], hasOlder: false,
        clearedThrough: this.knownClearBoundary(conversationId) };
    }
    const timing = currentIpcTiming();
    timing?.mark('eventStoreLockRequested');
    return this.exclusive(async () => {
      timing?.mark('eventStoreLockAcquired');
      await this.refresh();
      timing?.mark('eventStoreIndexUpdated');
      const index = this.byConversation.get(conversationId);
      if (index === undefined) return { status: 'ready', entries: [], hasOlder: false };
      const events = index.ordered ??= [...index.events.values()].sort((left, right) => left.sequence - right.sequence);
      const { clearedThrough } = index;
      const cache = conversationId === directorId ? this.settledTurns : this.managerHistories.get(conversationId)?.turns;
      let end = events.length;
      if (before !== undefined) {
        let start = 0;
        while (start < end) {
          const middle = Math.floor((start + end) / 2);
          const sequence = events[middle]!.sequence;
          if (sequence < before.sequence || sequence === before.sequence && before.reply) start = middle + 1;
          else end = middle;
        }
      }
      const newest: T[] = [];
      for (let position = end - 1; position >= 0 && newest.length <= CONVERSATION_PAGE_SIZE; position--) {
        const { path, sequence, operationId, hasMessage, hasSettledResult, hasVisibleResult } = events[position]!;
        if (clearedThrough !== undefined && sequence < clearedThrough) break;
        const includeResult = sequence !== before?.sequence && (hasVisibleResult || hasSettledResult && reportedOperations.has(operationId));
        if (!hasMessage && !includeResult) continue;
        const cached = cache?.get(path);
        const record = cached === undefined ? await this.readStored(path) : undefined;
        const turn = cached ?? (record === undefined ? undefined : toConversationTurn(record));
        if (turn === undefined) continue;
        const selected = await select(turn, includeResult);
        for (let offset = selected.length - 1; offset >= 0; offset--) newest.push(selected[offset]!);
      }
      return { status: 'ready', entries: newest.slice(0, CONVERSATION_PAGE_SIZE).reverse(),
        hasOlder: newest.length > CONVERSATION_PAGE_SIZE, clearedThrough };
    });
  }

  private async readWebOperation(id: string) {
    return this.exclusive(async () => {
      // Reading under the same lock excludes renamed records whose directory sync is still pending.
      const record = await this.readStored(this.path(webOperationEventId(id)));
      if (record !== undefined && eventRequestKey(record.event) !== webOperationKey(id)) {
        throw new Error('Stored Director Web operation identity mismatch');
      }
      return record;
    });
  }

  async readWebAcceptance(id: string) {
    const record = await this.readWebOperation(id);
    // A queued file can remain if both the original directory sync and its rollback failed.
    return record?.state === 'queued' ? undefined : record?.event;
  }

  async readQueuedWebOperation(id: string) {
    const record = await this.readWebOperation(id);
    return record?.state === 'queued' ? record.event : undefined;
  }

  async directorInquiryReminderStatus(eventId: string): Promise<'pending' | 'delivered' | 'retry'> {
    const record = await this.readStored(this.path(eventId));
    if (record === undefined) return 'retry';
    if (record.event.conversationId !== directorId || record.event.event.kind !== 'director_inquiry_reminder') {
      throw new Error('Stored Director inquiry reminder identity mismatch');
    }
    if (record.state !== 'settled') return 'pending';
    const { outcome } = record.result;
    // An empty reply confirms that a matching structured notification was already saved.
    return outcome.kind === 'completed' && outcome.result.kind === 'reply' ? 'delivered' : 'retry';
  }

  async readDashboardOperationResult(conversationId: string, operationId: string, eventId: string) {
    // The admission receipt identifies one atomically persisted record.
    const record = await this.readStored(this.path(eventId));
    if (record === undefined || record.event.conversationId !== conversationId || record.event.operationId !== operationId) return undefined;
    const { event } = record.event;
    const command = event.kind === 'human_command' ? event.command : undefined;
    const goalExecution = (command?.kind === 'pause_goal' || command?.kind === 'resume_goal') && command.repositoryDirectory !== undefined
      ? { goalId: command.goalId, repositoryDirectory: command.repositoryDirectory } : undefined;
    const goalDeletion = event.kind === 'human_command' && command?.kind === 'delete_director_goal'
      && conversationId === directorId && record.event.source === 'tui' && event.speaker.namespace !== 'agent'
      && webOperationEventIdFromRequest(record.event.requestId) !== undefined;
    if (event.kind !== 'inquiry_answer' && command?.kind !== 'approve_summary' && command?.kind !== 'dismiss_summary'
      && command?.kind !== 'verify_summary_quint' && goalExecution === undefined && !goalDeletion) return undefined;
    const inquiry = event.kind === 'inquiry_answer'
      ? { target: event.command.target, questionId: event.command.questionId, answer: event.command.answer } : undefined;
    return { inquiry, goalExecution, outcome: record.state === 'settled' ? record.result.outcome : undefined };
  }

  async readDirectorDelegations(offset: number, limit: number, managerId: string | undefined, signal: AbortSignal, order?: 'newest_first') {
    await this.prepareHistory(signal);
    return this.exclusive(async () => {
      signal.throwIfAborted();
      await this.refresh();
      const candidates = [...this.directorDelegations.values()].filter((entry) => managerId === undefined || entry.managerId === managerId)
        .sort((left, right) => order === 'newest_first' ? right.sequence - left.sequence : left.sequence - right.sequence);
      const entries: ReturnType<typeof summarizeDirectorDelegation>[] = [];
      let totalCount = candidates.length;
      for (const { path } of candidates.slice(offset, offset + limit)) {
        signal.throwIfAborted();
        const record = await this.readStored(path);
        if (record === undefined) {
          totalCount--;
          this.forget(path);
          continue;
        }
        entries.push(summarizeDirectorDelegation(record));
      }
      return { entries, totalCount };
    });
  }

  async readPendingDirectorResults(candidates: readonly ManagerDelegationRef[], signal: AbortSignal) {
    await this.prepareHistory(signal);
    return this.exclusive(async () => {
      signal.throwIfAborted();
      await this.refresh();
      const results = [];
      for (const candidate of candidates) {
        signal.throwIfAborted();
        const entry = this.directorDelegations.get(candidate.operationId);
        if (entry?.managerId !== candidate.managerId) continue;
        const record = await this.readStored(entry.path);
        if (record === undefined) {
          this.forget(entry.path);
          continue;
        }
        if ((record.state === 'settled' || record.state === 'settling') && record.result.outcome.kind !== 'deferred') results.push(candidate);
      }
      return results;
    });
  }

  async readDirectorDelegation(operationId: string, signal: AbortSignal) {
    const record = await this.readDirectorDelegationRecord(operationId, signal);
    return record === undefined ? undefined : toDirectorDelegation(record);
  }

  async readDirectorDelegationEvent(operationId: string, signal: AbortSignal, scope?: 'settlement') {
    const record = await this.readDirectorDelegationRecord(operationId, signal, scope);
    if (record === undefined) return undefined;
    if (!isDirectorDelegation(record.event)) throw new Error('Stored director delegation identity mismatch');
    return record.event;
  }

  async readDirectorRegistration(operationId: string, signal: AbortSignal, scope?: 'settlement'): Promise<DirectorRegistrationProgress | undefined> {
    const record = await this.readDirectorDelegationRecord(operationId, signal, scope);
    if (record === undefined || record.event.event.kind !== 'director_message' || record.event.event.registration === undefined) {
      throw new Error('Approved director proposal required');
    }
    return record.registration;
  }

  async saveDirectorRegistration(operationId: string, progress: DirectorRegistrationProgress, measureWrite?: MeasureSaveWrite): Promise<void> {
    const value = DirectorRegistrationProgressSchema.parse(progress);
    await this.exclusive(async (attempt) => {
      await this.refresh();
      const entry = this.directorDelegations.get(operationId);
      if (entry === undefined) throw new Error('Missing director registration event');
      const record = await this.read(entry.path);
      if (record.event.event.kind !== 'director_message' || record.event.event.registration === undefined) {
        throw new Error('Approved director proposal required');
      }
      await this.write({ ...record, registration: value }, attempt, measureWrite);
    }, { retryIo: true });
  }

  withDirectorRegistrationLock<T>(operationId: string, signal: AbortSignal, action: (measureWrite: MeasureSaveWrite) => Promise<T>): Promise<T> {
    return this.lock.save([join(this.directory, `registration-${fileKey(operationId)}.lock`)],
      { signal, operation: 'director-registration', acquisitionOnly: true, retryIo: true }, ({ measureWrite }) => action(measureWrite));
  }

  private async readDirectorDelegationRecord(operationId: string, signal: AbortSignal, scope?: 'settlement') {
    const prepare = () => this.prepareHistory(signal);
    if (scope === 'settlement') await readForSettlement(prepare);
    else await prepare();
    const read = async () => {
      signal.throwIfAborted();
      await this.refresh();
      const entry = this.directorDelegations.get(operationId);
      return entry === undefined ? undefined : this.read(entry.path);
    };
    return this.exclusive(() => scope === 'settlement' ? readForSettlement(read) : read(), { signal });
  }

  async readDirectorObservation(operationId: string, signal: AbortSignal) {
    await this.prepareHistory(signal);
    return this.exclusive(async () => {
      signal.throwIfAborted();
      await this.refresh();
      const path = this.directorObservations.get(operationId);
      if (path === undefined) return undefined;
      const { event } = (await this.read(path)).event;
      if (event.kind !== 'watch_observation' || event.observation.kind !== 'director_state_changed') {
        throw new Error('Stored director observation identity mismatch');
      }
      return event.observation;
    }, { signal });
  }

  private async refresh(): Promise<void> {
    // The file lock has already created the directory. Read names in one async
    // operation instead of yielding once per directory entry while holding it.
    const present = new Set(await this.eventPaths());
    // A file another instance indexed can disappear afterwards (the
    // rollback in accept() unlinks after releasing the lock). Drop index
    // entries whose file is gone before registering new files: a new
    // event may reuse the vanished event's sequence or request key, and
    // registering it against the stale entry would throw a conflict.
    for (const path of this.knownFiles.keys()) {
      if (!present.has(path)) this.forget(path);
    }
    for (const path of present) {
      if (!this.knownFiles.has(path)) {
        const record = await this.readStored(path);
        if (record === undefined) continue;
        this.index(record, path);
      }
    }
    this.indexReady = true;
  }

  private forget(path: string): void {
    this.knownFiles.delete(path);
    this.settledTurns.delete(path);
    for (const history of this.managerHistories.values()) history.turns.delete(path);
    const removedIds = new Set<string>();
    for (const [eventId, candidate] of this.ids) {
      if (candidate === path) {
        this.ids.delete(eventId);
        removedIds.add(eventId);
      }
    }
    for (const [request, candidate] of this.requests) {
      if (candidate === path) this.requests.delete(request);
    }
    if (removedIds.size === 0) return;
    for (const [sequence, eventId] of this.sequences) {
      if (!removedIds.has(eventId)) continue;
      this.sequences.delete(sequence);
    }
    for (const [id, entry] of this.directorDelegations) if (entry.path === path) this.directorDelegations.delete(id);
    for (const [id, entry] of this.directorObservations) if (entry === path) this.directorObservations.delete(id);
    for (const [conversationId, conversation] of this.byConversation) {
      let removedClear = false;
      for (const eventId of removedIds) {
        const entry = conversation.events.get(eventId);
        if (entry === undefined) continue;
        conversation.events.delete(eventId);
        conversation.ordered = undefined;
        if (entry.clearsHistory && entry.sequence === conversation.clearedThrough) removedClear = true;
      }
      if (conversation.events.size === 0) this.byConversation.delete(conversationId);
      else if (removedClear) {
        conversation.clearedThrough = undefined;
        for (const entry of conversation.events.values()) {
          if (entry.clearsHistory && (conversation.clearedThrough === undefined || entry.sequence > conversation.clearedThrough)) {
            conversation.clearedThrough = entry.sequence;
          }
        }
      }
    }
  }

  private async write(record: EventRecord, attempt: DaemonSaveAttempt, measureWrite?: MeasureSaveWrite): Promise<void> {
    const content = JSON.stringify(EventRecordWriteSchema.parse(record));
    const path = this.path(record.event.eventId);
    await attempt.writeFile(path, content, measureWrite);
  }

  async accept(input: AcceptedEvent): ReturnType<EventStore['accept']> {
    // 呼出し元が await 中に変更しても、受付内容は変えない。
    const event = AcceptedEventSchema.parse(JSON.parse(JSON.stringify(input)) as unknown);
    const webEventId = webOperationEventIdFromRequest(event.requestId);
    if (webEventId !== undefined) {
      if (webEventId !== event.eventId) throw new Error('Invalid Director Web event identity');
      return this.lock.save([join(this.directory, '.lock')], {
        signal: new AbortController().signal, operation: 'web-accept', acquisitionOnly: true,
        reportCommittedReleaseFailure: (error) => {
          reportDaemonError(new Error(`Could not release the lock after committing a Director Web operation: ${getErrorMessage(error)}`));
        },
      }, (attempt) => this.acceptRecord(event, attempt, async (record) => {
        try { await this.write(record, attempt); }
        catch (error) {
          // Directory sync is part of durable acceptance. Roll back before receipt readers can acquire the lock.
          await this.rollbackAcceptance(event.eventId);
          throw error;
        }
      }));
    }

    let writing = false;
    try {
      return await this.exclusive((attempt) => this.acceptRecord(event, attempt, async (record) => {
        writing = true;
        try { await this.write(record, attempt); }
        catch (error) {
          if (attempt.signal.aborted && error === attempt.signal.reason) writing = false;
          throw error;
        }
      }), { retryIo: event.event.kind === 'manager_result' ? true : undefined, recoverCommittedReleaseIo: true });
    } catch (error) {
      if (writing) await this.rollbackAcceptance(event.eventId);
      throw error;
    }
  }

  private async acceptRecord(event: AcceptedEvent, attempt: DaemonSaveAttempt,
    write: (record: EventRecord) => Promise<void>): ReturnType<EventStore['accept']> {
    await this.refresh();
    const path = this.ids.get(event.eventId) ?? this.requests.get(eventRequestKey(event));
    if (path !== undefined) {
      const stored = await this.read(path);
      if (conflictsWithWebOperation(stored.event, event)) throw new WebOperationConflictError('Conflicting Director Web operation');
      if (stored.state === 'queued' && webOperationEventIdFromRequest(event.requestId) !== undefined) {
        // Retrying may adopt the file left by an earlier unconfirmed write.
        await attempt.write(() => syncPrivateDirectory(this.directory));
      }
      if (event.event.kind === 'director_message' && event.event.registration !== undefined
        && !isDeepStrictEqual(stored.event.event, event.event)) throw new Error('Conflicting approved director proposal');
      // 廃止した待機・実行中イベントを duplicate 経由で再びキューへ戻さない。
      const state = isRetiredWatchEvent(stored.event) && stored.state !== 'settling' ? 'settled' : stored.state;
      return { kind: 'duplicate', event: stored.event, state };
    }
    if (this.sequences.has(event.acceptedSequence)) throw new Error('Accepted sequence is already stored');
    const record: EventRecord = { state: 'queued', event };
    await write(record);
    this.index(record, this.path(event.eventId));
    return { kind: 'stored' };
  }

  private async rollbackAcceptance(eventId: string): Promise<void> {
    const path = this.path(eventId);
    await unlink(path).catch((error: unknown) => { if (!hasCode(error, 'ENOENT')) throw error; });
    this.forget(path);
  }

  private assertTurn(event: AcceptedEvent, turn: TurnIdentity): void {
    StoredTurnSchema.parse({ conversationId: turn.conversationId, operationId: turn.operationId, generation: turn.generation });
    if (event.conversationId !== turn.conversationId || event.operationId !== turn.operationId) throw new Error('Turn does not match stored event');
  }

  private assertResult(event: AcceptedEvent, result: TurnResult): void {
    this.assertTurn(event, result);
    if (!isDeepStrictEqual(event, result.event)) throw new Error('Result does not match stored event');
  }

  async markStarted(eventId: string, turn: TurnIdentity): Promise<void> {
    await this.exclusive(async (attempt) => {
      const record = await this.read(this.path(eventId));
      this.assertTurn(record.event, turn);
      if (record.state !== 'queued') {
        const stored = record.state === 'running' ? record.turn : record.result;
        if (stored.generation !== turn.generation) throw new Error('Conflicting started turn');
        return;
      }
      await this.write({ state: 'running', event: record.event, turn: { conversationId: turn.conversationId, operationId: turn.operationId, generation: turn.generation },
        ...(record.registration === undefined ? {} : { registration: record.registration }) }, attempt);
    }, { retryIo: true });
  }

  async saveResult(eventId: string, input: TurnResult): Promise<void> {
    await this.persistResult(eventId, input, 'require-started');
  }

  async saveResultIfStarted(eventId: string, input: TurnResult): Promise<boolean> {
    return this.persistResult(eventId, input, 'skip-queued');
  }

  async saveResultAfterStartFailure(eventId: string, input: TurnResult): Promise<void> {
    await this.persistResult(eventId, input, 'start-failed');
  }

  private async persistResult(eventId: string, input: TurnResult, mode: 'require-started' | 'skip-queued' | 'start-failed'): Promise<boolean> {
    const result = TurnResultSchema.parse(JSON.parse(JSON.stringify(input)) as unknown);
    if (mode === 'start-failed' && result.outcome.kind === 'completed') throw new Error('Completed result requires a successful start');
    return this.exclusive(async (attempt) => {
      const record = await this.read(this.path(eventId));
      this.assertResult(record.event, result);
      if ('result' in record) {
        if (!isDeepStrictEqual(record.result, result)) throw new Error('Conflicting stored result');
        return true;
      }
      if (record.state === 'queued') {
        if (mode === 'skip-queued') return false;
        if (mode === 'require-started') throw new Error('Result has no matching running turn');
      } else if (record.turn.generation !== result.generation) throw new Error('Result has no matching running turn');
      await this.write({ state: 'settling', event: record.event, result,
        ...(record.registration === undefined ? {} : { registration: record.registration }) }, attempt);
      return true;
    }, { retryIo: true });
  }

  async markSettled(eventId: string, input: TurnResult): Promise<void> {
    const result = TurnResultSchema.parse(JSON.parse(JSON.stringify(input)) as unknown);
    await this.exclusive(async (attempt) => {
      const record = await this.read(this.path(eventId));
      if (result.outcome.kind === 'deferred' && record.state === 'queued' && isDeepStrictEqual(record.event, result.event)) return;
      if (record.state !== 'settling' && record.state !== 'settled' || !isDeepStrictEqual(record.result, result)) throw new Error('Result was not saved before settlement');
      if (record.state === 'settling') await this.write(result.outcome.kind === 'deferred'
        ? { state: 'queued', event: record.event, ...(record.registration === undefined ? {} : { registration: record.registration }) } : { ...record, state: 'settled' }, attempt);
      const path = this.path(eventId);
      if (result.outcome.kind !== 'deferred' && this.knownFiles.has(path)) this.index({ ...record, state: 'settled' }, path);
    }, { retryIo: true });
  }

  async restore(recordProgress?: EventRestoreProgress): ReturnType<EventStore['restore']> {
    if (!this.indexReady) await this.scanInitialHistory(undefined, recordProgress);
    return this.exclusive(async () => {
      await this.refresh();
      return { lastAcceptedSequence: this.lastSequence, pending: this.pending(recordProgress) };
    });
  }

  async hasImageReference(conversationId: string, imageId: string, activeOnly = false): Promise<boolean> {
    return this.conversations.withConversationLock(conversationId, async () => this.exclusive(async () => {
      const state = activeOnly ? (await this.conversations.read(conversationId))?.state : undefined;
      if (state?.interruptedImageAttachmentIds?.includes(imageId)) return true;
      if (state?.session.sessionId !== null && state?.session.imageAttachmentIds?.includes(imageId)) return true;
      // Task 1 sessions did not record ownership. Preserve their accepted images until an explicit session switch.
      const legacySession = state !== undefined && state.session.sessionId !== null && state.session.imageAttachmentIds === undefined;
      await ensurePrivateDirectory(this.directory);
      for await (const entry of await opendir(this.directory)) {
        if (!entry.name.endsWith('.json')) continue;
        const record = await this.readStored(join(this.directory, entry.name));
        if (record === undefined) continue;
        const event = record.event.event;
        if ((!activeOnly || legacySession || record.state !== 'settled')
          && record.event.conversationId === conversationId
          && (event.kind === 'director_message' && event.imageAttachmentIds?.includes(imageId)
            || event.kind === 'human_command' && event.command.kind === 'message' && event.command.imageAttachmentIds?.includes(imageId))) return true;
      }
      return false;
    }));
  }

  async hasGoalRegistration(repositoryDirectory: string, goalId: string): Promise<boolean> {
    await ensurePrivateDirectory(this.directory);
    for await (const entry of await opendir(this.directory)) {
      if (!entry.name.endsWith('.json')) continue;
      const record = await this.read(join(this.directory, entry.name));
      const { event } = record.event;
      if (event.kind === 'goal_registered' && event.repositoryDirectory === repositoryDirectory && event.goalId === goalId) return true;
    }
    return false;
  }

  private async *pending(recordProgress: EventRestoreProgress | undefined): AsyncGenerator<StoredEvent> {
    let queuedWebRecordsSynced = false;
    for await (const entry of await opendir(this.directory)) {
      if (!entry.name.endsWith('.json')) continue;
      const record = await this.read(join(this.directory, entry.name));
      await recordProgress?.();
      if ((isRetiredWatchEvent(record.event) || isRetiredProposalEvent(record.event) && !isLegacyDirectorRegistration(record.event))
        && record.state !== 'settling') continue;
      if (record.state === 'settling') yield { ...record, state: 'settling' };
      else if (record.state === 'queued') {
        if (!queuedWebRecordsSynced && webOperationEventIdFromRequest(record.event.requestId) !== undefined) {
          // Restoring a queued operation also makes its receipt available through the dispatcher.
          await this.exclusive((attempt) => attempt.write(() => syncPrivateDirectory(this.directory)));
          await recordProgress?.();
          queuedWebRecordsSynced = true;
        }
        yield { state: 'queued', event: record.event };
      } else if (record.state === 'running') yield { state: 'running', event: record.event, turn: record.turn };
    }
  }
}
