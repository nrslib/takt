import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { GlobalConfigSchema, ProjectConfigSchema } from '../core/models/config-schemas.js';
import { RuntimeProviderFileSchema } from '../infra/config/runtime-provider/schema.js';
import { settingsFields } from '../features/web-ui/settings-fields.js';

const catalogs = [
  ['global config', settingsFields('config.yaml', 'global'), GlobalConfigSchema.shape],
  ['project config', settingsFields('config.yaml', 'project'), ProjectConfigSchema.shape],
  ['runtime', settingsFields('runtime.yaml', 'global'), RuntimeProviderFileSchema.shape],
] as const;

describe('settings catalog help', () => {
  it.each(catalogs)('supplies a description and a valid example for every %s field', (_name, fields, schemas) => {
    expect(fields.map(({ name }) => name)).toEqual(Object.keys(schemas));
    for (const { name, description, exampleYaml } of fields) {
      expect(description.trim(), name).not.toBe('');
      const example = parse(exampleYaml) as Record<string, unknown>;
      expect(Object.keys(example)).toEqual([name]);
      const schema = (schemas as Record<string, { safeParse(value: unknown): { success: boolean } }>)[name];
      expect(schema?.safeParse(example[name]).success, exampleYaml).toBe(true);
    }
  });

  it('reports unset runtime defaults and keeps the example separate', () => {
    expect(settingsFields('config.yaml', 'project').find(({ name }) => name === 'concurrency')).toMatchObject({
      defaultYaml: '1', exampleYaml: 'concurrency: 2',
    });
    expect(settingsFields('config.yaml', 'global').find(({ name }) => name === 'minimal_output')).toMatchObject({ defaultYaml: 'false' });
  });
});
