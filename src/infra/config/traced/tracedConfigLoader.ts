import { existsSync, readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import type { SchemaShape, TracedValue } from 'traced-config';
import { setNestedConfigValue } from '../env/config-env-overrides.js';
import {
  getGlobalTracedSchema,
  getProjectTracedSchema,
  type TracedOrigin,
} from './tracedConfigSchema.js';
import { loadTraceEntriesViaRuntime } from './tracedConfigRuntimeBridge.js';
import {
  assertNoRemovedProviderOptionConfigurationValues,
  assertNoRemovedProviderOptionEnvironmentVariables,
} from '../providerOptionsContract.js';

type TraceEntry = {
  traced: TracedValue<unknown>;
};

export interface ConfigTrace {
  getOrigin(path: string): TracedOrigin;
  getFileValue(path: string): unknown;
  getFileOrigin(path: string): 'global' | 'local' | undefined;
}

interface LoadConfigTraceOptions {
  configPath: string;
  content?: string;
  fileOrigin: 'global' | 'local';
  schema: SchemaShape;
  parseErrorPrefix?: string;
  rootObjectError?: string;
  sanitize?: (value: unknown) => unknown;
  filePreferredEnvPaths: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getNestedConfigValue(
  value: Record<string, unknown>,
  path: string,
): unknown {
  return path.split('.').reduce<unknown>((current, segment) => {
    if (!isRecord(current)) {
      return undefined;
    }
    return current[segment];
  }, value);
}

function createYamlParser(options: LoadConfigTraceOptions): (content: string) => unknown {
  return (content: string): unknown => {
    let parsed: unknown;
    try {
      parsed = parseYaml(content);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (options.parseErrorPrefix) {
        throw new Error(`${options.parseErrorPrefix}: ${message}`);
      }
      throw new Error(message);
    }

    const sanitized = options.sanitize ? options.sanitize(parsed) : parsed;
    if (sanitized != null && !isRecord(sanitized)) {
      throw new Error(options.rootObjectError ?? `Configuration error: ${options.configPath} must be a YAML object.`);
    }
    return sanitized ?? {};
  };
}

function getNearestTraceEntry(
  traceEntries: ReadonlyMap<string, TracedValue<unknown>>,
  path: string,
): TraceEntry | undefined {
  let current = path;
  while (current.length > 0) {
    const traced = traceEntries.get(current);
    if (traced && traced.origin !== 'default') {
      return { traced };
    }
    const lastDot = current.lastIndexOf('.');
    if (lastDot < 0) {
      break;
    }
    current = current.slice(0, lastDot);
  }
  return undefined;
}

function getOriginPrecedence(origin: TracedOrigin): number {
  if (origin === 'cli') return 4;
  if (origin === 'env') return 3;
  if (origin === 'local') return 2;
  if (origin === 'global') return 1;
  return 0;
}

function shouldBlockDescendantTraceEntry(
  ancestor: TracedValue<unknown>,
  descendant: TracedValue<unknown> | undefined,
): boolean {
  if (ancestor.origin !== 'env' && ancestor.origin !== 'cli') {
    return false;
  }
  if (!descendant || descendant.origin === 'default') {
    return true;
  }
  return getOriginPrecedence(ancestor.origin) > getOriginPrecedence(descendant.origin);
}

function getBlockingAncestorTraceEntry(
  traceEntries: ReadonlyMap<string, TracedValue<unknown>>,
  path: string,
): TraceEntry | undefined {
  const descendant = traceEntries.get(path);
  const segments = path.split('.');
  for (let index = 1; index < segments.length; index += 1) {
    const ancestorKey = segments.slice(0, index).join('.');
    const traced = traceEntries.get(ancestorKey);
    if (traced && shouldBlockDescendantTraceEntry(traced, descendant)) {
      return { traced };
    }
  }
  return undefined;
}

function buildRawConfig(
  schemaKeys: readonly string[],
  traceEntries: ReadonlyMap<string, TracedValue<unknown>>,
  parsedConfig: Record<string, unknown>,
  filePreferredEnvPaths: ReadonlySet<string>,
): Record<string, unknown> {
  const rawConfig: Record<string, unknown> = {};
  const keys = [...schemaKeys].sort(
    (left, right) => left.split('.').length - right.split('.').length,
  );

  for (const key of keys) {
    const traced = traceEntries.get(key);
    if (!traced || traced.origin === 'default') {
      continue;
    }
    if (getBlockingAncestorTraceEntry(traceEntries, key)) {
      continue;
    }
    setNestedConfigValue(rawConfig, key, traced.value);
  }

  for (const path of filePreferredEnvPaths) {
    if (!schemaKeys.includes(path)) {
      continue;
    }
    const parsedValue = getNestedConfigValue(parsedConfig, path);
    if (parsedValue !== undefined) {
      setNestedConfigValue(rawConfig, path, parsedValue);
    }
  }

  return rawConfig;
}

/**
 * Load YAML and environment values with their origins, then assemble the effective config.
 * Validate forbidden source values before leaf overrides can hide legacy effort settings.
 */
export function loadConfigTrace(options: LoadConfigTraceOptions): {
  parsedConfig: Record<string, unknown>;
  rawConfig: Record<string, unknown>;
  trace: ConfigTrace;
} {
  assertNoRemovedProviderOptionEnvironmentVariables();
  const parser = createYamlParser(options);
  const filePreferredEnvPaths = new Set(options.filePreferredEnvPaths);
  const content = options.content ?? (existsSync(options.configPath) ? readFileSync(options.configPath, 'utf-8') : undefined);
  const parsedConfig = content === undefined ? {} : parser(content) as Record<string, unknown>;
  assertNoRemovedProviderOptionConfigurationValues(parsedConfig);
  const traceEntries = loadTraceEntriesViaRuntime(options.schema, options.fileOrigin, parsedConfig);
  const rootProviderOptions = traceEntries.get('provider_options');
  if (rootProviderOptions?.origin === 'env') {
    // Validate the root JSON source before leaf overrides can hide a forbidden value.
    // An inherited env origin is not proof of the dedicated effort env variable.
    assertNoRemovedProviderOptionConfigurationValues({ provider_options: rootProviderOptions.value });
  }
  const rawConfig = buildRawConfig(Object.keys(options.schema), traceEntries, parsedConfig, filePreferredEnvPaths);

  const trace: ConfigTrace = {
    getFileValue(path: string): unknown {
      return getNestedConfigValue(parsedConfig, path);
    },
    getFileOrigin(path: string): 'global' | 'local' | undefined {
      return getNestedConfigValue(parsedConfig, path) === undefined
        ? undefined
        : options.fileOrigin;
    },
    getOrigin(path: string): TracedOrigin {
      if (
        filePreferredEnvPaths.has(path)
        && getNestedConfigValue(parsedConfig, path) !== undefined
      ) {
        return options.fileOrigin;
      }
      const blockingAncestor = getBlockingAncestorTraceEntry(traceEntries, path);
      if (blockingAncestor) {
        return blockingAncestor.traced.origin;
      }
      return getNearestTraceEntry(traceEntries, path)?.traced.origin ?? 'default';
    },
  };

  return { parsedConfig, rawConfig, trace };
}

export function loadGlobalConfigTrace(
  configPath: string,
  sanitize: (value: unknown) => unknown,
  filePreferredEnvPaths: readonly string[],
  content?: string,
): { parsedConfig: Record<string, unknown>; rawConfig: Record<string, unknown>; trace: ConfigTrace } {
  return loadConfigTrace({
    configPath,
    content,
    fileOrigin: 'global',
    schema: getGlobalTracedSchema(),
    rootObjectError: 'Configuration error: ~/.takt/config.yaml must be a YAML object.',
    sanitize,
    filePreferredEnvPaths,
  });
}

export function loadProjectConfigTrace(
  configPath: string,
  filePreferredEnvPaths: readonly string[],
  content?: string,
): { parsedConfig: Record<string, unknown>; rawConfig: Record<string, unknown>; trace: ConfigTrace } {
  return loadConfigTrace({
    configPath,
    content,
    fileOrigin: 'local',
    schema: getProjectTracedSchema(),
    parseErrorPrefix: `Configuration error: failed to parse ${configPath}`,
    rootObjectError: `Configuration error: ${configPath} must be a YAML object.`,
    filePreferredEnvPaths,
  });
}
