import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { isRealPathInside } from '../../../shared/utils/index.js';
import { lstatOrUndefined } from '../../../shared/utils/private-path-identity.js';
import { readTaskReviewScopeDeletedPaths, type TaskReviewScope } from '../review-scope.js';

export const JAVASCRIPT_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
]);

export function fingerprintMachineCheckSources(
  scope: Extract<TaskReviewScope, { kind: 'collected' }>,
  sourceExtensions: ReadonlySet<string>,
  options?: {
    readonly comparisonBase?: string | null;
    readonly inspect?: (path: string, contents: Buffer) => void;
  },
): string | undefined {
  const { repositoryRoot, paths } = scope;
  const hash = createHash('sha256').update(JSON.stringify(repositoryRoot));
  if (options?.comparisonBase !== undefined) {
    hash.update(JSON.stringify(['task_diff', options.comparisonBase]));
  }
  let hasSource = false;
  let deletedPaths: ReadonlySet<string> | undefined;
  for (const changedFile of paths) {
    if (!sourceExtensions.has(extname(changedFile))) continue;
    const sourcePath = resolve(repositoryRoot, changedFile);
    let canonicalPath: string;
    try {
      canonicalPath = realpathSync(sourcePath);
      const stat = isRealPathInside(repositoryRoot, canonicalPath) ? statSync(canonicalPath) : undefined;
      if (stat?.isDirectory()) continue;
      if (!stat?.isFile()) {
        throw new Error(`Machine check source must be a file inside the repository: ${changedFile}`);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      if (lstatOrUndefined(sourcePath) === undefined) {
        deletedPaths ??= readTaskReviewScopeDeletedPaths(scope);
        if (deletedPaths.has(changedFile)) continue;
      }
      throw new Error(`Machine check source is unavailable in the working tree: ${changedFile}`);
    }
    const contents = readFileSync(canonicalPath);
    hash.update(JSON.stringify([changedFile, contents.length])).update(contents);
    hasSource = true;
    options?.inspect?.(changedFile, contents);
  }
  return hasSource ? hash.digest('hex') : undefined;
}
