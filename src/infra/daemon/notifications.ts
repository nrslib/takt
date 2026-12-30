import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, opendir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod/v4';
import { reportDaemonError } from './diagnostics.js';
import { DaemonStorageDeadlineError, PublishedFileSyncError, readForSettlement } from './io.js';
import { FileAsyncLock, type DaemonSaveAttempt } from './lock.js';
import { ensurePrivateDirectory, hasCode, preparePrivateFileWrite, PrivateFileWriteError, readEntirePrivateFile,
  syncPrivateDirectory, writePrivateFile } from './privateFile.js';
import { ProposalsSchema } from '../conversations/schema.js';

const managerId = z.string().regex(/^manager-[a-f0-9]{64}$/);
export const DirectorNotificationTargetSchema = z.union([
  z.object({ managerId, cwd: z.string().refine(isAbsolute), goalId: z.uuid(), inquiryId: z.uuid().optional() }).strict(),
  z.object({ managerId, inquiryId: z.uuid() }).strict(),
]);
export const DirectorNotificationSubjectSchema = z.object({
  key: z.string().min(1), state: z.string().min(1), target: DirectorNotificationTargetSchema.optional(),
}).strict();

const notification = z.object({ id: z.string().min(1).max(128), message: z.string().min(1), turnOperationId: z.string().min(1).optional(),
  conversationId: z.string().min(1).optional(),
  proposalEvent: z.object({ proposals: ProposalsSchema }).strict().optional(),
  subject: DirectorNotificationSubjectSchema.optional() }).strict();
const storedNotification = notification.extend({ clearOperationId: z.string().min(1).nullable().optional() });
export type DirectorNotification = Pick<z.infer<typeof notification>, 'id' | 'message' | 'proposalEvent'>;
export type DirectorNotificationSubject = NonNullable<z.infer<typeof notification>['subject']>;
type Notification = z.infer<typeof notification>;
const recoverySchema = z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/),
  stage: z.enum(['publishing', 'ready', 'accepted', 'dispatching', 'complete']) }).strict();
type NotificationRecovery = z.infer<typeof recoverySchema>;
const batchRecoverySchema = recoverySchema.extend({ stage: z.enum(['ready', 'sending', 'returned']) });
interface StoredNotice {
  value: Notification;
  recordedAt: string;
  savedAtNanoseconds: bigint;
}
interface NoticeMetadata {
  identity: string;
  recordedAt: string;
  savedAtNanoseconds: bigint;
}
const key = (value: string): string => createHash('sha256').update(value).digest('hex');
const MANAGER_RESULT_PREFIX = 'result-';
export const managerResultNotificationId = (operationId: string): string => `${MANAGER_RESULT_PREFIX}${operationId}`;
export function managerResultOperationId(notificationId: string): string | undefined {
  return notificationId.startsWith(MANAGER_RESULT_PREFIX) ? notificationId.slice(MANAGER_RESULT_PREFIX.length) : undefined;
}
/** 索引に保持する通知の合計サイズの上限。超えた分は保持せず、走査のたびに読み直す。 */
const MAX_CACHED_NOTIFICATION_BYTES = 16 * 1024 * 1024;
const fileIdentity = (info: BigIntStats): string =>
  `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`;

export class ManagerResultNotificationConflictError extends Error {
  constructor(notificationId: string) {
    super(`A different notification is already saved as ${notificationId}`);
  }
}

export class DaemonNotifications {
  private readonly directory: string;
  private readonly recoveryDirectory: string;
  private readonly lock = new FileAsyncLock();
  /** ディレクトリの stamp が変わらない間は、読み込み済みの通知を使い回す。 */
  private readonly index: { stamp: string | undefined; directoryId: string | undefined; values: Map<string, StoredNotice & { bytes: number; identity: string }>; cachedBytes: number; complete: boolean } = { stamp: undefined, directoryId: undefined, values: new Map(), cachedBytes: 0, complete: false };
  /** 走査同士が索引を同時に書き換えないよう、refresh() の実行を直列化するための待ち行列。 */
  private pending = Promise.resolve();
  /** save() が書き込むたびに進む。走査の開始後に進んでいたら、その走査は stamp を記録しない。 */
  private generation = 0;
  constructor(directory: string) {
    this.directory = join(directory, 'director-notifications');
    this.recoveryDirectory = join(directory, 'director-notification-recovery');
  }

