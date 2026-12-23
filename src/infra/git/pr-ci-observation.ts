import { createHash } from 'node:crypto';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod/v4';
import { FileAsyncLock } from '../daemon/lock.js';
import { ensurePrivateDirectory, hasCode, readEntirePrivateFile, readPrivateFile, syncPrivateDirectory,
  writePrivateFile } from '../daemon/privateFile.js';

const ObservationSchema = z.object({
  headSha: z.string().regex(/^[0-9a-f]{40}$/iu),
  firstObservedAt: z.number().int().nonnegative().safe().nullable(),
  lastObservedAt: z.number().int().nonnegative().safe(),
}).strict().refine((value) => value.firstObservedAt === null || value.firstObservedAt <= value.lastObservedAt);

const pendingResetPaths = new Set<string>();

async function writeResetMarker(path: string): Promise<void> {
  await writePrivateFile(path, 'reset', undefined, { directoryExists: true });
}

async function clearResetMarker(path: string): Promise<void> {
  await unlink(path).catch((error: unknown) => {
    if (!hasCode(error, 'ENOENT')) throw error;
  });
  await syncPrivateDirectory(dirname(path));
}

export async function observePrCi(cwd: string, identity: readonly (string | number)[], headSha: string,
  eligible: boolean): Promise<number | undefined> {
  const now = Date.now();
  const directory = join(cwd, '.takt', 'pr-ci-observations');
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const path = join(directory, key + '.json');
  const resetMarkerPath = path + '.reset-pending';
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error('PR CI observation path is not a directory');
    }
    await ensurePrivateDirectory(directory);
    return await new FileAsyncLock().exclusiveWithAcquisitionTimeout(path + '.lock', async (measureWrite) => {
      const saveObservation = (value: z.infer<typeof ObservationSchema>) => {
        const content = JSON.stringify(value);
        return measureWrite(() => writePrivateFile(path, content));
      };
      const resetMarkerExists = await readPrivateFile(resetMarkerPath, 16) !== undefined;
      let resetRequired = pendingResetPaths.has(path) || resetMarkerExists;
      if (resetRequired) {
        pendingResetPaths.add(path);
        if (!resetMarkerExists) await measureWrite(() => writeResetMarker(resetMarkerPath));
      }

      const content = await readEntirePrivateFile(path);
      let previous: z.infer<typeof ObservationSchema> | undefined;
      if (content !== undefined) {
        // A damaged observation starts a new period; it cannot establish elapsed time.
        try { previous = ObservationSchema.parse(JSON.parse(content.toString('utf8'))); }
        catch { previous = undefined; }
      }
      if (resetRequired && previous !== undefined) previous = { ...previous, firstObservedAt: null };
      if (previous !== undefined && previous.lastObservedAt > Date.now()) previous = undefined;
      // A delayed snapshot must not undo a newer head or mergeability observation.
      if (previous !== undefined && previous.lastObservedAt > now) {
        if (previous.firstObservedAt !== null && previous.firstObservedAt <= now
          && (!eligible || previous.headSha !== headSha)) {
          pendingResetPaths.add(path);
          await measureWrite(() => writeResetMarker(resetMarkerPath));
          resetRequired = true;
          await saveObservation({ ...previous, firstObservedAt: previous.lastObservedAt });
          await measureWrite(() => clearResetMarker(resetMarkerPath));
          pendingResetPaths.delete(path);
        }
        return undefined;
      }
      const firstObservedAt = !eligible ? null
        : previous?.headSha === headSha && previous.firstObservedAt !== null && previous.firstObservedAt <= now
          ? previous.firstObservedAt : now;
      if (previous !== undefined && previous.firstObservedAt !== null
        && (!eligible || previous.headSha !== headSha)) {
        pendingResetPaths.add(path);
        if (!resetRequired) await measureWrite(() => writeResetMarker(resetMarkerPath));
        resetRequired = true;
      }
      await saveObservation({ headSha, firstObservedAt, lastObservedAt: now });
      if (resetRequired) {
        await measureWrite(() => clearResetMarker(resetMarkerPath));
        pendingResetPaths.delete(path);
      }
      return firstObservedAt === null ? undefined : now - firstObservedAt;
    }, { signal: new AbortController().signal, timeoutMs: 100 });
  } catch {
    // Storage failure disables only the absence inference, never actual check results.
    return undefined;
  }
}
