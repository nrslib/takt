import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { isRealPathInside } from '../../../shared/utils/index.js';
import { lstatOrUndefined } from '../../../shared/utils/private-path-identity.js';
import { readTaskReviewScopeDeletedPaths, type TaskReviewScope } from '../review-scope.js';

type ScriptKind = 'JS' | 'JSX' | 'TS' | 'TSX';

const SCRIPT_KINDS: Readonly<Record<string, ScriptKind | undefined>> = {
  '.js': 'JS',
  '.jsx': 'JSX',
  '.mjs': 'JS',
  '.cjs': 'JS',
  '.ts': 'TS',
  '.tsx': 'TSX',
  '.mts': 'TS',
  '.cts': 'TS',
};

export function isRedundantOptionalCallSourceExtension(extension: string): boolean {
  return Object.hasOwn(SCRIPT_KINDS, extension);
}

export function fingerprintRedundantOptionalCallSources(
  scope: Extract<TaskReviewScope, { kind: 'collected' }>,
  inspect?: (path: string, contents: Buffer, kind: ScriptKind) => void,
): string | undefined {
  const { repositoryRoot, paths } = scope;
  const hash = createHash('sha256').update(JSON.stringify(repositoryRoot));
  let hasSource = false;
  let deletedPaths: ReadonlySet<string> | undefined;
  for (const changedFile of paths) {
    const scriptKind = SCRIPT_KINDS[extname(changedFile)];
    if (scriptKind === undefined) continue;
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
    inspect?.(changedFile, contents, scriptKind);
  }
  return hasSource ? hash.digest('hex') : undefined;
}
