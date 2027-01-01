import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { DAEMON_SAVE_TIMEOUT_MS, DAEMON_SAVE_WAIT_MS, type IoOptions } from '../../core/daemon/io.js';
import { FileAsyncLock } from './lock.js';
import { reportDaemonError, withDaemonStorageDiagnostics } from './diagnostics.js';
import { ioScope } from './io.js';
import { ensurePrivateDirectory, hasCode, readPrivateFile, writePrivateFile } from './privateFile.js';
import { observeProcess } from './process.js';

export const DaemonOwnerSchema = z.object({
  pid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  identity: z.object({ startTime: z.string().min(1) }).strict(),
  version: z.string().min(1), cliPath: z.string().min(1),
  resident: z.boolean().optional(),
}).strict();
export type DaemonOwner = z.infer<typeof DaemonOwnerSchema>;
const StartupSchema = DaemonOwnerSchema.pick({ pid: true, identity: true })
  .extend({ expiresAt: z.number().int().positive() });
const ownerPath = (directory: string): string => join(directory, 'daemon.json');
const startupPath = (directory: string): string => join(directory, 'daemon-startup.json');
const serializeOwner = (owner: DaemonOwner): string => JSON.stringify(DaemonOwnerSchema.parse(owner));

const STARTUP_NEXT_OPERATION_MS = DAEMON_SAVE_WAIT_MS + DAEMON_SAVE_TIMEOUT_MS + 5_000;
// The deadline is calculated before publication, so also budget the current write.
const STARTUP_PROGRESS_WAIT_MS = DAEMON_SAVE_TIMEOUT_MS + STARTUP_NEXT_OPERATION_MS;

type DaemonProcessIdentity = Pick<DaemonOwner, 'pid' | 'identity'>;

function sameDaemonProcess(left: DaemonProcessIdentity, right: DaemonProcessIdentity): boolean {
  return left.pid === right.pid && left.identity.startTime === right.identity.startTime;
}

function serializeDaemonStartup({ pid, identity }: DaemonOwner, expiresAt: number): string {
  return JSON.stringify({ pid, identity, expiresAt });
}

async function readDaemonStartup(directory: string): Promise<z.infer<typeof StartupSchema> | undefined> {
  const content = await readPrivateFile(startupPath(directory), 16 * 1024, { nonBlocking: true });
  return content === undefined ? undefined : StartupSchema.parse(JSON.parse(content.toString('utf8')) as unknown);
}

export async function readDaemonStartupDeadline(directory: string, owner: DaemonOwner): Promise<number | undefined> {
  const startup = await readDaemonStartup(directory);
  if (startup === undefined || !sameDaemonProcess(startup, owner) || startup.expiresAt <= Date.now()) return undefined;
  return startup.expiresAt;
}

export async function recordDaemonStartupProgress(directory: string, owner: DaemonOwner, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const previousDeadline = await readDaemonStartupDeadline(directory, owner);
  const now = Date.now();
  if (previousDeadline === undefined || previousDeadline <= now) throw new Error('Daemon startup state has expired or does not match the owner');
  // Fast batches can share an existing deadline while it covers the next operation and publication.
  const remaining = previousDeadline - now;
  if (remaining >= STARTUP_NEXT_OPERATION_MS) return;
  const expiresAt = now + STARTUP_PROGRESS_WAIT_MS;
  // The live, registered owner is the only writer after registration.
  const scope = ioScope({ signal, timeoutMs: Math.min(DAEMON_SAVE_TIMEOUT_MS, remaining) });
  try {
    await writePrivateFile(startupPath(directory), serializeDaemonStartup(owner, expiresAt), scope.signal,
      { reportCommittedCleanupFailure: reportDaemonError });
  } finally { scope.close(); }
}

export async function finishDaemonStartup(directory: string, owner: DaemonOwner): Promise<void> {
  if (await readDaemonStartupDeadline(directory, owner) === undefined) throw new Error('Daemon startup state has expired or does not match the owner');
  // Registration excludes other writers while this owner is alive and still registered.
  await unlink(startupPath(directory));
}

export async function readDaemonOwner(directory: string): Promise<DaemonOwner | undefined> {
  const content = await readPrivateFile(ownerPath(directory), 16 * 1024);
  return content === undefined ? undefined : DaemonOwnerSchema.parse(JSON.parse(content.toString('utf8')) as unknown);
}

export async function writeDaemonOwner(directory: string, owner: DaemonOwner, signal?: AbortSignal): Promise<void> {
  await writePrivateFile(ownerPath(directory), serializeOwner(owner), signal);
}

export async function registerDaemonOwner(directory: string, owner: DaemonOwner, options: IoOptions): Promise<boolean> {
  await ensurePrivateDirectory(directory);
  return new FileAsyncLock().save([`${ownerPath(directory)}.lock`], { signal: options.signal, operation: 'owner-register' }, async (attempt) => {
    const existing = await readDaemonOwner(directory);
    if (existing !== undefined) {
      const observed = await observeProcess({ pid: existing.pid, startTime: existing.identity.startTime }, options);
      if (observed.kind === 'alive') return false;
      if (observed.kind === 'unknown') throw new Error(`Cannot verify daemon owner: ${observed.reason}`);
    }
    const content = serializeOwner(owner);
    // The marker is visible before the owner write of this same save attempt completes.
    const startup = serializeDaemonStartup(owner, Date.now() + DAEMON_SAVE_TIMEOUT_MS + STARTUP_PROGRESS_WAIT_MS);
    // Only publishing daemon.json commits the owner registration.
    await attempt.measureWrite(() => writePrivateFile(startupPath(directory), startup, attempt.signal,
      { reportCommittedCleanupFailure: reportDaemonError }));
    await attempt.writeFile(ownerPath(directory), content);
    return true;
  });
}

export async function removeDaemonOwner(directory: string, expected: DaemonOwner, signal: AbortSignal): Promise<void> {
  if (await readDaemonOwner(directory) === undefined) return;
  await withDaemonStorageDiagnostics(() => directory, (diagnosticWriter) => new FileAsyncLock().save(
    [`${ownerPath(directory)}.lock`], { signal, operation: 'owner-remove', diagnosticWriter }, async (attempt) => {
      const owner = await readDaemonOwner(directory);
      if (owner === undefined || !sameDaemonProcess(owner, expected)) return;
      await attempt.write(() => unlink(ownerPath(directory)).catch((error: unknown) => { if (!hasCode(error, 'ENOENT')) throw error; }));
    }));
}

export async function isDaemonOwnerRunning(owner: DaemonOwner, options: IoOptions): Promise<boolean> {
  const observed = await observeProcess({ pid: owner.pid, startTime: owner.identity.startTime }, options);
  if (observed.kind === 'unknown') throw new Error(`Cannot verify daemon process identity: ${observed.reason}`);
  return observed.kind === 'alive';
}
