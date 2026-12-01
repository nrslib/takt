import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, resolve } from 'node:path';

function executableCandidates(tool: string, pathExt: string | undefined): string[] {
  if (process.platform !== 'win32') return [tool];
  const toolExtension = extname(tool).toLowerCase();
  if (toolExtension !== '' && toolExtension !== '.exe' && toolExtension !== '.com') return [];
  const extensions = (pathExt ?? '.EXE;.COM').split(';')
    .filter((extension) => ['.exe', '.com'].includes(extension.toLowerCase()));
  return (toolExtension === '' ? [] : [tool])
    .concat(extensions.map((extension) => `${tool}${extension.toLowerCase()}`))
    .concat(extensions.map((extension) => `${tool}${extension.toUpperCase()}`));
}

function assertWindowsExecutableExtension(executable: string, canonical: string): void {
  const extension = extname(canonical).toLowerCase();
  if (process.platform === 'win32' && extension !== '.exe' && extension !== '.com') {
    throw new Error(`Windows machine check executable must have an .exe or .com extension: ${executable}`);
  }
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
  const absolute = isAbsolute(executable);
  const driveRelative = process.platform === 'win32' && !absolute && /^[a-z]:/i.test(executable);
  if (!absolute && !driveRelative && !/[\\/]/.test(executable)) {
    const resolved = findMachineCheckExecutable(executable, env.PATH ?? env.Path, env.PATHEXT, cwd);
    if (resolved === undefined) {
      const windowsGuidance = process.platform === 'win32'
        ? '. Use a directly executable binary such as node.exe with script arguments; .cmd and .bat shims are not supported without a shell'
        : '';
      throw new Error(`Executable is unavailable on PATH: ${executable}${windowsGuidance}`);
    }
    const canonical = realpathSync.native(resolved);
    assertWindowsExecutableExtension(executable, canonical);
    return canonical;
  }
  // Drive-relative executables use ProjectRoot instead of Windows' per-drive working directory.
  const relativePath = driveRelative ? `./${executable.slice(2)}` : executable;
  const candidate = absolute ? resolve(executable) : resolve(projectRoot, relativePath);
  const canonical = realpathSync(candidate);
  assertWindowsExecutableExtension(executable, canonical);
  if (!statSync(canonical).isFile()) {
    throw new Error(`Machine check executable is not a regular file: ${executable}`);
  }
  accessSync(canonical, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
  return canonical;
}
