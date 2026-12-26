import { lstat, realpath, stat } from 'node:fs/promises';
import { join, parse, relative, resolve, sep } from 'node:path';
import { ensurePrivateDirectory, hasCode } from '../daemon/privateFile.js';
import { FileAsyncLock, type MeasureSaveWrite } from '../daemon/lock.js';
import { EpicIdSchema } from './schema.js';

async function lstatOrUndefined(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) return undefined;
    throw error;
  }
}

async function assertSafeWorkspaceDirectory(path: string): Promise<void> {
  let absolute = resolve(path);
  const initialRoot = parse(absolute).root;
  const [rootEntry, ...remaining] = relative(initialRoot, absolute).split(sep).filter(Boolean);
  // macOS の /var など、ルート直下の OS 管理の別名だけを先に解決する。
  if (rootEntry !== undefined) {
    const first = join(initialRoot, rootEntry);
    if ((await lstatOrUndefined(first))?.isSymbolicLink()) absolute = join(await realpath(first), ...remaining);
  }
  const { root } = parse(absolute);
  const components = relative(root, absolute).split(sep).filter(Boolean);
  const taktIndex = components.indexOf('.takt');
  const trustedRoot = taktIndex < 0 ? root : join(root, ...components.slice(0, taktIndex));
  const rootInfo = await lstat(trustedRoot);
  if (taktIndex < 0 && rootInfo.isSymbolicLink()) {
    throw new Error(`Private artifact trusted root is a symlink: ${trustedRoot}`);
  }
  if (!(await stat(trustedRoot)).isDirectory()) {
    throw new Error(`Private artifact trusted root is not a directory: ${trustedRoot}`);
  }
  let current = trustedRoot;
  for (const component of relative(trustedRoot, absolute).split(sep).filter(Boolean)) {
    current = join(current, component);
    const info = await lstatOrUndefined(current);
    if (info === undefined) continue;
    if (info.isSymbolicLink()) throw new Error(`Private artifact path contains a symlink: ${current}`);
    if (!info.isDirectory()) throw new Error(`Private artifact path contains a non-directory: ${current}`);
  }
}

export async function withWorkspaceEpicLock<T>(configDirectory: string, workspaceId: string,
  action: (measureWrite: MeasureSaveWrite) => Promise<T>): Promise<T> {
  const path = join(configDirectory, 'workspaces', EpicIdSchema.parse(workspaceId));
  await assertSafeWorkspaceDirectory(path);
  await ensurePrivateDirectory(path);
  const canonical = await realpath(path);
  return new FileAsyncLock().exclusiveWithAcquisitionTimeout(join(canonical, 'epics.lock'), action, {
    signal: new AbortController().signal, timeoutMs: 60_000,
  });
}
