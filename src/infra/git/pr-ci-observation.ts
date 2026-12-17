import { createHash } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { FileAsyncLock } from '../daemon/lock.js';
import { ensurePrivateDirectory, readEntirePrivateFile, writePrivateFile } from '../daemon/privateFile.js';

const ObservationSchema = z.object({
  headSha: z.string().regex(/^[0-9a-f]{40}$/iu),
  firstObservedAt: z.number().int().nonnegative().safe().nullable(),
  lastObservedAt: z.number().int().nonnegative().safe(),
}).strict().refine((value) => value.firstObservedAt === null || value.firstObservedAt <= value.lastObservedAt);

export async function observePrCi(cwd: string, identity: readonly (string | number)[], headSha: string,
  eligible: boolean): Promise<number | undefined> {
  const now = Date.now();
  const directory = join(cwd, '.takt', 'pr-ci-observations');
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const path = join(directory, key + '.json');
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error('PR CI observation path is not a directory');
    }
    await ensurePrivateDirectory(directory);
    return await new FileAsyncLock().exclusiveWithAcquisitionTimeout(path + '.lock', async () => {
      const content = await readEntirePrivateFile(path);
      let previous: z.infer<typeof ObservationSchema> | undefined;
      if (content !== undefined) {
        // A damaged observation starts a new period; it cannot establish elapsed time.
        try { previous = ObservationSchema.parse(JSON.parse(content.toString('utf8'))); }
        catch { previous = undefined; }
      }
      if (previous !== undefined && previous.lastObservedAt > Date.now()) previous = undefined;
      // A delayed snapshot must not undo a newer head or mergeability observation.
      if (previous !== undefined && previous.lastObservedAt > now) {
        if (previous.firstObservedAt !== null && previous.firstObservedAt <= now
          && (!eligible || previous.headSha !== headSha)) {
          await writePrivateFile(path, JSON.stringify({ ...previous, firstObservedAt: previous.lastObservedAt }));
        }
        return undefined;
      }
      const firstObservedAt = !eligible ? null
        : previous?.headSha === headSha && previous.firstObservedAt !== null && previous.firstObservedAt <= now
          ? previous.firstObservedAt : now;
      await writePrivateFile(path, JSON.stringify({ headSha, firstObservedAt, lastObservedAt: now }));
      return firstObservedAt === null ? undefined : now - firstObservedAt;
    }, { signal: new AbortController().signal, timeoutMs: 100 });
  } catch {
    // Storage failure disables only the absence inference, never actual check results.
    return undefined;
  }
}