  async save(input: Notification, signal: AbortSignal, duplicate?: 'match_content',
    recoveryMode?: 'notice' | 'history'): Promise<boolean> {
    const value = notification.parse(input);
    return this.lock.save([join(this.directory, '.lock')], {
      signal, operation: 'notification', retryIo: true, retryDirectorySyncFailure: true,
    }, async (attempt) => {
      const name = `${key(value.id)}.json`;
      const path = join(this.directory, name);
      const serialized = JSON.stringify(value);
      const digest = key(serialized);
      const recovery = recoveryMode === undefined ? undefined : await this.readRecovery(value.id);
      const previous = await this.readNotice(value.id);
      if (previous !== undefined) {
        if (JSON.stringify(previous.value) === serialized) {
          if (recovery?.digest === digest && recovery.stage === 'publishing') {
            await this.finishDirectorySynchronization(attempt, this.directory);
            await this.recordRecovery(attempt, value.id, { digest, stage: recoveryMode === 'history' ? 'complete' : 'ready' });
            attempt.markCommitted();
          }
          return false;
        }
        if (duplicate === 'match_content') {
          if (previous.value.message === value.message
            && isDeepStrictEqual(previous.value.subject?.target, value.subject?.target)) return false;
          throw new ManagerResultNotificationConflictError(value.id);
        }
        throw new Error('Notification ID reused with different content');
      }
      if (recovery !== undefined && recovery.digest !== digest) {
        if (duplicate === 'match_content') throw new ManagerResultNotificationConflictError(value.id);
        throw new Error('Notification ID reused with different content');
      }
      if (value.subject !== undefined) {
        for await (const saved of this.storedNotifications()) {
          if (saved.subject?.key === value.subject.key && saved.subject.state === value.subject.state) return false;
        }
      }
      if (recoveryMode === undefined) await attempt.writeFile(path, serialized);
      else {
        if (recovery === undefined) {
          await attempt.writePending(() => ensurePrivateDirectory(this.recoveryDirectory));
          await this.recordRecovery(attempt, value.id, { digest, stage: 'publishing' });
        }
        await attempt.writePending(() => syncPrivateDirectory(dirname(this.recoveryDirectory)));
        await attempt.writePending(preparePrivateFileWrite(path, serialized, reportDaemonError, true));
        if (recovery?.stage !== 'complete' && recovery?.stage !== 'dispatching') {
          await this.recordRecovery(attempt, value.id, { digest, stage: recoveryMode === 'history' ? 'complete' : 'ready' });
        }
        attempt.markCommitted();
      }
      this.generation += 1;
      this.index.stamp = undefined;
      const info = await this.metadata(path).catch((error: unknown) => {
        if (!hasCode(error, 'EIO')) throw error;
        // The notification is already durable, so the next scan can rebuild the index.
        reportDaemonError(error);
      });
      if (info !== undefined) this.retain(name, value, Buffer.byteLength(serialized), info);
      return true;
    });
  }

