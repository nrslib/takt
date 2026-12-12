import { z } from 'zod/v4';
import { GlobalConfigSchema, ProjectConfigSchema } from '../../core/models/config-schemas.js';
import type { SettingsField, SettingsYamlFile } from '../../core/models/settings-yaml.js';
import { RuntimeProviderFileSchema } from '../../infra/config/runtime-provider/schema.js';

type Scope = 'global' | 'project';
type JsonSchema = z.core.JSONSchema.JSONSchema;

export function settingsSchema(file: 'runtime.yaml', scope: Scope): typeof RuntimeProviderFileSchema;
export function settingsSchema(file: 'config.yaml', scope: Scope): typeof GlobalConfigSchema | typeof ProjectConfigSchema;
export function settingsSchema(file: SettingsYamlFile, scope: Scope) {
  if (file === 'runtime.yaml') return RuntimeProviderFileSchema;
  return scope === 'global' ? GlobalConfigSchema : ProjectConfigSchema;
}

const catalogs = {
  global: fieldsFor(settingsSchema('config.yaml', 'global')),
  project: fieldsFor(settingsSchema('config.yaml', 'project')),
  runtime: fieldsFor(settingsSchema('runtime.yaml', 'global')),
};

export function settingsFields(file: SettingsYamlFile, scope: Scope): readonly SettingsField[] {
  return catalogs[file === 'runtime.yaml' ? 'runtime' : scope];
}

function fieldsFor(schema: z.ZodType): readonly SettingsField[] {
  const root = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  return Object.entries(root.properties ?? {}).map(([name, property]) => {
    const field = typeof property === 'boolean' ? {} : property;
    const choices = field.const !== undefined ? [field.const] : field.enum;
    const kind = choices !== undefined ? 'choice' : field.type === 'integer' ? 'number'
      : field.type === 'string' || field.type === 'number' || field.type === 'boolean' ? field.type : 'yaml';
    return {
      name,
      required: root.required?.includes(name) === true,
      hasDefault: Object.hasOwn(field, 'default') || Object.hasOwn(field, '_prefault'),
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
