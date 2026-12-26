import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod/v4';
import type { IoOptions } from '../../core/daemon/io.js';
import { FileAsyncLock } from './lock.js';
import { withDaemonStorageDiagnostics } from './diagnostics.js';
import { ensurePrivateDirectory, hasCode, readPrivateFile, writePrivateFile } from './privateFile.js';
import { observeProcess } from './process.js';

export const DaemonOwnerSchema = z.object({
  pid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  identity: z.object({ startTime: z.string().min(1) }).strict(),
  version: z.string().min(1), cliPath: z.string().min(1),
  resident: z.boolean().optional(),
}).strict();
export type DaemonOwner = z.infer<typeof DaemonOwnerSchema>;
const ownerPath = (directory: string): string => join(directory, 'daemon.json');
const serializeOwner = (owner: DaemonOwner): string => JSON.stringify(DaemonOwnerSchema.parse(owner));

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
    await attempt.writeFile(ownerPath(directory), serializeOwner(owner));
    return true;
  });
}

export async function removeDaemonOwner(directory: string, expected: DaemonOwner, signal: AbortSignal): Promise<void> {
  if (await readDaemonOwner(directory) === undefined) return;
  await withDaemonStorageDiagnostics(() => directory, (diagnosticWriter) => new FileAsyncLock().save(
    [`${ownerPath(directory)}.lock`], { signal, operation: 'owner-remove', diagnosticWriter }, async (attempt) => {
      const owner = await readDaemonOwner(directory);
      if (owner === undefined || owner.pid !== expected.pid || owner.identity.startTime !== expected.identity.startTime) return;
      await attempt.write(() => unlink(ownerPath(directory)).catch((error: unknown) => { if (!hasCode(error, 'ENOENT')) throw error; }));
    }));
}

export async function isDaemonOwnerRunning(owner: DaemonOwner, options: IoOptions): Promise<boolean> {
  const observed = await observeProcess({ pid: owner.pid, startTime: owner.identity.startTime }, options);
  if (observed.kind === 'unknown') throw new Error(`Cannot verify daemon process identity: ${observed.reason}`);
  return observed.kind === 'alive';
}