  async enqueue(input: Notification, signal: AbortSignal, prepare: (value: Notification) => (() => void) | Promise<() => void>): Promise<void> {
    const value = notification.parse(input);
    const digest = key(JSON.stringify(value));
    const saved = await this.readRecovery(value.id);
    if (saved?.digest !== digest || saved.stage === 'complete' || saved.stage === 'publishing') return;
    // Read the recipient before taking the shared notification lock.
    const enqueue = saved.stage === 'dispatching' ? undefined : await prepare(value);
    await this.lock.save([join(this.directory, '.lock')], { signal, operation: 'notification', retryIo: true }, async (attempt) => {
      const recovery = await this.readRecovery(value.id);
      if (recovery?.digest !== digest || recovery.stage === 'complete' || recovery.stage === 'publishing') return;
      if (recovery.stage === 'dispatching') {
        // The live attempt may have started. The Director can recover the notice from history.
        await this.finishDirectorySynchronization(attempt, this.recoveryDirectory);
        attempt.markCommitted();
        return;
      }
      if (recovery.stage === 'ready') await this.recordRecovery(attempt, value.id, { digest, stage: 'accepted' });
      else await this.finishDirectorySynchronization(attempt, this.recoveryDirectory);
      // Persist the handoff before the one-shot live dispatch. No write follows the callback.
      await this.recordBeforeDispatch(attempt, this.recoveryPath(value.id),
        JSON.stringify({ digest, stage: 'dispatching' }), JSON.stringify({ digest, stage: 'accepted' }));
      attempt.markCommitted();
      enqueue?.();
    });
  }

  async deliverTurnBatch(operationId: string, batch: readonly DirectorNotification[], deliver: () => Promise<void>): Promise<void> {
    if (batch.length === 0) return;
    const path = join(this.recoveryDirectory, `batch-${key(operationId)}.json`);
    const digest = key(JSON.stringify(batch));
    const signal = new AbortController().signal;
    const start = await this.lock.save([`${path}.lock`], { signal, operation: 'notification-batch', retryIo: true }, async (attempt) => {
      const bytes = await readForSettlement(() => readEntirePrivateFile(path));
      if (bytes !== undefined) {
        const saved = batchRecoverySchema.parse(JSON.parse(bytes.toString('utf8')));
        if (saved.digest !== digest) throw new Error('Notification batch content changed');
        if (saved.stage === 'returned') return false;
        if (saved.stage === 'sending') {
          reportDaemonError(`Cannot confirm Director Slack batch delivery: ${operationId}`);
          return false;
        }
        await this.finishDirectorySynchronization(attempt, this.recoveryDirectory);
      } else await attempt.writePending(() => syncPrivateDirectory(dirname(this.recoveryDirectory)));
      await this.recordBeforeDispatch(attempt, path, JSON.stringify({ digest, stage: 'sending' }), JSON.stringify({ digest, stage: 'ready' }));
      // This attempt owns the handoff even if the deadline passed during directory sync.
      attempt.markCommitted();
      return true;
    });
    if (!start) return;

    try { await deliver(); }
    catch (error) { reportDaemonError(error); return; }
    // A resolved request does not imply that Slack accepted every post.
    await this.lock.save([`${path}.lock`], { signal, operation: 'notification-batch', retryIo: true, retryDirectorySyncFailure: true },
      (attempt) => attempt.writeFile(path, JSON.stringify({ digest, stage: 'returned' })));
  }

  async canReplayProposal(id: string): Promise<boolean> {
    const recovery = await this.readRecovery(id);
    return recovery === undefined || recovery.stage === 'complete' || recovery.stage === 'dispatching';
  }

  private recoveryPath(id: string): string { return join(this.recoveryDirectory, `${key(id)}.json`); }

  private async readRecovery(id: string): Promise<NotificationRecovery | undefined> {
    const bytes = await readForSettlement(() => readEntirePrivateFile(this.recoveryPath(id)));
    return bytes === undefined ? undefined : recoverySchema.parse(JSON.parse(bytes.toString('utf8')));
  }

  private recordRecovery(attempt: DaemonSaveAttempt, id: string, state: NotificationRecovery): Promise<void> {
    return attempt.writePending(preparePrivateFileWrite(this.recoveryPath(id), JSON.stringify(state), reportDaemonError, true));
  }

