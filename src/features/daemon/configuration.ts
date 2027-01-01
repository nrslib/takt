import { lstat, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseCredentialAwareYaml, warnLegacyConfigCredentials } from '../../infra/config/credentials.js';
import { z } from 'zod/v4';
import { hasCode, readPrivateFile } from '../../infra/daemon/privateFile.js';
import { envVarNameFromPath, GLOBAL_ENV_SPECS, parseEnvValue, setNestedConfigValue, type EnvValueType } from '../../infra/config/env/config-env-overrides.js';
import { isDebugLoggingConfigured } from '../../infra/config/debugLogging.js';
import { DaemonConfigSchema } from '../../core/models/daemon-config-schema.js';
import { LoggingConfigSchema } from '../../core/models/schema-base.js';
import { DirectorSlackConfigSchema, GlobalManagerSlackConfigSchema, ProjectManagerSlackConfigSchema, MergeConfigSchema } from '../../core/models/config-schemas.js';
import { getErrorMessage } from '../../shared/utils/error.js';

const maxConfigBytes = 256 * 1024;
// Invalid debug settings must not prevent daemon startup or snapshot reads.
const logging = LoggingConfigSchema.pick({ debug: true, trace: true, level: true }).optional().catch(undefined);
const debugEnvSpecs = GLOBAL_ENV_SPECS.filter(({ path }) =>
  path === 'logging' || path === 'logging.debug' || path === 'logging.trace' || path === 'logging.level');
const config = z.object({
  merge: MergeConfigSchema.in.pick({ ci: true }).strip().optional(),
  daemon: DaemonConfigSchema.optional(),
  language: z.enum(['ja', 'en']).optional(),
  logging,
  manager: z.object({ auto_run: z.boolean().optional(), notifications: z.partialRecord(z.enum(['question', 'awaiting_merge', 'completed', 'progress', 'blocked', 'custom']), z.boolean()).optional(), patrol_interval: z.number().int().positive().optional() }).passthrough().optional(),
  director: z.object({ slack: DirectorSlackConfigSchema.optional(), patrol_interval: z.unknown().optional() }).strict().optional(),
});
const projectConfig = config.extend({ manager: config.shape.manager.unwrap().extend({ slack: ProjectManagerSlackConfigSchema.optional() }).optional() });
const globalConfig = config.extend({ manager: config.shape.manager.unwrap().extend({ slack: GlobalManagerSlackConfigSchema.optional() }).optional() });

async function throwIfBrokenDaemonConfigurationSymlink(path: string, wasSymlink: boolean, cause?: unknown): Promise<void> {
  if (!wasSymlink) return;
  const currentEntry = await lstat(path).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (!currentEntry?.isSymbolicLink()) return;

  const message = `Broken daemon configuration symlink: ${path}`;
  if (cause === undefined) throw new Error(message);
  throw new Error(message, { cause });
}

/** 通信・観測に使う列だけを読む。実行用の設定解決はターン子が所有する。 */
async function readConfiguration<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S>> {
  const entry = await lstat(path).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (entry === undefined) return schema.parse({});
  const resolvedPath = await realpath(path).catch(async (error: unknown) => {
    if (hasCode(error, 'ENOENT')) {
      await throwIfBrokenDaemonConfigurationSymlink(path, entry.isSymbolicLink(), error);
      return undefined;
    }
    throw error;
  });
  if (resolvedPath === undefined) return schema.parse({});
  let bytes: Buffer | undefined;
  try {
    if (entry.isSymbolicLink() && !(await stat(resolvedPath)).isFile()) {
      throw new Error(`Not a regular file: ${resolvedPath}`);
    }
    bytes = await readPrivateFile(resolvedPath, maxConfigBytes);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      await throwIfBrokenDaemonConfigurationSymlink(path, entry.isSymbolicLink(), error);
      return schema.parse({});
    }
    if (!entry.isSymbolicLink()) throw error;
    throw new Error(
      `Cannot read daemon configuration symlink ${path} -> ${resolvedPath} as a regular file of at most ${maxConfigBytes} bytes: ${getErrorMessage(error)}`,
      { cause: error },
    );
  }
  if (bytes === undefined) {
    await throwIfBrokenDaemonConfigurationSymlink(path, entry.isSymbolicLink());
    return schema.parse({});
  }
  const raw = parseCredentialAwareYaml(bytes.toString('utf8'), path);
  warnLegacyConfigCredentials(path, raw);
  return schema.parse(raw);
}

export function readDaemonConfiguration(path: string) {
  return readConfiguration(path, projectConfig);
}

export function globalDaemonConfiguration(directory: string) {
  return readConfiguration(join(directory, 'config.yaml'), globalConfig);
}

function parseDebugEnvValue(key: string, value: string, type: EnvValueType): unknown {
  if (type !== 'boolean') return parseEnvValue(key, value, type);
  // Match the traced-config global resolver's Boolean coercion before schema validation.
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return value;
}

export function isDaemonDebugLoggingEnabled(configured: z.infer<typeof logging>): boolean {
  const resolved: Record<string, unknown> = { logging: { ...configured } };
  try {
    for (const { path, type } of debugEnvSpecs) {
      const key = envVarNameFromPath(path);
      const value = process.env[key];
      if (value !== undefined) setNestedConfigValue(resolved, path, parseDebugEnvValue(key, value, type));
    }
  } catch {
    // An invalid logging override disables diagnostics without disrupting the daemon.
    return false;
  }
  return isDebugLoggingConfigured(logging.parse(resolved.logging));
}
