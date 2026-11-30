import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, resolve } from 'node:path';
import { isPathInside, isRealPathInside } from '../../../shared/utils/index.js';

function executableCandidates(tool: string, pathExt: string | undefined): string[] {
  if (process.platform !== 'win32') return [tool];
  if (/\.(?:cmd|bat)$/i.test(tool)) return [];
  const extensions = (pathExt ?? '.EXE;.CMD;.BAT;.COM').split(';')
    .filter((extension) => !['.cmd', '.bat'].includes(extension.toLowerCase()));
  return [tool]
    .concat(extensions.map((extension) => `${tool}${extension.toLowerCase()}`))
    .concat(extensions.map((extension) => `${tool}${extension.toUpperCase()}`));
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findMachineCheckExecutable(
  tool: string,
  pathValue: string | undefined,
  pathExt: string | undefined,
  baseDirectory: string,
): string | undefined {
  const pathEntries = (pathValue ?? '').split(delimiter).filter((entry) => entry.length > 0);
  for (const entry of pathEntries) {
    for (const candidate of executableCandidates(tool, pathExt)) {
      const path = resolve(baseDirectory, entry, candidate);
      if (isExecutableFile(path)) return path;
    }
  }
  return undefined;
}

export function resolveMachineCheckExecutable(
  executable: string,
  projectRoot: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  if (!isAbsolute(executable) && !/[\\/]/.test(executable)) {
    const resolved = findMachineCheckExecutable(executable, env.PATH ?? env.Path, env.PATHEXT, cwd);
    if (resolved === undefined) {
      const windowsGuidance = process.platform === 'win32'
        ? '. Use a directly executable binary such as node.exe with script arguments; .cmd and .bat shims are not supported without a shell'
        : '';
      throw new Error(`Executable is unavailable on PATH: ${executable}${windowsGuidance}`);
    }
    const canonical = realpathSync(resolved);
    if (isPathInside(projectRoot, resolved) && !isRealPathInside(projectRoot, canonical)) {
      throw new Error(`Machine check executable must stay inside the project root: ${executable}`);
    }
    return canonical;
  }
  const candidate = isAbsolute(executable) ? resolve(executable) : resolve(projectRoot, executable);
  const canonical = realpathSync(candidate);
  if (!isRealPathInside(projectRoot, canonical)) {
    throw new Error(`Machine check executable must stay inside the project root: ${executable}`);
  }
  if (!statSync(canonical).isFile()) {
    throw new Error(`Machine check executable is not a regular file: ${executable}`);
  }
  accessSync(canonical, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
  return canonical;
}
