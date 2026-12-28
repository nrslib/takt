import { lstat, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

const configOverrides = ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CLI_CONFIG_CONTENT'];
const globalConfigEntries = [
  'opencode.json', 'opencode.jsonc', 'config.json', 'config.jsonc', 'plugin', 'plugins',
  'agent', 'agents', 'command', 'commands', 'skill', 'skills', 'tool', 'tools',
];
const legacyCredentialsMigration = '20260805200742_import_legacy_credentials';

export interface ProtectedMcpStorage {
  dataHome: string;
  databasePath: string;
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
  env: NodeJS.ProcessEnv,
  directServers: Readonly<Record<string, unknown>> | undefined,
): Promise<ProtectedMcpStorage> {
  const override = configOverrides.find((name) => env[name]);
  if (override !== undefined) {
    throw new Error(`OpenCode file-backed MCP headers cannot be isolated with ${override} set`);
  }
  if (Object.values(directServers ?? {}).some((server) =>
    typeof server === 'object' && server !== null && 'type' in server && server.type === 'local')) {
    throw new Error('OpenCode file-backed MCP headers cannot be isolated alongside a local MCP server');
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
  return storage;
}
