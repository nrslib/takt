import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { isMap, parseDocument } from 'yaml';
import { withFileLocks } from '../../daemon/fileLocks.js';
import { hasCode, readPrivateFile, writePrivateFile } from '../../daemon/privateFile.js';
import { invalidateResolvedConfigCache } from '../resolutionCache.js';
import { getProjectConfigPath } from './projectConfigPaths.js';

export const MAX_PROJECT_CONFIG_YAML_BYTES = 256 * 1024;

export class ProjectConfigYamlConflict extends Error {}

async function optionalRealpath(path: string): Promise<string | undefined> {
  try { return await realpath(path); }
  catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

async function readProjectConfigSource(project: string) {
  const path = getProjectConfigPath(project);
  const directory = await optionalRealpath(dirname(path)) ?? dirname(path);
  const resolved = join(directory, basename(path));
  const target = await optionalRealpath(resolved) ?? resolved;
  const subpath = relative(project, target);
  if (isAbsolute(subpath) || subpath === '..' || subpath.startsWith('..' + sep)) {
    throw new Error('Project configuration is outside the project directory');
  }
  const entry = await lstat(target).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (entry !== undefined && !entry.isFile()) throw new Error('Project configuration is not a regular file');
  const bytes = await readPrivateFile(target, MAX_PROJECT_CONFIG_YAML_BYTES);
  if (entry !== undefined && bytes === undefined) throw new ProjectConfigYamlConflict('Project configuration disappeared');
  const content = bytes?.toString('utf8') ?? '';
  const revision = bytes === undefined ? 'missing' : createHash('sha256').update(bytes).digest('hex');
  return { target, mode: entry === undefined ? 0o600 : entry.mode & 0o777, config: { content, revision } };
}

export async function readProjectConfigYaml(projectDirectory: string) {
  return (await readProjectConfigSource(await realpath(projectDirectory))).config;
}

export function parseProjectConfigYaml(content: string) {
  const document = parseDocument(content);
  const error = document.errors[0];
  if (error !== undefined) {
    const line = error.linePos?.[0]?.line;
    throw new Error(line === undefined ? 'YAML の構文を確認してください。' : `YAML の ${line} 行目付近に構文エラーがあります。`);
  }
  if (document.contents !== null && !isMap(document.contents)) throw new Error('YAML の最上位には設定項目を並べてください。');
  return document;
}

export async function updateProjectConfigYaml(projectDirectory: string, lockDirectory: string, signal: AbortSignal,
  edit: (config: Awaited<ReturnType<typeof readProjectConfigYaml>>) => string) {
  const project = await realpath(projectDirectory);
  return withFileLocks([join(lockDirectory, 'project-concurrency.lock')], signal, async () => {
    const source = await readProjectConfigSource(project);
    const content = edit(source.config);
    if (content === source.config.content) return source.config;
    if (Buffer.byteLength(content, 'utf8') > MAX_PROJECT_CONFIG_YAML_BYTES) throw new Error('Project configuration exceeds capacity');
    await mkdir(dirname(source.target), { recursive: true });
    await writePrivateFile(source.target, content, signal, {
      directoryExists: true, mode: source.mode,
      async beforePublish() {
        const current = await readProjectConfigSource(project);
        if (current.target !== source.target || current.config.revision !== source.config.revision) {
          throw new ProjectConfigYamlConflict('Project configuration changed');
        }
      },
    });
    invalidateResolvedConfigCache(projectDirectory);
    return { content, revision: createHash('sha256').update(content, 'utf8').digest('hex') };
  });
}