  private async recordBeforeDispatch(attempt: DaemonSaveAttempt, path: string, handoff: string, pending: string): Promise<void> {
    try { await attempt.writePending(preparePrivateFileWrite(path, handoff, reportDaemonError, true)); }
    catch (error) {
      if (!(error instanceof PublishedFileSyncError || error instanceof DaemonStorageDeadlineError || hasCode(error, 'EIO')
        || error instanceof PrivateFileWriteError && error.directorySyncPending === true)) throw error;
      // The callback has not run. Undo a visible handoff while we still own the lock.
      try {
        const saved = await readEntirePrivateFile(path);
        if (saved?.toString('utf8') === handoff) {
          await writePrivateFile(path, pending, undefined, { directoryExists: true, reportPublication: true,
            reportCommittedCleanupFailure: reportDaemonError });
        }
      } catch (recoveryError) {
        // If rollback was published, the next attempt will synchronize it before dispatch.
        if (!(recoveryError instanceof PrivateFileWriteError && recoveryError.published && recoveryError.directorySyncPending === true)) {
          throw new AggregateError([error, recoveryError], 'Cannot restore pending notification dispatch');
        }
      }
      throw error;
    }
  }

  private finishDirectorySynchronization(attempt: DaemonSaveAttempt, directory: string): Promise<void> {
    return attempt.writePending(async () => {
      try { await syncPrivateDirectory(directory); }
      catch (error) {
        if (hasCode(error, 'EAGAIN')) throw new PublishedFileSyncError(error);
        throw error;
      }
    });
  }

  async *iterate(): AsyncGenerator<Notification> {
    for await (const { value } of this.refresh()) yield structuredClone(value);
  }

  async *iterateHistory(): AsyncGenerator<Notification & { recordedAt: string; savedAtNanoseconds: bigint }> {
    for await (const { value, recordedAt, savedAtNanoseconds } of this.refresh()) {
      yield { ...structuredClone(value), recordedAt, savedAtNanoseconds };
    }
  }

  async read(id: string): Promise<(Notification & { recordedAt: string }) | undefined> {
    const saved = await this.readNotice(id);
    return saved === undefined ? undefined : { ...saved.value, recordedAt: saved.recordedAt };
  }

  private async readNotice(id: string): Promise<StoredNotice | undefined> {
    const uuid = z.uuid().safeParse(id);
    const names = [`${key(id)}.json`, ...(uuid.success ? [`${uuid.data}.json`] : [])];
    for (const name of names) {
      const path = join(this.directory, name);
      const info = await this.metadata(path);
      if (info === undefined) continue;
      const content = await readEntirePrivateFile(path);
      if (content === undefined) throw new Error('Notification disappeared during read');
      const value = this.parseNotice(content);
      if (value.id !== id) throw new Error('Notification identity mismatch');
      return { value, recordedAt: info.recordedAt, savedAtNanoseconds: info.savedAtNanoseconds };
    }
    return undefined;
  }

  private parseNotice(content: Buffer): Notification {
    const value = storedNotification.parse(JSON.parse(content.toString('utf8')) as unknown);
    delete value.clearOperationId;
    return value;
  }

  /** 索引と待ち行列を使わず、保存済みの通知をディレクトリから直接読み取る。save() の重複確認専用。 */
  private async *storedNotifications(): AsyncGenerator<Notification> {
    await ensurePrivateDirectory(this.directory);
    for await (const entry of await opendir(this.directory)) {
      if (!entry.name.endsWith('.json')) continue;
      const content = await readEntirePrivateFile(join(this.directory, entry.name));
      if (content === undefined) throw new Error('Notification disappeared during read');
      const value = this.parseNotice(content);
      if (entry.name !== `${key(value.id)}.json` && entry.name !== `${z.uuid().parse(value.id)}.json`) throw new Error('Notification identity mismatch');
      yield value;
    }
  }

  private refresh(): AsyncGenerator<StoredNotice> {
    const previous = this.pending;
    let release!: () => void;
    this.pending = new Promise<void>((resolve) => { release = resolve; });
    return this.serializedScan(previous, release);
  }

