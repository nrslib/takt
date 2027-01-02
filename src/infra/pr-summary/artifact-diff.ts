import { opendir, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { PrivateFileCapacityError, readPrivateFile } from '../daemon/privateFile.js';
import { SUMMARY_INVENTORY_LIMIT, SUMMARY_PATCH_LIMIT, type SummaryDiff } from './git.js';

export interface SummaryArtifactFile {
  readonly relativePath: string;
  readonly content: string;
}

async function listArtifactFiles(root: string, signal: AbortSignal): Promise<string[]> {
  const directories = [root];
  const files: string[] = [];
  let inventoryBytes = 0;
  while (directories.length > 0) {
    signal.throwIfAborted();
    const directory = directories.pop()!;
    if (await realpath(directory) !== directory) throw new Error('Summary artifact directory changed');
    for await (const entry of await opendir(directory)) {
      signal.throwIfAborted();
      if (directory === root && (entry.name === '.takt' || entry.name === '.git')) continue;
      const path = join(directory, entry.name);
      const name = relative(root, path);
      inventoryBytes += Buffer.byteLength(name) + 1;
      if (inventoryBytes > SUMMARY_INVENTORY_LIMIT) throw new Error('Summary file inventory exceeds its limit');
      if (entry.isDirectory()) directories.push(path);
      if (entry.isFile()) files.push(name);
    }
  }
  return files;
}

function changedLines(name: string, before: Buffer | undefined, after: Buffer | undefined): string {
  const oldLines = before?.toString('utf8').split('\n') ?? [];
  const newLines = after?.toString('utf8').split('\n') ?? [];
  let start = 0;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (start < oldEnd && start < newEnd && oldLines[start] === newLines[start]) start++;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return [
    `--- ${before === undefined ? '/dev/null' : name}`,
    `+++ ${after === undefined ? '/dev/null' : name}`,
    ...oldLines.slice(start, oldEnd).map((line) => `-${line}`),
    ...newLines.slice(start, newEnd).map((line) => `+${line}`),
    '',
  ].join('\n');
}

export async function readArtifactSummaryDiff(
  root: string, baseline: readonly SummaryArtifactFile[], signal: AbortSignal,
): Promise<SummaryDiff> {
  const original = new Map(baseline.map((file) => [file.relativePath, file.content]));
  const current = new Set(await listArtifactFiles(root, signal));
  const files: string[] = [];
  const untracked: string[] = [];
  const excerpts: Buffer[] = [];
  let remaining = SUMMARY_PATCH_LIMIT;
  let excerptTruncated = false;
  for (const file of [...new Set([...original.keys(), ...current])].sort()) {
    signal.throwIfAborted();
    const beforeText = original.get(file);
    const before = beforeText === undefined ? undefined : Buffer.from(beforeText);
    const after = current.has(file)
      ? await readPrivateFile(join(root, file), Math.max(SUMMARY_PATCH_LIMIT, before?.length ?? 0))
        .catch((error: unknown) => {
          if (error instanceof PrivateFileCapacityError) return 'oversized' as const;
          throw error;
        })
      : undefined;
    if (after === undefined ? before === undefined : Buffer.isBuffer(after) && before?.equals(after)) continue;
    const name = file.split(sep).join('/');
    files.push(name);
    if (before === undefined) untracked.push(name);
    if (remaining === 0 || after === 'oversized' || (before?.length ?? 0) > SUMMARY_PATCH_LIMIT
      || (after?.length ?? 0) > SUMMARY_PATCH_LIMIT || before?.includes(0) || after?.includes(0)) {
      excerptTruncated = true;
      continue;
    }
    const patch = Buffer.from(changedLines(name, before, after));
    excerptTruncated ||= patch.length > remaining;
    excerpts.push(patch.subarray(0, remaining));
    remaining -= Math.min(patch.length, remaining);
  }
  return { files, untracked, excerpt: Buffer.concat(excerpts).toString('utf8'), excerptTruncated };
}
