import { stringify } from 'yaml';
import { z } from 'zod/v4';
import { GlobalConfigSchema, ProjectConfigSchema } from '../../core/models/config-schemas.js';
import type { SettingsField, SettingsFieldCatalogEntry, SettingsYamlFile } from '../../core/models/settings-yaml.js';
import { RuntimeProviderFileSchema } from '../../infra/config/runtime-provider/schema.js';
import { projectConfigDefault } from '../../infra/config/resolveConfigValue.js';
import { configFieldHelp, runtimeFieldHelp } from './settings-field-help.js';

const localDefaultKeys = {
  concurrency: 'concurrency', minimal_output: 'minimalOutput', task_poll_interval_ms: 'taskPollIntervalMs',
  interactive_preview_steps: 'interactivePreviewSteps', sync_project_local_takt_on_retry: 'syncProjectLocalTaktOnRetry',
  auto_requeue_max_attempts: 'autoRequeueMaxAttempts', ignore_exceed: 'ignoreExceed',
} as const;

type Scope = 'global' | 'project';
type JsonSchema = z.core.JSONSchema.JSONSchema;

export function settingsSchema(file: 'runtime.yaml', scope: Scope): typeof RuntimeProviderFileSchema;
export function settingsSchema(file: 'config.yaml', scope: Scope): typeof GlobalConfigSchema | typeof ProjectConfigSchema;
export function settingsSchema(file: SettingsYamlFile, scope: Scope) {
  if (file === 'runtime.yaml') return RuntimeProviderFileSchema;
  return scope === 'global' ? GlobalConfigSchema : ProjectConfigSchema;
}

const catalogs = {
  global: fieldsFor('config.yaml', 'global'),
  project: fieldsFor('config.yaml', 'project'),
  runtime: fieldsFor('runtime.yaml', 'global'),
};

export function settingsFields(file: SettingsYamlFile, scope: Scope): readonly SettingsField[] {
  return settingsFieldCatalog(file, scope).map(({ english: _english, ...field }) => field);
}

export function settingsFieldCatalog(file: SettingsYamlFile, scope: Scope): readonly SettingsFieldCatalogEntry[] {
  return catalogs[file === 'runtime.yaml' ? 'runtime' : scope];
}

function fieldsFor(file: SettingsYamlFile, scope: Scope): readonly SettingsFieldCatalogEntry[] {
  const schema = file === 'runtime.yaml' ? RuntimeProviderFileSchema : scope === 'global' ? GlobalConfigSchema : ProjectConfigSchema;
  const root = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  const global = file === 'config.yaml' ? z.toJSONSchema(settingsSchema(file, 'global'), { io: 'input', unrepresentable: 'any' }) : undefined;
  const help = file === 'runtime.yaml' ? runtimeFieldHelp : configFieldHelp;
  return Object.entries(root.properties ?? {}).map(([name, property]) => {
    const field = typeof property === 'boolean' ? {} : property;
    const hints = help[name];
    if (hints === undefined) throw new Error(`Missing help for ${file}:${name}`);
    const localKey = Object.hasOwn(localDefaultKeys, name) ? localDefaultKeys[name as keyof typeof localDefaultKeys] : undefined;
    const globalField = global?.properties?.[name];
    const defaultValue = field.default ?? field._prefault ?? (typeof globalField === 'object' ? globalField.default ?? globalField._prefault : undefined)
      ?? (localKey === undefined ? undefined : projectConfigDefault(localKey)) ?? hints.defaultValue;
    const choices = field.const !== undefined ? [field.const] : field.enum;
    const kind = choices !== undefined ? 'choice' : field.type === 'integer' ? 'number'
      : field.type === 'string' || field.type === 'number' || field.type === 'boolean' ? field.type : 'yaml';
    return {
      name,
      required: root.required?.includes(name) === true,
      description: hints.description.ja,
      exampleYaml: stringify({ [name]: hints.example }).trimEnd(),
      defaultYaml: defaultValue === undefined ? undefined : stringify(defaultValue).trimEnd(),
      defaultNote: hints.defaultNote?.ja,
      english: {
        description: hints.description.en,
        defaultNote: hints.defaultNote?.en,
        ...(hints.englishExample === undefined ? {} : { exampleYaml: stringify({ [name]: hints.englishExample }).trimEnd() }),
      },
      kind,
      choices,
      minimum: field.minimum,
      maximum: field.maximum,
      integer: field.type === 'integer' ? true : undefined,
      nestedKeys: [...new Set(nestedKeys(field, ''))],
    };
  });
}

function nestedKeys(schema: JsonSchema, prefix: string): string[] {
  const keys = Object.entries(schema.properties ?? {}).flatMap(([key, child]) => {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    return typeof child === 'boolean' ? [path] : [path, ...nestedKeys(child, path)];
  });
  const branches = [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])];
  keys.push(...branches.flatMap((branch) => nestedKeys(branch, prefix)));
  if (typeof schema.items === 'object' && !Array.isArray(schema.items)) {
    const path = `${prefix}[]`;
    keys.push(path, ...nestedKeys(schema.items, path));
  }
  if (schema.additionalProperties === true || typeof schema.additionalProperties === 'object') {
    const path = prefix === '' ? '*' : `${prefix}.*`;
    keys.push(path);
    if (typeof schema.additionalProperties === 'object') keys.push(...nestedKeys(schema.additionalProperties, path));
  }
  return keys;
}
