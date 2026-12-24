import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { GlobalConfigSchema, ProjectConfigSchema } from '../core/models/config-schemas.js';
import { RuntimeProviderFileSchema } from '../infra/config/runtime-provider/schema.js';
import { settingsFieldCatalog, settingsFields } from '../features/web-ui/settings-fields.js';

const catalogs = [
  ['global config', 'config.yaml', 'global', GlobalConfigSchema.shape],
  ['project config', 'config.yaml', 'project', ProjectConfigSchema.shape],
  ['global runtime', 'runtime.yaml', 'global', RuntimeProviderFileSchema.shape],
  ['project runtime', 'runtime.yaml', 'project', RuntimeProviderFileSchema.shape],
] as const;

describe('settings catalog help', () => {
  it.each(catalogs)('supplies bilingual help and a valid example for every %s field', (_name, file, scope, schemas) => {
    const fields = settingsFieldCatalog(file, scope);
    expect(fields.map(({ name }) => name)).toEqual(Object.keys(schemas));
    const guide = settingsFields(file, scope);
    for (const [index, { english, ...field }] of fields.entries()) {
      const { name, description, defaultNote, exampleYaml } = field;
      expect(description, name).toMatch(/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u);
      expect(english.description, name).toMatch(/[a-z]/iu);
      expect(english.description, name).not.toMatch(/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u);
      if (defaultNote !== undefined) {
        expect(defaultNote.trim(), name).not.toBe('');
        expect(english.defaultNote, name).toMatch(/[a-z]/iu);
        expect(english.defaultNote, name).not.toMatch(/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u);
      } else {
        expect(english.defaultNote, name).toBeUndefined();
      }
      expect(guide[index]).toStrictEqual(field);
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
