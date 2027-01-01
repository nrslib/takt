import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { isScalar, parseDocument } from 'yaml';
import { settingsYamlMapping, type SettingsYamlFile, type SettingsYamlSnapshot } from '../../core/models/settings-yaml.js';
import { withFileLocks } from '../daemon/fileLocks.js';
import { hasCode, readPrivateFile, writePrivateFile } from '../daemon/privateFile.js';
import { CREDENTIALS_FILENAME } from './credentials.js';
import { invalidateGlobalConfigCache } from './global/globalConfig.js';
import { getProjectConfigDir } from './project/projectConfigPaths.js';
import { invalidateResolvedConfigCache } from './resolutionCache.js';

export interface SettingsYamlTarget {
  scope: 'global' | 'project';
  directory: string;
  file: SettingsYamlFile;
}

export const MAX_SETTINGS_YAML_BYTES = 256 * 1024;

export class SettingsYamlConflict extends Error {}
export class SettingsYamlInputError extends Error {}
export class SettingsYamlSyntaxError extends SettingsYamlInputError {}

async function optionalRealpath(path: string): Promise<string | undefined> {
  try { return await realpath(path); }
  catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

async function readSettingsYamlSource(root: string, settings: SettingsYamlTarget) {
  const folder = settings.scope === 'project' ? getProjectConfigDir(root) : root;
  const directory = await optionalRealpath(folder) ?? folder;
  const path = join(directory, settings.file);
  const target = await optionalRealpath(path) ?? path;
  if (basename(target) === CREDENTIALS_FILENAME) throw new Error('Cannot use a credentials file as settings YAML');
  const subpath = relative(root, target);
  if (isAbsolute(subpath) || subpath === '..' || subpath.startsWith('..' + sep)) {
    throw new Error('Settings file is outside its configuration boundary');
  }
  const entry = await lstat(target).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (entry !== undefined && !entry.isFile()) throw new Error('Settings file is not a regular file');
  const bytes = await readPrivateFile(target, MAX_SETTINGS_YAML_BYTES);
  if (entry !== undefined && bytes === undefined) throw new SettingsYamlConflict('Settings file disappeared');
  const content = bytes?.toString('utf8') ?? '';
  const revision = bytes === undefined ? 'missing' : createHash('sha256').update(bytes).digest('hex');
  return { target, mode: entry === undefined ? 0o600 : entry.mode & 0o777, config: { content, revision } };
}

export async function readSettingsYaml(settings: SettingsYamlTarget): Promise<SettingsYamlSnapshot> {
  return (await readSettingsYamlSource(await realpath(settings.directory), settings)).config;
}

export function parseSettingsYaml(content: string, options?: { keepSourceTokens?: boolean; file?: SettingsYamlFile }) {
  // The YAML parser suppresses MULTIPLE_DOCS when logLevel is silent.
  const document = parseDocument(content, { keepSourceTokens: options?.keepSourceTokens, logLevel: 'error' });
  const error = document.errors[0];
  if (error !== undefined) {
    const line = error.linePos?.[0]?.line;
    throw new SettingsYamlSyntaxError(line === undefined ? 'YAML の構文を確認してください。' : `YAML の ${line} 行目付近に構文エラーがあります。`);
  }
  const runtimeNull = options?.file === 'runtime.yaml' && isScalar(document.contents) && document.contents.value === null;
  if (!runtimeNull && settingsYamlMapping(document.contents) === undefined) {
    throw new SettingsYamlInputError('YAML の最上位には設定項目を並べてください。');
  }
  return document;
}

export async function updateSettingsYaml(settings: SettingsYamlTarget, lockDirectory: string, signal: AbortSignal,
  edit: (snapshot: SettingsYamlSnapshot) => string | Promise<string>): Promise<SettingsYamlSnapshot> {
  const root = await realpath(settings.directory);
  return withFileLocks([join(lockDirectory, 'settings-yaml.lock')], signal, async () => {
    try {
      const source = await readSettingsYamlSource(root, settings);
      const content = await edit(source.config);
      if (content === source.config.content) {
        const current = await readSettingsYamlSource(root, settings);
        if (current.target !== source.target || current.config.revision !== source.config.revision) {
          throw new SettingsYamlConflict('Settings file changed');
        }
        return source.config;
      }
      if (Buffer.byteLength(content, 'utf8') > MAX_SETTINGS_YAML_BYTES) throw new Error('Settings file exceeds capacity');
      await mkdir(dirname(source.target), { recursive: true });
      await writePrivateFile(source.target, content, signal, {
        directoryExists: true, mode: source.mode,
        async beforePublish() {
          const current = await readSettingsYamlSource(root, settings);
          if (current.target !== source.target || current.config.revision !== source.config.revision) {
            throw new SettingsYamlConflict('Settings file changed');
          }
        },
      });
      return { content, revision: createHash('sha256').update(content, 'utf8').digest('hex') };
    } finally {
      if (settings.file === 'config.yaml') {
        if (settings.scope === 'global') invalidateGlobalConfigCache();
        else invalidateResolvedConfigCache(settings.directory);
      }
    }
  });
}
