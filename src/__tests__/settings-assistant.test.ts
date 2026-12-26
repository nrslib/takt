import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { listSettingsLocalPaths, type SettingsYamlFile } from '../core/models/settings-yaml.js';
import { protectSettingsYaml, ProtectedSettingsError, redactSettingsData, restoreSettingsYaml,
  settingsModelValues as projectModelValues } from '../features/web-ui/settings-privacy.js';
import { applySettingsYamlPatch, SettingsPatchError } from '../features/web-ui/settings-yaml-patch.js';

function settingsModelValues(source: string, file: SettingsYamlFile, sharedPaths: ReadonlySet<string>): unknown {
  const { valuesOnlyContent, values, keyNames } = protectSettingsYaml(source, file);
  return redactSettingsData(projectModelValues(valuesOnlyContent, file, sharedPaths, keyNames), values);
}

describe('settings YAML operations', () => {
  it('adds and removes a flow entry while preserving its neighbors and comment', () => {
    const initial = 'version: 1\nloop_analysis: { output: file } # Keep\n';
    const added = applySettingsYamlPatch(initial, { op: 'add', path: ['loop_analysis', 'enabled'], value: true });
    expect(added.content).toBe('version: 1\nloop_analysis: { enabled: true, output: file } # Keep\n');
    const removed = applySettingsYamlPatch(added.content, { op: 'remove', path: ['loop_analysis', 'output'] });
    expect(parse(removed.content)).toEqual({ version: 1, loop_analysis: { enabled: true } });
    expect(removed.content).toContain('# Keep');
    expect(removed.change).toEqual({ op: 'remove', path: ['loop_analysis', 'output'], before: 'file' });
  });

  it('updates an array item to null and reports an explicit null value', () => {
    const result = applySettingsYamlPatch('values: [1, 2]\nother: "keep"\n', { op: 'replace', path: ['values', 1], value: null });
    expect(result.content).toBe('values: [1, null]\nother: "keep"\n');
    expect(result.change).toEqual({ op: 'replace', path: ['values', 1], before: 2, after: null });
  });

  it.each(['values: [a, b]\n', 'values:\n  - a\n  - b\n'])('inserts and appends values at the requested sequence indices in %j', (source) => {
    const inserted = applySettingsYamlPatch(source, { op: 'add', path: ['values', 1], value: 'middle' });
    const appended = applySettingsYamlPatch(inserted.content, { op: 'add', path: ['values', 3], value: 'last' });
    expect(parse(appended.content)).toEqual({ values: ['a', 'middle', 'b', 'last'] });
  });

  it('rejects adding a value to a present key, even when its value is null', () => {
    expect(() => applySettingsYamlPatch('present: null\n', { op: 'add', path: ['present'], value: 'new' })).toThrow(SettingsPatchError);
  });

  it.each([false, true])('adds a map key inside the selected block sequence item with a neighbor=%s', (withNeighbor) => {
    const source = 'candidates:\n  - profile: sol-high\n' + (withNeighbor ? '  - profile: astra-medium # Keep\n' : '');
    const { content } = applySettingsYamlPatch(source, { op: 'add', path: ['candidates', 0, 'tier'], value: 'high' });
    expect(parse(content)).toEqual({ candidates: [{ profile: 'sol-high', tier: 'high' }, ...(withNeighbor ? [{ profile: 'astra-medium' }] : [])] });
    if (withNeighbor) expect(content).toContain('  - profile: astra-medium # Keep\n');
  });

  it.each(['  - tier: high\n    profile: sol-high\n', '  - profile: sol-high\n    tier: high\n'])('removes a map key without removing its block sequence item in %j', (first) => {
    const source = 'candidates:\n' + first + '  - profile: astra-medium # Keep\n';
    const { content } = applySettingsYamlPatch(source, { op: 'remove', path: ['candidates', 0, 'tier'] });
    expect(parse(content)).toEqual({ candidates: [{ profile: 'sol-high' }, { profile: 'astra-medium' }] });
    expect(content).toContain('  - profile: astra-medium # Keep\n');
  });
});