  private async *serializedScan(previous: Promise<void>, release: () => void): AsyncGenerator<StoredNotice> {
    await previous;
    try {
      yield* this.scan();
    } finally {
      release();
    }
  }

  private async *scan(): AsyncGenerator<StoredNotice> {
    const generation = this.generation;
    await ensurePrivateDirectory(this.directory);
    const info = await stat(this.directory);
    const stamp = JSON.stringify([info.dev, info.ino, info.mtimeMs]);
    if (stamp === this.index.stamp && this.index.complete) {
      // 保持済みの通知も、走査と同じファイル名順で返す。
      // 返す途中で保存が索引を書き換えても壊れないよう、値そのものを先に確定させる。
      const entries = [...this.index.values.entries()].sort(([left], [right]) => left.localeCompare(right));
      for (const [, entry] of entries) yield entry;
      return;
    }
    const directoryId = JSON.stringify([info.dev, info.ino, info.birthtimeMs]);
    if (directoryId !== this.index.directoryId) {
      // ディレクトリが作り直されると、同じ名前のファイルでも中身は別物になるため、読み込み済みの通知は使い回せない。
      // inode が再利用されても作り直しを検出できるよう、識別子には作成時刻も含める。
      this.index.values.clear();
      this.index.cachedBytes = 0;
      this.index.directoryId = directoryId;
    }
    const names: string[] = [];
    for await (const entry of await opendir(this.directory)) {
      if (entry.name.endsWith('.json')) names.push(entry.name);
    }
    // ファイル名順に読み取ることで、列挙順や索引の挿入順に並びが左右されなくなる。
    names.sort((left, right) => left.localeCompare(right));
    let complete = true;
    for (const name of names) {
      const path = join(this.directory, name);
      const info = await this.metadata(path);
      const cached = this.index.values.get(name);
      if (cached !== undefined && info?.identity === cached.identity) {
        yield cached;
        continue;
      }
      const content = await readEntirePrivateFile(path);
      if (info === undefined || content === undefined) throw new Error('Notification disappeared during read');
      const value = this.parseNotice(content);
      if (name !== `${key(value.id)}.json` && name !== `${z.uuid().parse(value.id)}.json`) throw new Error('Notification identity mismatch');
      // 走査の開始後に保存が完了していたら、保存した値は索引へ反映済みのため、読み取り中の内容で上書きしない。
      if (generation !== this.generation || !this.retain(name, value, content.length, info)) complete = false;
      yield { value, recordedAt: info.recordedAt, savedAtNanoseconds: info.savedAtNanoseconds };
    }
    const enumerated = new Set(names);
    for (const [name, cached] of this.index.values) {
      if (!enumerated.has(name)) {
        this.index.cachedBytes -= cached.bytes;
        this.index.values.delete(name);
      }
    }
    if (generation === this.generation) {
      this.index.stamp = stamp;
      this.index.complete = complete;
    } else {
      this.index.complete = false;
    }
  }

  private async metadata(path: string): Promise<NoticeMetadata | undefined> {
    const info = await lstat(path, { bigint: true }).catch((error: unknown) => { if (!hasCode(error, 'ENOENT')) throw error; });
    if (info === undefined) return undefined;
    if (!info.isFile()) throw new Error('Invalid director notification store file');
    return { identity: fileIdentity(info), recordedAt: info.mtime.toISOString(), savedAtNanoseconds: info.mtimeNs };
  }

  /** 保持済みの合計サイズが上限を超える場合は保持せず、保持できたら true を返す。 */
  private retain(name: string, value: Notification, bytes: number, metadata: NoticeMetadata): boolean {
    const existing = this.index.values.get(name);
    if (existing !== undefined) {
      this.index.cachedBytes -= existing.bytes;
      this.index.values.delete(name);
    }
    if (this.index.cachedBytes + bytes > MAX_CACHED_NOTIFICATION_BYTES) return false;
    this.index.values.set(name, { value, bytes, ...metadata });
    this.index.cachedBytes += bytes;
    return true;
  }
}
