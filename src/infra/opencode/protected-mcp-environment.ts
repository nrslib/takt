import { createHmac, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import type { OpenCodeConfigModel } from './v2-config.js';
import { PROTECTED_MCP_LOCAL_ENVIRONMENT } from './v2-contract.js';

const configOverrides = ['OPENCODE_CONFIG', 'OPENCODE_CLI_CONFIG_CONTENT'];
const configFiles = ['opencode.json', 'opencode.jsonc'] as const;
const instructionsFile = 'AGENTS.md';
const environmentReference = /\{env:([^}]+)\}/gu;
const fileReference = /\{file:([^}]+)\}/gu;
const fileReferenceWithEnvironment = /\{file:((?:\{env:[^}]+\}|[^}])+)\}/gu;
const extensionDirectories = ['plugin', 'plugins', 'tool', 'tools'];
const configurationDirectories = ['agent', 'agents', 'command', 'commands', 'skill', 'skills'];
const protectedConfig = z.looseObject({
  model: z.union([
    z.string().regex(/^[^/#\s{}]+\/[^#\s{}]+(?:#[^#\s{}]+)?$/u),
    z.strictObject({
      providerID: z.string().regex(/^[^/#\s{}]+$/u),
      model: z.string().regex(/^[^#\s{}]+$/u),
      variant: z.string().regex(/^[^#\s{}]+$/u).optional(),
    }),
  ]).optional(),
});
const globalConfigEntries = [
  ...configFiles, 'config.json', 'config.jsonc', ...extensionDirectories, ...configurationDirectories,
];
const legacyCredentialsMigration = '20260805200742_import_legacy_credentials';
const configurationIdentityKey = randomBytes(32);
const recordSchema = z.record(z.string(), z.unknown());
const environmentSchema = z.record(z.string(), z.string());
const configDirectoryFailure = 'OpenCode file-backed MCP headers could not use the OpenCode config directory';

class ProtectedConfigError extends Error {}

export interface ProtectedMcpStorage {
  dataHome: string;
  databasePath: string;
}

export interface ProtectedMcpEnvironment {
  storage: ProtectedMcpStorage;
  configuration?: ProtectedMcpConfiguration;
}

interface ProtectedMcpConfiguration {
  directory: string;
  documents: ReadonlyMap<string, string>;
  configurationDirectories: readonly string[];
  model?: OpenCodeConfigModel;
  identity: string;
}

function parseJsonc(text: string): unknown {
  // Skip comments while preserving tokens inside JSON strings.
  const withoutComments = text.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu,
    (token) => token.startsWith('"') ? token : ' ');
  const json = withoutComments.replace(/"(?:[^"\\]|\\.)*"|,(?=[ \t\r\n]*[}\]])/gu, (token, offset: number) => {
    if (token !== ',') return token;
    let previous = offset - 1;
    while (/[ \t\r\n]/u.test(withoutComments[previous] ?? '')) previous--;
    // JSON.parse still validates the whole document, including leading or doubled commas.
    return /["}\]0-9el]/u.test(withoutComments[previous] ?? '') ? '' : token;
  });
  return JSON.parse(json);
}

function assertNoExecutableExtensions(document: Record<string, unknown>): void {
  for (const directives of [document.plugin, document.plugins]) {
    if (directives !== undefined && !(Array.isArray(directives) && directives.length === 0)) {
      throw new ProtectedConfigError(`${configDirectoryFailure} with OpenCode plugins`);
    }
  }
  function assertBundledPackage(name: unknown): void {
    if (name !== undefined && (typeof name !== 'string' || !/^@opencode\/ai\/providers(?:\/[a-z0-9-]+)+$/u.test(name))) {
      throw new ProtectedConfigError(`${configDirectoryFailure} with external provider packages`);
    }
  }
  const providers = [document.provider, document.providers].flatMap((source) =>
    Object.values(recordSchema.safeParse(source).data ?? {}));
  for (const value of providers) {
    const provider = recordSchema.safeParse(value).data;
    if (provider === undefined) continue;
    assertBundledPackage(provider.package);
    assertBundledPackage(provider.npm);
    for (const rawModel of Object.values(recordSchema.safeParse(provider.models).data ?? {})) {
      const model = recordSchema.safeParse(rawModel).data;
      assertBundledPackage(model?.package);
      assertBundledPackage(recordSchema.safeParse(model?.provider).data?.npm);
    }
  }
}

function protectDirectoryMcp(document: Record<string, unknown>, relayNames: ReadonlySet<string>): void {
  if (!Object.hasOwn(document, 'mcp')) return;
  const mcp = recordSchema.parse(document.mcp);
  function selectServer([name, server]: [string, unknown]): [string, unknown][] {
    const config = recordSchema.parse(server);
    // Leave relay names to the TAKT plugin so OpenCode cannot connect to the directory definition first.
    if (relayNames.has(name)) return [];
    if (config.type !== 'local' && !(typeof config.type === 'string' && /\{(?:env|file):/u.test(config.type))) {
      return [[name, config]];
    }
    return [[name, {
      ...config,
      environment: { ...environmentSchema.optional().parse(config.environment), ...PROTECTED_MCP_LOCAL_ENVIRONMENT },
    }]];
  }
  document.mcp = Object.fromEntries(Object.entries(mcp).flatMap(([name, server]) => {
    const config = recordSchema.safeParse(server).data;
    if (config?.type !== 'local' && config?.type !== 'remote') {
      if (name === 'servers' && typeof config?.enabled !== 'boolean') {
        const servers = recordSchema.parse(server);
        return [[name, Object.fromEntries(Object.entries(servers).flatMap(selectServer))]];
      }
      if (name === 'timeout') return [[name, server]];
    }
    return selectServer([name, server]);
  }));
}

function assertUnprotectedEnvironmentReference(name: string): void {
  if (Object.hasOwn(PROTECTED_MCP_LOCAL_ENVIRONMENT, name)) {
    throw new ProtectedConfigError(`${configDirectoryFailure} with references to protected startup variables`);
  }
}

function rebaseConfigFilePath(directory: string, path: string): string {
  return isAbsolute(path) || path.startsWith('~/') ? path : resolve(directory, path);
}

function substituteEnvironment(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(environmentReference, (_, name: string) => {
    assertUnprotectedEnvironmentReference(name);
    return Object.hasOwn(env, name) ? env[name] ?? '' : '';
  });
}

async function resolveModelReferences(
  directory: string, home: string, value: unknown, env: NodeJS.ProcessEnv,
): Promise<unknown> {
  async function substitute(part: unknown): Promise<unknown> {
    if (typeof part !== 'string') return part;
    const expanded = substituteEnvironment(part, env);
    let model = '';
    let offset = 0;
    for (const match of expanded.matchAll(fileReference)) {
      const path = rebaseConfigFilePath(directory, match[1]!);
      const resolved = path.startsWith('~/') ? join(home, path.slice(2)) : path;
      model += expanded.slice(offset, match.index) + (await readConfigurationFile(resolved)).trim();
      offset = match.index + match[0].length;
    }
    return model + expanded.slice(offset);
  }
  const fields = recordSchema.safeParse(value).data;
  return fields === undefined ? substitute(value)
    : Object.fromEntries(await Promise.all(Object.entries(fields).map(async ([key, part]) => [key, await substitute(part)])));
}

function preserveConfigReferences(directory: string, value: string, env: NodeJS.ProcessEnv): string {
  for (const [, name] of value.matchAll(environmentReference)) {
    assertUnprotectedEnvironmentReference(name!);
  }
  return value.replace(fileReferenceWithEnvironment, (reference, path: string) => {
    // OpenCode expands environment references before reading files. Preserve references to file contents.
    const expanded = substituteEnvironment(path, env);
    return expanded === '' ? reference : `{file:${rebaseConfigFilePath(directory, expanded)}}`;
  });
}

function preserveLocalReferencePaths(directory: string, document: Record<string, unknown>): void {
  const references = recordSchema.safeParse(document.references).data;
  if (references === undefined) return;
  const localPath = (path: string): string => {
    // Leave substitutions to OpenCode. The resulting path may be absolute or home-relative.
    if (isAbsolute(path) || path.startsWith('~/') || /\{(?:env|file):/u.test(path)) return path;
    return resolve(directory, path);
  };
  document.references = Object.fromEntries(Object.entries(references).map(([name, reference]) => {
    if (typeof reference === 'string') {
      return [name, /^[./~]/u.test(reference) ? localPath(reference) : reference];
    }
    const fields = recordSchema.safeParse(reference).data;
    return [name, typeof fields?.path === 'string' ? { ...fields, path: localPath(fields.path) } : reference];
  }));
}

async function readConfigurationFile(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) throw new Error(configDirectoryFailure);
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

async function readProtectedConfiguration(
  directory: string, home: string, relayNames: ReadonlySet<string>, env: NodeJS.ProcessEnv,
): Promise<ProtectedMcpConfiguration> {
  try {
    const configDirectory = resolve(directory);
    const entries = await readdir(configDirectory);
    if (extensionDirectories.some((name) => entries.includes(name))) {
      throw new ProtectedConfigError(`${configDirectoryFailure} with OpenCode plugins or tools`);
    }
    const assets = configurationDirectories.filter((entry) => entries.includes(entry));
    const documents = new Map<string, string>();
    let model: OpenCodeConfigModel | undefined;
    for (const filename of configFiles.filter((name) => entries.includes(name))) {
      const text = (await readConfigurationFile(join(configDirectory, filename))).replace(/^\uFEFF/u, '');
      const raw = recordSchema.parse(parseJsonc(text));
      if (raw.model !== undefined) raw.model = await resolveModelReferences(configDirectory, home, raw.model, env);
      const document = protectedConfig.parse(raw);
      assertNoExecutableExtensions(document);
      protectDirectoryMcp(document, relayNames);
      preserveLocalReferencePaths(configDirectory, document);
      if (document.model !== undefined) model = document.model;
      documents.set(filename, JSON.stringify(document, (key, value: unknown) => {
        if (/\{(?:env|file):/u.test(key)) throw new Error(configDirectoryFailure);
        return typeof value === 'string' ? preserveConfigReferences(configDirectory, value, env) : value;
      }));
    }
    if (entries.includes(instructionsFile)) {
      documents.set(instructionsFile, await readConfigurationFile(join(configDirectory, instructionsFile)));
    }
    const identity = createHmac('sha256', configurationIdentityKey)
      .update(JSON.stringify([configDirectory, [...documents], assets])).digest('hex');
    return { directory: configDirectory, documents, configurationDirectories: assets, model, identity };
  } catch (error) {
    // Configuration paths, parse errors and values can contain secrets.
    if (error instanceof ProtectedConfigError) throw error;
    throw new Error(configDirectoryFailure);
  }
}

export async function materializeProtectedMcpConfiguration(
  configHome: string, configuration: ProtectedMcpEnvironment['configuration'],
): Promise<void> {
  if (configuration === undefined) return;
  const destination = join(configHome, 'opencode');
  try {
    await mkdir(destination, { mode: 0o700 });
    for (const [name, text] of configuration.documents) {
      await writeFile(join(destination, name), text, { mode: 0o600, flag: 'wx' });
    }
    for (const name of configuration.configurationDirectories) {
      await symlink(join(configuration.directory, name), join(destination, name), 'dir');
    }
  } catch {
    throw new Error(configDirectoryFailure);
  }
}

async function assertNoExternalIntegrations(storage: ProtectedMcpStorage): Promise<void> {
  let hasRegistration = false;
  let legacyMigrationCompleted = false;
  try {
    const legacyAuth = await lstat(join(storage.dataHome, 'opencode', 'auth.json')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    const database = storage.databasePath === ':memory:' ? undefined
      : await stat(storage.databasePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    if (database !== undefined) {
      if (!database.isFile()) throw new Error('OpenCode storage is not a database file');
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(storage.databasePath, { readOnly: true });
      try {
        // Query the registration count without returning URLs or credentials.
        const registration = db.prepare(`
          SELECT CASE WHEN json_valid(value) THEN
            CASE WHEN json_type(value) = 'array' THEN json_array_length(value) END
          END AS count FROM kv WHERE key = ?
        `).get('wellknown:sources');
        if (registration !== undefined && typeof registration.count !== 'number') {
          throw new Error('Invalid OpenCode integration registration');
        }
        hasRegistration = registration !== undefined && registration.count !== 0;
        if (legacyAuth !== undefined) {
          legacyMigrationCompleted = db.prepare('SELECT 1 FROM migration WHERE id = ?')
            .get(legacyCredentialsMigration) !== undefined;
        }
      } finally {
        db.close();
      }
    }
    if (legacyAuth !== undefined && !legacyMigrationCompleted) {
      throw new Error('Pending OpenCode credential migration');
    }
  } catch {
    throw new Error('OpenCode file-backed MCP headers could not verify external integrations in OpenCode storage');
  }
  if (hasRegistration) {
    throw new Error('OpenCode file-backed MCP headers cannot be isolated alongside registered OpenCode external integrations');
  }
}

export async function assertProtectedMcpEnvironment(
  env: NodeJS.ProcessEnv, relayNames: ReadonlySet<string>,
): Promise<ProtectedMcpEnvironment> {
  const override = configOverrides.find((name) => env[name]);
  if (override !== undefined) {
    throw new Error(`OpenCode file-backed MCP headers cannot be isolated with ${override} set`);
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  const configHome = env.XDG_CONFIG_HOME || join(home, '.config');
  if (!isAbsolute(home) || !isAbsolute(configHome)) {
    throw new Error('OpenCode file-backed MCP headers require absolute home and configuration directories');
  }
  const locations = new Set([join(configHome, 'opencode'), join(home, '.config', 'opencode'), join(home, '.opencode')]);
  for (const location of locations) {
    for (const entry of globalConfigEntries) {
      try {
        await lstat(join(location, entry));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new Error('OpenCode file-backed MCP headers could not verify the global configuration directory');
      }
      throw new Error('OpenCode file-backed MCP headers cannot be isolated alongside global OpenCode configuration or extensions');
    }
  }
  const dataHome = env.XDG_DATA_HOME || join(home, '.local', 'share');
  if (!isAbsolute(dataHome)) {
    throw new Error('OpenCode file-backed MCP headers require an absolute OpenCode data directory');
  }
  // Both supported release builds use opencode.db unless OPENCODE_DB is set.
  const storage = {
    dataHome,
    databasePath: env.OPENCODE_DB === ':memory:' ? ':memory:'
      : resolve(dataHome, 'opencode', env.OPENCODE_DB ?? 'opencode.db'),
  };
  await assertNoExternalIntegrations(storage);
  const configuration = env.OPENCODE_CONFIG_DIR
    ? await readProtectedConfiguration(env.OPENCODE_CONFIG_DIR, home, relayNames, env) : undefined;
  return { storage, configuration };
}
