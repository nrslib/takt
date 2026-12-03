import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { isRealPathInside } from '../../../shared/utils/index.js';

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

export function fingerprintRedundantOptionalCallSources(
  repositoryRoot: string,
  changedFiles: readonly string[],
  inspect?: (path: string, contents: Buffer, kind: ScriptKind) => void,
): string | undefined {
  const hash = createHash('sha256').update(JSON.stringify(repositoryRoot));
  let hasSource = false;
  for (const changedFile of changedFiles) {
    const scriptKind = SCRIPT_KINDS[extname(changedFile)];
    if (scriptKind === undefined) continue;
    let canonicalPath: string;
    try {
      canonicalPath = realpathSync(resolve(repositoryRoot, changedFile));
      const stat = isRealPathInside(repositoryRoot, canonicalPath) ? statSync(canonicalPath) : undefined;
      if (stat?.isDirectory()) continue;
      if (!stat?.isFile()) {
        throw new Error(`Machine check source must be a file inside the repository: ${changedFile}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
      throw error;
    }
    const contents = readFileSync(canonicalPath);
    hash.update(JSON.stringify([changedFile, contents.length])).update(contents);
    hasSource = true;
    inspect?.(changedFile, contents, scriptKind);
  }
  return hasSource ? hash.digest('hex') : undefined;
}