describe('settings privacy', () => {
  it.each([
    'openai_api_key: fixture-merge-private',
    '<<: {openai_api_key: fixture-merge-private}',
    'source: &credentials {openai_api_key: fixture-merge-private}\n<<: *credentials',
    'source: &credentials {openai_api_key: fixture-merge-private}\n<<: [*credentials, {model: ordinary}]',
  ])('protects and restores the original credential source in %j', (body) => {
    const source = `%YAML 1.1\n---\n${body}\nconcurrency: 2\nmodel: "keep << literal"\n"<<": ordinary\n`;
    const safe = protectSettingsYaml(source, 'config.yaml').content;
    expect(safe).not.toContain('fixture-merge-private');
    const projected = settingsModelValues(source, 'config.yaml', new Set());
    expect(projected).toMatchObject({ model: 'keep << literal', openai_api_key: '[REDACTED]', '<<': 'ordinary' });
    expect(JSON.stringify(projected)).not.toContain('fixture-merge-private');
    expect(restoreSettingsYaml(source, safe.replace('concurrency: 2', 'concurrency: 3'), 'config.yaml'))
      .toBe(source.replace('concurrency: 2', 'concurrency: 3'));
    expect(() => restoreSettingsYaml(source, safe.replaceAll('openai_api_key', 'ordinary-key'), 'config.yaml'))
      .toThrow(ProtectedSettingsError);
  });

  it('uses explicit keys and earlier merge sources in YAML precedence order', () => {
    const source = '%YAML 1.1\n---\n<<: [{model: first}, {model: second}]\n"<<": ordinary\nconcurrency: 3\n';
    expect(settingsModelValues(source, 'config.yaml', new Set())).toEqual({ model: 'first', '<<': 'ordinary', concurrency: 3 });
    expect(settingsModelValues(source + 'model: explicit\n', 'config.yaml', new Set()))
      .toEqual({ model: 'explicit', '<<': 'ordinary', concurrency: 3 });
  });

  it('protects shadowed credentials still present in the editable YAML', () => {
    const source = '%YAML 1.1\n---\n<<: [{openai_api_key: fixture-first}, {openai_api_key: fixture-second}]\nopenai_api_key: fixture-explicit\nconcurrency: 2\n';
    const { content } = protectSettingsYaml(source, 'config.yaml');
    const protectedContent = source.replace(/fixture-(?:first|second|explicit)/gu, '"[REDACTED]"');
    expect(content).toBe(protectedContent);
    expect(settingsModelValues(source, 'config.yaml', new Set()))
      .toEqual({ openai_api_key: '[REDACTED]', concurrency: 2 });
    expect(restoreSettingsYaml(source, content.replace('concurrency: 2', 'concurrency: 3'), 'config.yaml'))
      .toBe(source.replace('concurrency: 2', 'concurrency: 3'));
  });

  it('lists and projects local extension sources, initial files, and paths inside Claude deny rules', () => {
    const source = [
      'provider_options:', '  pi: {extensions: [/private/demo.ts, /private/other.ts, "npm:@sample/demo", "git:https://example.invalid/demo"]}',
      '  claude: {permissions: {deny: ["Read(./.env)", "Bash(git status)"]}}',
      'assistant: {init_files: [docs/context.md]}', '',
    ].join('\n');
    expect(listSettingsLocalPaths(parse(source), 'config.yaml')).toEqual(['/private/demo.ts', '/private/other.ts', './.env', 'docs/context.md']);
    expect(settingsModelValues(source, 'config.yaml', new Set(['/private/demo.ts']))).toEqual({
      provider_options: {
        pi: { extensions: ['/private/demo.ts', '[LOCAL PATH]', 'npm:@sample/demo', 'git:https://example.invalid/demo'] },
        claude: { permissions: { deny: ['Read([LOCAL PATH])', 'Bash(git status)'] } },
      },
      assistant: { init_files: ['[LOCAL PATH]'] },
    });
  });
  it('restores a protected block scalar after an unrelated edit and rejects moving its marker', () => {
    const source = 'openai_api_key: |-\n  fixture-block-value\nconcurrency: 2\n';
    const safe = protectSettingsYaml(source, 'config.yaml').content;
    expect(safe).not.toContain('fixture-block-value');
    expect(parse(restoreSettingsYaml(source, safe.replace('concurrency: 2', 'concurrency: 3'), 'config.yaml')))
      .toEqual({ openai_api_key: 'fixture-block-value', concurrency: 3 });
    expect(() => restoreSettingsYaml(source, safe.replace('openai_api_key', 'anthropic_api_key'), 'config.yaml'))
      .toThrow(ProtectedSettingsError);
  });

  it('protects a credential referenced by an alias, including its anchor value', () => {
    const source = 'model: &shared fixture-alias-value\nopenai_api_key: *shared\n';
    const safe = protectSettingsYaml(source, 'config.yaml').content;
    expect(safe).not.toContain('fixture-alias-value');
    expect(parse(restoreSettingsYaml(source, safe, 'config.yaml'))).toEqual(parse(source));
  });

  it.each([
    ['direct', 'demo', '--token=fixture-inline-value'],
    ['alias', '&argument "--token=fixture-inline-value"', '*argument'],
  ])('restores a masked inline MCP credential (%s) after an unrelated edit', (_form, command, argument) => {
    const source = [
      'version: 1', 'loop_analysis: {enabled: true}', 'mcp:', '  servers:', '    demo:',
      `      command: ${command}`, `      args: [${argument}, --mode, standard]`, '',
    ].join('\n');
    const safe = protectSettingsYaml(source, 'runtime.yaml').content;
    expect(safe).not.toContain('fixture-inline-value');
    expect(settingsModelValues(source, 'runtime.yaml', new Set())).toMatchObject({
      mcp: { servers: { demo: { args: ['[REDACTED]', '--mode', 'standard'] } } },
    });
    const candidate = safe.replace('enabled: true', 'enabled: false');
    expect(restoreSettingsYaml(source, candidate, 'runtime.yaml')).toBe(source.replace('enabled: true', 'enabled: false'));
    expect(() => restoreSettingsYaml(source, candidate.replace('[REDACTED]', '--token=replacement-value'), 'runtime.yaml'))
      .toThrow(ProtectedSettingsError);
    const protectedArg = argument === '*argument' ? argument : '"[REDACTED]"';
    const moved = candidate.replace(
      `[${protectedArg}, --mode, standard]`, `[--mode, standard, ${protectedArg}]`,
    );
    expect(moved).not.toBe(candidate);
    expect(() => restoreSettingsYaml(source, moved, 'runtime.yaml')).toThrow(ProtectedSettingsError);
  });

  it('restores a nested credentials mapping from one marker when saving an unrelated field', () => {
    const source = [
      'daemon:', '  remote_worker:', '    host: example.invalid', '    port: 1234', '    credentials:',
      '      git: "${FIXTURE_GIT_TOKEN}"', '      providers:', '        openai: "${FIXTURE_OPENAI_TOKEN}"',
      'concurrency: 2', '',
    ].join('\n');
    const safe = protectSettingsYaml(source, 'config.yaml').content;
    expect(safe).not.toContain('FIXTURE_GIT_TOKEN');
    expect(safe).not.toContain('FIXTURE_OPENAI_TOKEN');
    expect(restoreSettingsYaml(source, safe.replace('concurrency: 2', 'concurrency: 3'), 'config.yaml'))
      .toBe(source.replace('concurrency: 2', 'concurrency: 3'));
  });

  it('redacts duplicate credentials from comments without changing other keys or the mask', () => {
    const source = '# copied: REDACTED\nopenai_api_key: REDACTED\nbase_branch: main # REDACTED\ncursor_api_key: x\nexample: keep\n';
    const { content } = protectSettingsYaml(source, 'config.yaml');
    expect(content).toBe('# copied: [REDACTED]\nopenai_api_key: "[REDACTED]"\nbase_branch: main # [REDACTED]\ncursor_api_key: "[REDACTED]"\nexample: keep\n');
    const candidate = content.replace('example: keep', 'example: "[REDACTED]"');
    expect(restoreSettingsYaml(source, candidate, 'config.yaml'))
      .toBe(source.replace('example: keep', 'example: "[REDACTED]"'));
    expect(parse(restoreSettingsYaml(source, candidate, 'config.yaml')))
      .toEqual({ ...parse(source), example: '[REDACTED]' });
    expect(() => restoreSettingsYaml(source, content.replace('# copied: [REDACTED]', '# changed'), 'config.yaml'))
      .toThrow(ProtectedSettingsError);
  });

  it('collects embedded credentials from ordinary string values before projecting settings', () => {
    const source = 'endpoint: "https://example.invalid/mcp?token=fixture-url-token"\nmodel: fixture-url-token\n';
    expect(settingsModelValues(source, 'runtime.yaml', new Set())).toEqual({
      endpoint: '[REDACTED]', model: '[REDACTED]',
    });
  });

  it('collects embedded credentials from values under numeric YAML keys before projecting settings', () => {
    const source = '123: "token=fixture-numeric-key-token"\nmodel: fixture-numeric-key-token\n';
    expect(settingsModelValues(source, 'runtime.yaml', new Set())).toEqual({
      123: 'token=[REDACTED]', model: '[REDACTED]',
    });
  });

  it('redacts map keys that match known credential values', () => {
    const source = 'openai_api_key: fixture-map-key-secret\nfixture-map-key-secret: ordinary\n';
    const projected = settingsModelValues(source, 'config.yaml', new Set());
    expect(projected).toEqual({
      openai_api_key: '[REDACTED]', '[REDACTED]': 'ordinary',
    });
    expect(JSON.stringify(projected)).not.toContain('fixture-map-key-secret');
  });

  it('preserves sibling workflow categories when multiple names are redacted', () => {
    const firstName = 'fixture-private-category-one';
    const secondName = 'fixture-private-category-two';
    const source = [
      `openai_api_key: ${firstName}`,
      `cursor_api_key: ${secondName}`,
      'workflow_categories:',
      `  ${firstName}: {workflows: [development]}`,
      `  ${secondName}: {workflows: [review]}`,
      '  standard: {workflows: [plan]}',
      '',
    ].join('\n');

    const projected = settingsModelValues(source, 'config.yaml', new Set());
    const { workflow_categories: categories } = z.object({
      workflow_categories: z.record(z.string(), z.unknown()),
    }).parse(projected);

    const originalNames = [firstName, secondName];
    const hasUnmaskedName = Object.keys(categories).some((key) => originalNames.some((name) => key.includes(name)));
    expect(hasUnmaskedName).toBe(false);
    expect(categories.standard).toEqual({ workflows: ['plan'] });
    expect(Object.values(categories)).toEqual(expect.arrayContaining([
      { workflows: ['development'] },
      { workflows: ['review'] },
    ]));
  });

  it('restores a masked category name after a proposed edit to its contents', () => {
    const category = 'fixture-category-name';
    const source = [
      `openai_api_key: ${category}`,
      'workflow_categories:',
      `  ${category}: {workflows: [development]}`,
      '  standard: {workflows: [plan]}',
      '',
    ].join('\n');
    const { content } = protectSettingsYaml(source, 'config.yaml');
    const { workflow_categories: categories } = z.object({
      workflow_categories: z.record(z.string(), z.unknown()),
    }).parse(parse(content));
    const protectedName = Object.keys(categories).find((name) => name !== 'standard');
    if (protectedName === undefined) throw new Error('The protected category is missing');
    expect(protectedName.includes(category)).toBe(false);

    const path = ['workflow_categories', protectedName];
    const proposal = applySettingsYamlPatch(content, { op: 'replace', path: [...path, 'workflows', 0], value: 'review' });
    expect(parse(restoreSettingsYaml(source, proposal.content, 'config.yaml')))
      .toEqual(parse(source.replace('development', 'review')));

    const removal = applySettingsYamlPatch(content, { op: 'remove', path });
    expect(parse(restoreSettingsYaml(source, removal.content, 'config.yaml'))).toEqual({
      openai_api_key: category,
      workflow_categories: { standard: { workflows: ['plan'] } },
    });
  });

  it('keeps distinct map keys when a numbered replacement would contain a protected value', () => {
    const original = { 'fixture-first-shared-tail': 'first', 'fixture-second-shared-tail': 'second' };
    const values = ['fixture-first', 'fixture-second', 'shared-tail-'];
    const projected = z.record(z.string(), z.string()).parse(redactSettingsData(original, new Set(values)));

    expect(Object.values(projected)).toEqual(Object.values(original));
    expect(Object.keys(projected).some((key) => values.some((value) => key.includes(value)))).toBe(false);
  });

  it('keeps global and project values together when redacting assembled settings fields', () => {
    const firstName = 'fixture-private-field-one';
    const secondName = 'fixture-private-field-two';
    const settings = { fields: {
      [firstName]: { global: 'global-value', project: 'project-value' },
      [secondName]: { global: 'other-value', project: null },
      standard: { global: 'keep', project: 'keep' },
    } };
    const projected = redactSettingsData(settings, new Set([firstName, secondName]));
    const { fields } = z.object({ fields: z.record(z.string(), z.unknown()) }).parse(projected);

    const hasUnmaskedName = Object.keys(fields).some((name) => name.includes(firstName) || name.includes(secondName));
    expect(hasUnmaskedName).toBe(false);
    expect(fields.standard).toEqual(settings.fields.standard);
    expect(Object.values(fields)).toEqual(expect.arrayContaining([settings.fields[firstName], settings.fields[secondName]]));
  });

  it('collects embedded credentials from shadowed YAML merge nodes before projecting settings', () => {
    const source = [
      '%YAML 1.1', '---', 'base: &base',
      '  <<: &source {endpoint: "https://example.invalid/mcp?token=fixture-shadowed-token"}',
      '  endpoint: "https://example.invalid/override?token=fixture-override-token"',
      'child:', '  <<: *base', '  endpoint: "https://example.invalid/child?token=fixture-child-token"',
      'model: fixture-shadowed-token', '',
    ].join('\n');
    expect(settingsModelValues(source, 'runtime.yaml', new Set())).toMatchObject({ model: '[REDACTED]' });
    expect(JSON.stringify(settingsModelValues(source, 'runtime.yaml', new Set())))
      .not.toContain('fixture-shadowed-token');
  });

  it('restores comments inside protected slots with their original values and checks outside comments', () => {
    const source = [
      'openai_api_key: |- # copied: fixture-secret', '  fixture-secret',
      'daemon:', '  remote_worker:', '    credentials:',
      '      git: "${FIXTURE_GIT_TOKEN}" # copied: ${FIXTURE_GIT_TOKEN}',
      'concurrency: 2', '# copied outside: ${FIXTURE_GIT_TOKEN}', '',
    ].join('\n');
    const safe = protectSettingsYaml(source, 'config.yaml').content;
    const candidate = safe.replace('concurrency: 2', 'concurrency: 3');
    expect(restoreSettingsYaml(source, candidate, 'config.yaml'))
      .toBe(source.replace('concurrency: 2', 'concurrency: 3'));
    expect(() => restoreSettingsYaml(
      source, candidate.replace('# copied outside: [REDACTED]', '# changed'), 'config.yaml',
    )).toThrow(ProtectedSettingsError);
  });

  it('lists local paths and projects only the directory explicitly shared for the current message', () => {
    const source = 'provider: { directories: { "/private/alpha": first, "/private/beta": second } }\n';
    expect(listSettingsLocalPaths(parse(source), 'runtime.yaml')).toEqual(['/private/alpha', '/private/beta']);
    expect(settingsModelValues(source, 'runtime.yaml', new Set(['/private/alpha'])))
      .toEqual({ provider: { directories: { '/private/alpha': 'first' } } });
    expect(settingsModelValues(source, 'runtime.yaml', new Set())).toEqual({ provider: { directories: {} } });
  });

  it('treats quality gate cwd values as private local paths unless explicitly shared', () => {
    const path = '/private/customer/project';
    const source = `workflow_overrides: {quality_gates: [{cwd: ${path}}]}\n`;
    expect(listSettingsLocalPaths(parse(source), 'config.yaml')).toEqual([path]);
    expect(settingsModelValues(source, 'config.yaml', new Set()))
      .toEqual({ workflow_overrides: { quality_gates: [{ cwd: '[LOCAL PATH]' }] } });
    expect(settingsModelValues(source, 'config.yaml', new Set([path])))
      .toEqual({ workflow_overrides: { quality_gates: [{ cwd: path }] } });
  });

  it('treats submodule entries as paths and preserves the all selector', () => {
    const source = 'submodules: [packages/local]\nmodel: ordinary\n';
    expect(listSettingsLocalPaths(parse(source), 'config.yaml')).toEqual(['packages/local']);
    expect(settingsModelValues(source, 'config.yaml', new Set())).toEqual({ submodules: ['[LOCAL PATH]'], model: 'ordinary' });
    expect(settingsModelValues('submodules: all\n', 'config.yaml', new Set())).toEqual({ submodules: 'all' });
  });
});
