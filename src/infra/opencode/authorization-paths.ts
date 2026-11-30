import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { isPathInside } from '../../shared/utils/pathBoundary.js';

const volumeCaseSensitivityScript = `ObjC.import('Foundation');
function run(argv) {
  const url = $.NSURL.fileURLWithPath(argv[0]);
  const value = Ref(), error = Ref();
  if (!url.getResourceValueForKeyError(value, $.NSURLVolumeSupportsCaseSensitiveNamesKey, error)) {
    throw new Error('Volume case sensitivity lookup failed');
  }
  if (!value[0]) throw new Error('Volume case sensitivity is unavailable');
  const result = ObjC.unwrap(value[0]);
  if (typeof result !== 'boolean') throw new Error('Invalid volume case sensitivity');
  return JSON.stringify(result);
}`;

function resolveAuthorizationPath(path: string): { ancestor: string; missing: string[] } {
  if (!isAbsolute(path)) throw new Error(`OpenCode path must be absolute: ${path}`);
  const missing: string[] = [];
  let ancestor = path;
  while (true) {
    try { return { ancestor: realpathSync.native(ancestor), missing }; }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      missing.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

function volumeSupportsCaseSensitiveNames(ancestor: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', volumeCaseSensitivityScript, ancestor],
      { encoding: 'utf8', timeout: 10_000, maxBuffer: 4096 }, (error, stdout) => {
        if (error) { reject(error); return; }
        try {
          const value: unknown = JSON.parse(stdout);
          if (typeof value !== 'boolean') throw new Error('Invalid OpenCode volume case sensitivity');
          resolve(value);
        } catch (error) { reject(error); }
      });
  });
}

export async function isDarwinAuthorizationPathProtected(path: string, protectedPaths: readonly string[]): Promise<boolean> {
  const target = resolveAuthorizationPath(path);
  for (const root of protectedPaths) {
    const boundary = resolveAuthorizationPath(root);
    if (isPathInside(join(boundary.ancestor, ...boundary.missing), join(target.ancestor, ...target.missing))) return true;
    // 別々の既存実体は volume 属性で同一視しない。曖昧なのは共通祖先より先の未存在部分だけ。
    if (boundary.ancestor !== target.ancestor || target.missing.length < boundary.missing.length) continue;
    const prefix = target.missing.slice(0, boundary.missing.length).join(sep);
    if (prefix.toLowerCase() !== boundary.missing.join(sep).toLowerCase()) continue;
    if (!await volumeSupportsCaseSensitiveNames(target.ancestor)) return true;
  }
  return false;
}
