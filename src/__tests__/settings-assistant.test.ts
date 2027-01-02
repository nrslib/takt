import { parse, parseDocument } from 'yaml';
import { describe, expect, it } from 'vitest';
import { limitSettingsChatText, listSettingsLocalPaths, type SettingsYamlFile } from '../core/models/settings-yaml.js';
import { savedSettingsContext } from '../features/web-ui/settings-chat-context.js';
import { containsSettingsCredential, containsSettingsYamlCredential, LegacySettingsMigrationError, protectSettingsYaml, ProtectedSettingsError, redactSettingsDiagnostic, restoreSettingsYaml, settingsCredentialValues,
  settingsModelValues as projectModelValues, UnmaskedSettingsDraftError } from '../features/web-ui/settings-privacy.js';
import { applySettingsYamlPatch, SettingsPatchError } from '../features/web-ui/settings-yaml-patch.js';
import { parseSettingsYaml, SettingsYamlInputError, SettingsYamlSyntaxError } from '../infra/config/settingsYaml.js';

function settingsModelValues(source: string, file: SettingsYamlFile, sharedPaths: ReadonlySet<string>): unknown {
  return projectModelValues(protectSettingsYaml(source, file).content, file, sharedPaths);
}

describe('Settings chat text limit', () => {
  it.each(['[REDACTED]', '[LOCAL PATH]', '😀'])('keeps %s intact at the limit', (suffix) => {
    const atLimit = 'a'.repeat(4000 - suffix.length) + suffix;
    expect(limitSettingsChatText(atLimit)).toBe(atLimit);
    expect(limitSettingsChatText(atLimit + '尾')).toBe(atLimit);
    const splitPrefix = 'a'.repeat(4001 - suffix.length);
    expect(limitSettingsChatText(splitPrefix + suffix)).toBe(splitPrefix);
  });
});

describe('saved settings consultation context', () => {
  it.each(['global', 'project'] as const)('keeps the other config values when the %s snapshot cannot be shared', (migrating) => {
    const snapshot = (content: string) => ({ content, revision: 'fixture' });
    const legacy = snapshot('openai_api_key: fixture-hidden-key\nbase_branch: hidden-branch\n'
      + 'model: "[REDACTED:copy:0123456789abcdef01234567]"\n');
    const normal = snapshot('concurrency: 4\n');
    const available = migrating === 'global' ? 'project' : 'global';
    const scope = {
      globalConfig: migrating === 'global' ? legacy : normal,
      projectConfig: migrating === 'project' ? legacy : normal,
      globalRuntime: snapshot('version: 1\n'),
      projectRuntime: snapshot('version: 1\n'),
      revisionFor: () => 'fixture-scope',
      revision: 'fixture-scope',
    };

    const { savedSettings } = savedSettingsContext('/fixture/global', {
      scope: 'project', file: 'runtime.yaml', directory: '/fixture/project',
    }, scope, new Set(), settingsCredentialValues([['config.yaml', legacy.content]]));
    const config = savedSettings['config.yaml'];
    expect(config).toMatchObject({ fields: { concurrency: { [available]: 4 } } });
    expect(config).not.toHaveProperty(['fields', 'concurrency', migrating]);
    expect(config).not.toHaveProperty(['fields', 'concurrency', 'effective']);
    expect(config).not.toHaveProperty(['fields', 'base_branch']);
    expect(JSON.stringify(config)).not.toMatch(/fixture-hidden-key|hidden-branch/u);
  });
});

describe('settings YAML operations', () => {
  it.each([
    { body: 'provider: mock # keep\n', path: ['base_branch'], op: 'add', value: 'on',
      expected: { provider: 'mock', base_branch: 'on' } },
    { body: 'mcp: { servers: { demo: { command: old } } } # keep\n', path: ['mcp', 'servers', 'demo', 'args'], op: 'add', value: ['yes'],
      expected: { mcp: { servers: { demo: { command: 'old', args: ['yes'] } } } } },
    { body: 'submodules:\n  - original # keep\n', path: ['submodules', 0], op: 'add', value: 'on',
      expected: { submodules: ['on', 'original'] } },
    { body: 'submodules: [original] # keep\n', path: ['submodules', 0], op: 'add', value: 'yes',
      expected: { submodules: ['yes', 'original'] } },
    { body: 'submodules: [original] # keep\n', path: ['submodules', 1], op: 'add', value: 'on',
      expected: { submodules: ['original', 'on'] } },
    { body: 'submodules: [original] # keep\n', path: ['submodules'], op: 'replace', value: ['original', 'yes'],
      expected: { submodules: ['original', 'yes'] } },
  ] as const)('keeps YAML 1.1 string types when applying $op to $path', ({ body, path, op, value, expected }) => {
    const patchValue = typeof value === 'string' ? value : [...value];
    const { content } = applySettingsYamlPatch('%YAML 1.1\n---\n' + body, { op, path, value: patchValue });
    expect(parse(content)).toEqual(expected);
    expect(content.match(/^%YAML 1\.1$/gmu)).toEqual(['%YAML 1.1']);
    expect(content).toContain('# keep');
  });

  it('keeps an embedded newline inside a replaced YAML scalar', () => {
    const source = '%YAML 1.1\n---\nmcp:\n  servers:\n    demo:\n      command: old # keep\n';
    const value = 'a command with long arguments and a line break\nits second line';
    const { content } = applySettingsYamlPatch(source, { op: 'replace', path: ['mcp', 'servers', 'demo', 'command'], value });
    expect(parse(content)).toEqual({ mcp: { servers: { demo: { command: value } } } });
    expect(content).toContain('# keep');
  });

  it.each([
    'mcp:\n  servers:\n    42: {command: old, args: [keep]}\n    other: {command: other} # keep\n',
    'mcp: { servers: { 42: {command: old, args: [keep]}, other: {command: other} } } # keep\n',
  ])('addresses a numeric map key by its projected string key in %j', (source) => {
    const path = ['mcp', 'servers', '42'];
    expect(() => applySettingsYamlPatch(source, { op: 'add', path, value: { command: 'new' } }))
      .toThrow(expect.objectContaining({ collision: true }));
    const replaced = applySettingsYamlPatch(source, { op: 'replace', path: [...path, 'command'], value: 'new' });
    expect(parse(replaced.content)).toEqual({ mcp: { servers: { '42': { command: 'new', args: ['keep'] }, other: { command: 'other' } } } });
    const removed = applySettingsYamlPatch(source, { op: 'remove', path });
    expect(parse(removed.content)).toEqual({ mcp: { servers: { other: { command: 'other' } } } });
    expect(removed.change).toEqual({ op: 'remove', path, before: { command: 'old', args: ['keep'] } });
    expect(replaced.content).toContain('# keep');
    expect(removed.content).toContain('# keep');
  });

  it('uses a scalar alias key without rewriting its anchor or its neighbors', () => {
    const source = 'provider:\n  profiles:\n    seed: {model: &server_name demo}\nmcp:\n  servers:\n'
      + '    *server_name : {command: old}\n    other: {command: other} # keep\n';
    const path = ['mcp', 'servers', 'demo'];
    const original = parse(source);
    expect(original.mcp.servers.demo).toEqual({ command: 'old' });
    expect(() => applySettingsYamlPatch(source, { op: 'add', path, value: { command: 'added' } }))
      .toThrow(expect.objectContaining({ collision: true }));
    const replaced = applySettingsYamlPatch(source, { op: 'replace', path: [...path, 'command'], value: 'new' });
    expect(replaced.content).toBe(source.replace('command: old', 'command: "new"'));
    expect(parse(replaced.content)).toEqual({
      provider: original.provider,
      mcp: { servers: { demo: { command: 'new' }, other: { command: 'other' } } },
    });
    const ambiguous = source.replace('    other:', '    demo:');
    expect(() => applySettingsYamlPatch(ambiguous, { op: 'remove', path }))
      .toThrow(expect.objectContaining({ collision: true }));
    expect(() => applySettingsYamlPatch(source, { op: 'replace', path: ['provider', 'profiles', 'seed', 'model'], value: 'changed' }))
      .toThrow(SettingsPatchError);
  });

  it('rejects a logical key collision before editing a direct or containing mapping', () => {
    const source = 'mcp: { servers: { 42: {command: first}, "42": {command: second} } } # keep\n';
    const path = ['mcp', 'servers', '42'];
    const edits = [
      { op: 'add', path, value: { command: 'added' } },
      { op: 'replace', path: [...path, 'command'], value: 'changed' },
      { op: 'remove', path },
      { op: 'replace', path: path.slice(0, -1), value: { 42: { command: 'second' } } },
    ] as const;
    for (const edit of edits) {
      expect(() => applySettingsYamlPatch(source, edit)).toThrow(expect.objectContaining({ collision: true }));
    }
  });

  it.each([
    {
      body: 'mcp: { servers: { !!bool "on": {command: one}, "off": {command: two} } } # keep\n',
      removed: '!!bool "on": {command: one}, ',
    },
    {
      body: 'mcp: { servers: { ? !!bool "on": {command: one}, ? !!str "off": {command: two} } } # keep\n',
      removed: '? !!bool "on": {command: one}, ',
    },
    {
      body: 'mcp:\n  servers:\n    ? !!bool "on"\n    : {command: one}\n    ? !!str "off"\n    : {command: two} # keep\n',
      removed: '    ? !!bool "on"\n    : {command: one}\n',
    },
  ])('removes a tagged mapping entry while preserving the next entry in $body', ({ body, removed }) => {
    const header = '%YAML 1.1\n---\n';
    const path = ['mcp', 'servers', 'true'];
    const result = applySettingsYamlPatch(header + body, { op: 'remove', path });
    expect(parse(result.content)).toEqual({ mcp: { servers: { off: { command: 'two' } } } });
    expect(result.content).toBe(header + body.replace(removed, ''));
    expect(result.change).toEqual({ op: 'remove', path, before: { command: 'one' } });
  });

  it('inserts a flow sequence item before both the tag and anchor of its neighbor', () => {
    const source = '%YAML 1.1\n---\nsubmodules: [!!str &entry "on", unchanged] # keep\nreference: *entry\n';
    const { content } = applySettingsYamlPatch(source, { op: 'add', path: ['submodules', 0], value: 'inserted' });
    expect(content).toBe(source.replace('[!!str', '[inserted, !!str'));
    expect(parse(content)).toEqual({ submodules: ['inserted', 'on', 'unchanged'], reference: 'on' });
  });

  it('adds and removes a flow entry while preserving its neighbors and comment', () => {
    const initial = 'version: 1\nloop_analysis: { output: file } # Keep\n';
    const added = applySettingsYamlPatch(initial, { op: 'add', path: ['loop_analysis', 'enabled'], value: true });
    expect(added.content).toBe('version: 1\nloop_analysis: { enabled: true, output: file } # Keep\n');
    const removed = applySettingsYamlPatch(added.content, { op: 'remove', path: ['loop_analysis', 'output'] });
    expect(parse(removed.content)).toEqual({ version: 1, loop_analysis: { enabled: true } });
    expect(removed.content).toContain('# Keep');
    expect(removed.change).toEqual({ op: 'remove', path: ['loop_analysis', 'output'], before: 'file' });
  });

  it.each([
    {
      name: 'last mapping entry after a comma in the preceding comment',
      source: 'mcp:\n  servers: { other: {command: other} # keep, comment\n    , 42: {command: old} }\n',
      fragments: [', 42: {command: old}'],
      path: ['mcp', 'servers', '42'], parsed: { mcp: { servers: { other: { command: 'other' } } } },
    },
    {
      name: 'last mapping entry after a comment following the separator',
      source: 'mcp: { servers: { other: {command: other}, # keep next to other\n    42: {command: old} } }\n',
      fragments: [',', '42: {command: old}'],
      path: ['mcp', 'servers', '42'], parsed: { mcp: { servers: { other: { command: 'other' } } } },
    },
    {
      name: 'first mapping entry before a comment',
      source: 'mcp: { servers: { 42: old, # keep next to other\n    other: keep } }\n',
      fragments: ['42: old,'],
      path: ['mcp', 'servers', '42'], parsed: { mcp: { servers: { other: 'keep' } } },
    },
    {
      name: 'middle sequence entry between two comments',
      source: 'submodules: [before, # keep before\n    old, # keep after\n    after]\n',
      fragments: ['old,'],
      path: ['submodules', 1], parsed: { submodules: ['before', 'after'] },
    },
    {
      name: 'last sequence entry with a trailing comma and a tagged item',
      source: 'submodules: [before, # keep before\n    &item !!str "old", # keep trailing\n  ]\n',
      fragments: [',', '&item !!str "old"'],
      path: ['submodules', 1], parsed: { submodules: ['before'] },
    },
    {
      name: 'only sequence entry with a trailing comma',
      source: 'submodules: [old, # keep trailing\n  ]\n',
      fragments: ['old,'],
      path: ['submodules', 0], parsed: { submodules: [] },
    },
    {
      name: 'last mapping entry when both values are omitted',
      source: 'mcp: { servers: { other, 42, } }\n',
      fragments: [', 42'],
      path: ['mcp', 'servers', '42'], parsed: { mcp: { servers: { other: null } } },
    },
  ] as const)('removes the $name without altering adjacent comments or line breaks', ({ source, fragments, path, parsed }) => {
    const { content } = applySettingsYamlPatch(source, { op: 'remove', path });
    expect(parse(content)).toEqual(parsed);
    expect(content).toBe(fragments.reduce((text, fragment) => text.replace(fragment, ''), source as string));
  });

  it.each([
    ['options', { reasoning_effort: 'medium', network_access: false, base_url: `https://provider.invalid/${'endpoint-'.repeat(12)}` }],
    ['model', 'fixture model label '.repeat(7).trimEnd()],
  ] as const)('adds long %s to a nested flow mapping without wrapping the source', (key, value) => {
    const source = 'provider:\n  profiles:\n    fast: { provider: codex } # keep the profile\n    slow: { provider: mock }\n';
    const { content } = applySettingsYamlPatch(source, { op: 'add', path: ['provider', 'profiles', 'fast', key], value });
    expect(parse(content)).toEqual({ provider: { profiles: { fast: { provider: 'codex', [key]: value }, slow: { provider: 'mock' } } } });
    expect(content.split('\n')).toHaveLength(source.split('\n').length);
    expect(content).toContain('provider: codex } # keep the profile\n    slow: { provider: mock }\n');
  });

  it.each(['', '  '])('keeps a block sequence replacement indented when the original indent is %j', (indent) => {
    const source = `submodules: # keep\r\n${indent}- vendor/a\r\n${indent}- vendor/b\r\nconcurrency: 2\r\n`;
    const value = ['vendor/a', 'vendor/b', 'vendor/c'];
    const { content } = applySettingsYamlPatch(source, { op: 'replace', path: ['submodules'], value });
    expect(content).toBe('submodules: # keep\r\n  [ vendor/a, vendor/b, vendor/c ]\r\nconcurrency: 2\r\n');
    expect(parse(content)).toEqual({ submodules: value, concurrency: 2 });
  });

  it('preserves the owning comment when clearing an indentless nested sequence', () => {
    const source = 'assistant:\n  init_files: # keep\n  - intro.md\n  formal_spec: false\nconcurrency: 2\n';
    const { content } = applySettingsYamlPatch(source, { op: 'remove', path: ['assistant', 'init_files', 0] });
    expect(content).toBe('assistant:\n  init_files: # keep\n    []\n  formal_spec: false\nconcurrency: 2\n');
    expect(parse(content)).toEqual({ assistant: { init_files: [], formal_spec: false }, concurrency: 2 });
  });

  it.each([
    { source: 'language: # keep\nconcurrency: 2\n', path: ['language'], value: 'en', line: 'language: "en" # keep',
      parsed: { language: 'en', concurrency: 2 } },
    { source: 'notification_sound: # keep\nconcurrency: 2\n', path: ['notification_sound'], value: true, line: 'notification_sound: true # keep',
      parsed: { notification_sound: true, concurrency: 2 } },
    { source: 'submodules:\n  - # keep\n  - vendor/b\n', path: ['submodules', 0], value: 'vendor/a', line: '  - "vendor/a" # keep',
      parsed: { submodules: ['vendor/a', 'vendor/b'] } },
  ])('separates the replacement of an implicit null from its comment ($line)', ({ source, path, value, line, parsed }) => {
    const { content } = applySettingsYamlPatch(source, { op: 'replace', path, value });
    expect(content).toBe(source.replace(/^.*# keep$/mu, line));
    expect(parse(content)).toEqual(parsed);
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
      '      git: fixture-git-token', '      providers:', '        openai: fixture-openai-token',
      'concurrency: 2', '',
    ].join('\n');
    const safe = protectSettingsYaml(source, 'config.yaml').content;
    expect(safe).not.toContain('fixture-git-token');
    expect(safe).not.toContain('fixture-openai-token');
    expect(restoreSettingsYaml(source, safe.replace('concurrency: 2', 'concurrency: 3'), 'config.yaml'))
      .toBe(source.replace('concurrency: 2', 'concurrency: 3'));
  });

  it('protects copied values from an MCP header passed in arguments', () => {
    const cookie = [
      'Cookie: sid=fixture-cookie-value', 'access="fixture-cookie-access"', "refresh='fixture-cookie-refresh'",
      String.raw`ticket=\"fixture-cookie-ticket\"`, 'blank="  "', 'empty=""',
    ].join('; ');
    const source = [
      'version: 1', 'loop_analysis: {enabled: true}', 'mcp:', '  servers:', '    demo:', '      command: demo',
      `      args: [-H, ${JSON.stringify(cookie)},`,
      '             "--header=Authorization: Bearer fixture-authorization-value",',
      '             -H, "Authorization: Bearer ${FIXTURE_TOKEN}", -H, "Accept: application/json", --mode, standard]',
      'provider:', '  profiles:', '    cookie: {provider: mock, model: prefix-fixture-cookie-value}',
      '    access: {provider: mock, model: prefix-fixture-cookie-access}',
      '    refresh: {provider: mock, model: prefix-fixture-cookie-refresh}',
      '    ticket: {provider: mock, model: prefix-fixture-cookie-ticket}',
      '    ordinary: {provider: mock, model: unrelated-value}',
      '    authorization: {provider: mock, model: prefix-fixture-authorization-value}', '',
    ].join('\n');
    const { content } = protectSettingsYaml(source, 'runtime.yaml');
    expect(content).not.toMatch(/fixture-(?:cookie|authorization)-/u);
    const { literals } = settingsCredentialValues([['runtime.yaml', source]]);
    for (const value of ['"fixture-cookie-access"', "'fixture-cookie-refresh'", String.raw`\"fixture-cookie-ticket\"`]) {
      expect(literals.has(value)).toBe(true);
    }
    expect(literals.has('')).toBe(false);
    expect(literals.has('  ')).toBe(false);
    expect(settingsModelValues(source, 'runtime.yaml', new Set())).toMatchObject({
      mcp: { servers: { demo: { args: [
        '-H', '[REDACTED]', '[REDACTED]', '-H', 'Authorization: Bearer ${FIXTURE_TOKEN}',
        '-H', 'Accept: application/json', '--mode', 'standard',
      ] } } },
      provider: { profiles: { ordinary: { model: 'unrelated-value' } } },
      loop_analysis: { enabled: true },
    });
    expect(restoreSettingsYaml(source, content.replace('enabled: true', 'enabled: false'), 'runtime.yaml'))
      .toBe(source.replace('enabled: true', 'enabled: false'));
  });

  it('protects copied Cookie values and passwords from non-header MCP arguments', () => {
    const args = [
      '--cookie', 'sid=fixture-cookie-split', '--cookie=other="fixture-cookie-inline"',
      '--user', 'fixture-account:fixture-password-account', '--proxy-user=proxy:fixture-password-proxy',
      '-u', 'short:fixture-password-short', '-Ucompact:fixture-password-compact',
      '--token=opaque:ordinary-token-tail', '--mode', 'plain:ordinary-mode-tail',
    ];
    const source = [
      'version: 1', 'mcp:', '  servers:', '    demo:', '      command: demo', `      args: ${JSON.stringify(args)}`,
      'provider:', '  profiles:',
      ...['cookie-split', 'cookie-inline', 'password-account', 'password-proxy', 'password-short', 'password-compact']
        .map((suffix) => `    ${suffix}: {provider: mock, model: prefix-fixture-${suffix}}`),
      '    ordinary: {provider: mock, model: ordinary-token-tail}', '',
    ].join('\n');
    const { content } = protectSettingsYaml(source, 'runtime.yaml');
    expect(content).not.toMatch(/fixture-(?:cookie|password)-/u);
    expect(settingsModelValues(source, 'runtime.yaml', new Set())).toMatchObject({
      mcp: { servers: { demo: { args: [
        '--cookie', '[REDACTED]', '[REDACTED]', '--user', '[REDACTED]', '[REDACTED]',
        '-u', '[REDACTED]', '[REDACTED]', '[REDACTED]', '--mode', 'plain:ordinary-mode-tail',
      ] } } },
      provider: { profiles: { ordinary: { model: 'ordinary-token-tail' } } },
    });
    expect(restoreSettingsYaml(source, content + '# unrelated edit\n', 'runtime.yaml')).toBe(source + '# unrelated edit\n');
  });

  it('preserves remote worker credential references when editing a comment', () => {
    const source = '# worker\ndaemon: {remote_worker: {credentials: {git: "${FIXTURE_GIT_TOKEN}"}}}\n';
    const edited = source.replace('# worker', '# remote worker');
    expect(protectSettingsYaml(source, 'config.yaml').content).toBe(source);
    expect(restoreSettingsYaml(source, edited, 'config.yaml')).toBe(edited);
  });

  it.each([
    { style: 'quoted', model: 'model: "demo # old note"' },
    { style: 'literal block', model: 'model: |-\n  # old note' },
  ])('preserves a $style scalar containing comment text while editing a separate comment', ({ model }) => {
    const source = `# old note\n# [REDACTED] [REDACTED] # retained note\n${model}\n`;
    const { content } = protectSettingsYaml(source, 'config.yaml');
    expect(content).toBe(source);
    const edited = content.replace(/^# old note\n/u, '# updated note\n');
    const restored = restoreSettingsYaml(source, edited, 'config.yaml');
    expect(restored).toBe(edited);
    expect(parse(restored)).toEqual(parse(source));
  });

  it.each([
    '# fixture-note\nopenai_api_key: fixture-note\n',
    'openai_api_key: |- # fixture-note\n  fixture-note\n',
    'openai_api_key: fixture-note # fixture-note\n',
    'openai_api_key: fixture-note\n... # fixture-note\n',
  ])('hides a credential copied into a comment and restores it once (%#)', (source) => {
    const { content } = protectSettingsYaml(source, 'config.yaml');
    expect(parse(content)).toEqual({ openai_api_key: '[REDACTED]' });
    expect(content).not.toContain('fixture-note');
    expect(restoreSettingsYaml(source, content, 'config.yaml')).toBe(source);
  });

  it('rejects an ambiguous inline comment on a masked block scalar', () => {
    const source = 'openai_api_key: |-\n  fixture-block-value\nconcurrency: 2\n';
    const { content } = protectSettingsYaml(source, 'config.yaml');
    expect(() => restoreSettingsYaml(source, content.replace('"[REDACTED]"', '"[REDACTED]" # note'), 'config.yaml'))
      .toThrow(ProtectedSettingsError);
  });

  it.each([
    ['provider_routing', 'personas', 'coding'],
    ['provider_routing', 'tags', 'coding'],
    ['provider_routing', 'steps', 'build'],
    ['persona_providers', 'coding'],
    ['takt_providers', 'selector'],
    ['auto_routing', 'candidates', 0],
  ])('protects DeepSeek plugin settings at %j', (...prefix) => {
    const secret = 'fixture-plugin-private';
    const path = [...prefix, 'provider_options', 'deepseek_harness', 'plugins', 0, 'config'];
    const doc = parseDocument('plugins: [{config: {label: ordinary-setting}}]\nconcurrency: 2\n');
    doc.setIn(path, { label: secret });
    const source = doc.toString();
    const { content } = protectSettingsYaml(source, 'config.yaml');
    const projected = parseDocument(content);
    expect(projected.getIn(path)).toBe('[REDACTED]');
    expect(projected.getIn(['plugins', 0, 'config', 'label'])).toBe('ordinary-setting');
    expect(content).not.toContain(secret);
    expect(redactSettingsDiagnostic(`Unexpected value ${secret}`, [['config.yaml', source]])).not.toContain(secret);
    const edited = content.replace('concurrency: 2', 'concurrency: 3');
    expect(restoreSettingsYaml(source, edited, 'config.yaml')).toBe(source.replace('concurrency: 2', 'concurrency: 3'));
  });

  it.each([
    { name: 'boolean', before: 'minimal_output: false', after: 'minimal_output: true', config: '{enabled: true}' },
    { name: 'number', before: 'concurrency: 3', after: 'concurrency: 2', config: '{retries: 2}' },
    { name: 'setting name', before: 'language: ja', after: 'language: en', config: '{field: language}' },
  ])('preserves ordinary settings matching opaque plugin config ($name)', ({ before, after, config }) => {
    const plugin = `provider_options: {deepseek_harness: {plugins: [{source: "npm:@sample/demo", config: ${config}}]}}\n`;
    const source = `${before}\n${plugin}`;
    const draft = protectSettingsYaml(source, 'config.yaml').content;
    expect(draft).toContain('config: "[REDACTED]"');
    const edited = draft.replace(before, after);
    const restored = restoreSettingsYaml(source, edited, 'config.yaml');
    expect(restored).toBe(`${after}\n${plugin}`);
    expect(protectSettingsYaml(restored, 'config.yaml').content).toContain(after);
  });

  it('protects scalar copies of opaque plugin keys and values across settings files', () => {
    const external = 'provider_options: {deepseek_harness: {plugins: [{source: "npm:@sample/demo", config: {model: language, aliases: {fixture-key-copy: fixture-value-copy}}}]}}\n';
    const source = 'base_branch: fixture-key-copy\nmodel: prefix-fixture-value-copy\nworktree_dir: prefix-fixture-key-copy\n';
    const credentials = settingsCredentialValues([['config.yaml', external]]);
    const protectedYaml = protectSettingsYaml(source, 'config.yaml', credentials).content;
    const values = projectModelValues(protectedYaml, 'config.yaml', new Set());
    expect(values).toMatchObject({ base_branch: expect.stringMatching(/^\[REDACTED:copy:/u), model: expect.stringMatching(/^\[REDACTED:copy:/u) });
    expect(protectedYaml).toContain('worktree_dir: prefix-fixture-key-copy');
    expect(restoreSettingsYaml(source, protectedYaml, 'config.yaml', credentials)).toBe(source);
    expect(containsSettingsYamlCredential(`${protectedYaml}# fixture-value-copy\n`, 'config.yaml', credentials)).toBe(true);
    expect(containsSettingsYamlCredential(`${protectedYaml}# [REDACTED]\n`, 'config.yaml', credentials)).toBe(false);
  });

  it('protects arbitrary names copied from opaque plugin config while allowing fixed schema keys', () => {
    const plugin = 'provider_options: {deepseek_harness: {plugins: [{source: "npm:@sample/demo", config: {label: draft-label, field: model}}]}}\n';
    const credentials = settingsCredentialValues([['config.yaml', plugin]]);
    const runtime = (profile: string) => `version: 1\nprovider: {profiles: {${profile}: {provider: mock, model: sample}}}\n`;
    const hiddenRuntime = runtime('prefix-draft-label');
    expect(() => protectSettingsYaml(hiddenRuntime, 'runtime.yaml', credentials)).toThrow(LegacySettingsMigrationError);
    expect(() => protectSettingsYaml(runtime('model'), 'runtime.yaml', credentials)).toThrow(LegacySettingsMigrationError);
    expect(protectSettingsYaml(runtime('other-profile'), 'runtime.yaml', credentials).content).toBe(runtime('other-profile'));

    const config = 'persona_providers: {draft-label: {provider: mock}}\n';
    expect(() => protectSettingsYaml(config, 'config.yaml', credentials)).toThrow(LegacySettingsMigrationError);

    const { savedSettings } = savedSettingsContext('/fixture/global', {
      scope: 'global', file: 'config.yaml', directory: '/fixture/global',
    }, {
      globalConfig: { content: plugin, revision: 'fixture' },
      globalRuntime: { content: hiddenRuntime, revision: 'fixture' },
      projectConfig: undefined,
      projectRuntime: undefined,
    }, new Set(), credentials);
    expect(savedSettings['runtime.yaml']).toEqual({ status: 'unavailable', fields: {} });
    expect(JSON.stringify(savedSettings)).not.toContain('draft-label');
  });

  it('requires reloading when the draft includes an unmasked value at a saved credential position', () => {
    const secret = 'fixture-credential-value';
    const source = `openai_api_key: ${secret}\nconcurrency: 2\n`;
    const edited = source.replace('concurrency: 2', 'concurrency: 3');
    for (const candidate of [edited, edited.replace(secret, 'fixture-replacement-value')]) {
      expect(() => restoreSettingsYaml(source, candidate, 'config.yaml')).toThrow(UnmaskedSettingsDraftError);
    }
  });

  it('protects literal MCP URL credentials and keeps unresolved references editable', () => {
    const source = 'version: 1\nmcp: {servers: {42: {type: http, url: "https://example.invalid/mcp?token=fixture-url-token"}}}\n';
    const { content } = protectSettingsYaml(source, 'runtime.yaml');
    expect(parse(content).mcp.servers['42'].url).toBe('[REDACTED]');
    expect(restoreSettingsYaml(source, content, 'runtime.yaml')).toBe(source);

    const references = source.replace('fixture-url-token', '${DEMO_TOKEN}') + '# operator note\n';
    expect(protectSettingsYaml(references, 'runtime.yaml').content).toBe(references);
    expect(() => restoreSettingsYaml(references, source, 'runtime.yaml')).toThrow(ProtectedSettingsError);
  });

  it.each([
    {
      file: 'runtime.yaml', server: ['mcp', 'servers', 'demo'], enabled: ['loop_analysis', 'enabled'],
      original: 'version: 1\nloop_analysis: {enabled: true}\n', copyPath: ['provider', 'profiles', 'demo', 'model'],
    },
    {
      file: 'config.yaml', server: ['mcp_servers', 'demo'], enabled: ['loop_analysis', 'enabled'],
      original: 'loop_analysis: {enabled: true}\n', copyPath: ['model'],
    },
  ] as const)('protects and restores MCP connection URLs in arguments and environment in $file', ({ file, server, enabled, original, copyPath }) => {
    const publicUrl = 'https://mcp.invalid/public?view=compact';
    const reference = 'https://mcp.invalid/mcp?token=${FIXTURE_TOKEN}';
    const urlLikeNote = 'note: ?token=ordinary-fixture';
    const assignmentNote = '--label=MESSAGE=see https://mcp.invalid/mcp?password=ordinary-fixture';
    const assignmentReference = '--env=DATABASE_URL=postgresql:///db?password=${FIXTURE_TOKEN}';
    const copies = ['fixture-arg+part', 'fixture-inline-fragment', 'fixture-env+part', 'fixture-overlap', 'fixture-env-overlap',
      'fixture-socket-arg+part', 'fixture-socket-env+part', 'fixture-assignment+part', 'fixture-option-assignment',
      'fixture-quoted-assignment', 'fixture-quoted-option'];
    const document = parseDocument(original);
    document.setIn(server, {
      command: 'demo',
      args: [
        'package-fixture', 'postgresql://app:fixture-arg%2Bpart@mcp.invalid/db',
        '--url=https://mcp.invalid/mcp#api_key=fixture-inline-fragment',
        '--token=https://mcp.invalid/mcp?token=fixture-overlap',
        '--mode', publicUrl, reference, urlLikeNote, '[REDACTED]',
        'postgresql:///db?password=fixture-socket-arg%2Bpart',
        'DATABASE_URL=postgresql://app:fixture-assignment%2Bpart@mcp.invalid/db',
        '--env=DATABASE_URL=postgresql:///db?password=fixture-option-assignment',
        '--env', 'DATABASE_URL="postgresql:///db?password=fixture-quoted-assignment"',
        '--setting="ENDPOINT=https://mcp.invalid/mcp?token=fixture-quoted-option"',
        assignmentNote, assignmentReference,
      ],
      env: {
        ENDPOINT: 'postgresql://app:fixture-env%2bpart@mcp.invalid/db',
        SOCKET_ENDPOINT: 'postgresql:///db?password=fixture-socket-env%2bpart',
        SERVICE_TOKEN: 'https://mcp.invalid/mcp#auth=fixture-env-overlap',
        PUBLIC_URL: publicUrl,
        REFERENCE_URL: reference,
        LITERAL: '[REDACTED]',
        INLINE_COPY: 'prefix-fixture-inline-fragment',
        ENV_COPY: 'prefix-fixture-env+part',
      },
    });
    document.setIn(copyPath, 'prefix-fixture-arg+part');
    const source = document.toString();
    const { content } = protectSettingsYaml(source, file);
    const protectedDraft = parseDocument(content);
    const parsed = parse(content);
    const protectedServer = file === 'runtime.yaml' ? parsed.mcp.servers.demo : parsed.mcp_servers.demo;
    expect.soft(protectedServer.args).toEqual([
      'package-fixture', '[REDACTED]', '[REDACTED]', '[REDACTED]', '--mode', publicUrl, reference, urlLikeNote, '[REDACTED]',
      '[REDACTED]', '[REDACTED]', '[REDACTED]', '--env', '[REDACTED]', '[REDACTED]', assignmentNote, assignmentReference,
    ]);
    expect.soft(protectedServer.env).toEqual({
      ENDPOINT: '[REDACTED]', SOCKET_ENDPOINT: '[REDACTED]', SERVICE_TOKEN: '[REDACTED]',
      PUBLIC_URL: publicUrl, REFERENCE_URL: reference, LITERAL: '[REDACTED]',
      INLINE_COPY: expect.stringMatching(/^\[REDACTED:copy:/u),
      ENV_COPY: expect.stringMatching(/^\[REDACTED:copy:/u),
    });
    expect(protectedDraft.getIn(copyPath)).toMatch(/^\[REDACTED:copy:/u);
    const sentinels = /fixture-(?:arg|inline|env|overlap|socket|assignment|option|quoted)/u;
    expect(JSON.stringify(projectModelValues(content, file, new Set()))).not.toMatch(sentinels);

    const credentials = settingsCredentialValues([[file, source]]);
    for (const copy of copies) {
      const related = protectSettingsYaml(`model: prefix-${copy}\n`, 'config.yaml', credentials).content;
      expect(parse(related).model).toMatch(/^\[REDACTED:copy:/u);
    }
    const directory = '/fixture/global';
    const targetFile = file === 'runtime.yaml' ? 'config.yaml' : 'runtime.yaml';
    const { savedSettings } = savedSettingsContext(directory, { scope: 'global', directory, file: targetFile }, {
      globalConfig: { content: file === 'config.yaml' ? source : '', revision: 'fixture' },
      globalRuntime: { content: file === 'runtime.yaml' ? source : 'version: 1\n', revision: 'fixture' },
      projectConfig: undefined,
      projectRuntime: undefined,
    }, new Set(), credentials);
    const mcpKey = file === 'runtime.yaml' ? 'mcp' : 'mcp_servers';
    expect(savedSettings[file].fields[mcpKey]).toMatchObject({ global: parsed[mcpKey] });
    expect(JSON.stringify(savedSettings)).not.toMatch(sentinels);
    const proposal = applySettingsYamlPatch(content, { op: 'replace', path: enabled, value: false }, file);
    expect(restoreSettingsYaml(source, proposal.content, file)).toBe(source.replace('enabled: true', 'enabled: false'));
    const relocated = parseDocument(content);
    relocated.setIn([...server, 'args', 1], publicUrl);
    relocated.setIn([...server, 'args', 5], '[REDACTED]');
    expect(() => restoreSettingsYaml(source, relocated.toString(), file)).toThrow(ProtectedSettingsError);
    protectedDraft.setIn([...server, 'env', 'ENDPOINT'], publicUrl);
    expect(() => restoreSettingsYaml(source, protectedDraft.toString(), file)).toThrow(ProtectedSettingsError);
  });

  it.each([
    {
      name: 'legacy userinfo', file: 'config.yaml', path: ['provider_options', 'codex', 'base_url'],
      copyPath: ['model'], url: 'https://fixture-user:fixture-pass%2Bpart@provider.invalid/v1', copy: 'fixture-pass+part',
    },
    {
      name: 'legacy routing query', file: 'config.yaml', path: ['provider_routing', 'tags', 'sample', 'provider_options', 'claude', 'base_url'],
      copyPath: ['model'], url: 'https://provider.invalid/v1?api_key=fixture-route-part', copy: 'fixture-route-part',
    },
    {
      name: 'runtime query', file: 'runtime.yaml', path: ['provider', 'profiles', 'sample', 'options', 'base_url'],
      copyPath: ['provider', 'profiles', 'sample', 'model'], url: 'https://provider.invalid/v1?token=fixture-query%2Bpart', copy: 'fixture-query+part',
    },
  ] as const)('protects credentials in provider base_url ($name)', ({ file, path, copyPath, url, copy }) => {
    const document = parseDocument(file === 'runtime.yaml' ? 'version: 1\n' : 'concurrency: 2\n');
    if (file === 'runtime.yaml') document.setIn(['provider', 'profiles', 'sample', 'provider'], 'codex');
    document.setIn(path, 'https://provider.invalid/v1?view=compact');
    expect(protectSettingsYaml(document.toString(), file).content).toBe(document.toString());

    document.setIn(path, url);
    document.setIn(copyPath, `prefix-${copy}`);
    const source = document.toString();
    const draft = protectSettingsYaml(source, file).content;
    expect(parseDocument(draft).getIn(path)).toBe('[REDACTED]');
    expect(parseDocument(draft).getIn(copyPath)).toMatch(/^\[REDACTED:copy:/u);
    const modelValues = JSON.stringify(projectModelValues(draft, file, new Set()));
    expect(modelValues).not.toContain(url);
    expect(modelValues).not.toContain(copy);

    const edited = draft + '# Keep the existing endpoint\n';
    expect(restoreSettingsYaml(source, edited, file)).toBe(source + '# Keep the existing endpoint\n');
  });

  it('protects copied URL credentials with mixed percent-escape case', () => {
    const copy = 'Fixture%2b%2F-part';
    const source = 'openai_api_key: ordinary%2f-key\nbase_branch: ordinary%2F-key\nconcurrency: 2\n'
      + 'provider_options: {codex: {base_url: "https://fixture:Fixture%2B%2f-part@provider.invalid/v1"}}\n'
      + `model: prefix-${copy}\nworktree_dir: fixture%2b%2F-part\n# Example ${copy}\n`;
    const { content } = protectSettingsYaml(source, 'config.yaml');
    expect(parse(content)).toMatchObject({
      provider_options: { codex: { base_url: '[REDACTED]' } },
      model: expect.stringMatching(/^\[REDACTED:copy:/u),
      worktree_dir: 'fixture%2b%2F-part',
      base_branch: 'ordinary%2F-key',
    });
    expect(content).not.toContain(copy);
    expect(content).toContain('# [REDACTED]');
    const edit = (yaml: string) => yaml.replace('concurrency: 2', 'concurrency: 3');
    expect(restoreSettingsYaml(source, edit(content), 'config.yaml')).toBe(edit(source));
  });

  it.each(['URL', 'MCP header'] as const)('protects both credential copies when the %s defines a shared anchor', (first) => {
    const endpoint = 'https://fixture:anchor%2Bpass@provider.invalid/v1?view=compact;mode=fixture-cookie-part';
    const anchor = `&shared "${endpoint}"`;
    const provider = `provider:
  profiles:
    endpoint:
      provider: codex
      model: prefix-anchor%2bpass
      options: {base_url: ${first === 'URL' ? anchor : '*shared'}}
    ordinary:
      provider: mock
      model: prefix-fixture-cookie-part
`;
    const mcp = `mcp:
  servers:
    sample:
      type: http
      url: https://mcp.invalid/mcp
      headers: {Cookie: ${first === 'MCP header' ? anchor : '*shared'}}
`;
    const source = 'version: 1\n' + (first === 'URL' ? provider + mcp : mcp + provider);
    const { content } = protectSettingsYaml(source, 'runtime.yaml');
    expect(parse(content)).toMatchObject({
      provider: { profiles: {
        endpoint: { model: expect.stringMatching(/^\[REDACTED:copy:/u), options: { base_url: '[REDACTED]' } },
        ordinary: { model: expect.stringMatching(/^\[REDACTED:copy:/u) },
      } },
      mcp: { servers: { sample: { headers: { Cookie: '[REDACTED]' } } } },
    });
    const model = JSON.stringify(projectModelValues(content, 'runtime.yaml', new Set()));
    expect(model).not.toContain('anchor%2bpass');
    expect(model).not.toContain('fixture-cookie-part');
    expect(restoreSettingsYaml(source, content + '# Unrelated change\n', 'runtime.yaml')).toBe(source + '# Unrelated change\n');
  });

  it('keeps ordinary values and map keys independent of credential names and patterns', () => {
    const source = 'model: openai_api_key\nopenai_api_key: fixture-private\nother: {token: ordinary}\n';
    expect(settingsModelValues(source, 'config.yaml', new Set())).toEqual({
      model: 'openai_api_key', openai_api_key: '[REDACTED]', other: { token: 'ordinary' },
    });
    const empty = '# use the credential file\nopenai_api_key:\n';
    expect(protectSettingsYaml(empty, 'config.yaml').content).toBe(empty);
  });

  it('protects a flow mapping value copied from a credential and restores it on save', () => {
    const secret = 'fixture-copy-private';
    const source = `{openai_api_key: ${secret}, model: "${secret}", concurrency: 2}\n`;
    const { content } = protectSettingsYaml(source, 'config.yaml');
    const projected = parse(content);
    expect(projected.openai_api_key).not.toContain(secret);
    expect(projected.model).not.toContain(secret);
    expect(projected.concurrency).toBe(2);

    const edited = content.replace('concurrency: 2', 'concurrency: 3');
    expect(parse(restoreSettingsYaml(source, edited, 'config.yaml'))).toEqual({
      openai_api_key: secret, model: secret, concurrency: 3,
    });
    const renamed = parseDocument(edited);
    renamed.set('model', 'public-model');
    expect(parse(restoreSettingsYaml(source, renamed.toString(), 'config.yaml')).model).toBe('public-model');
  });

  it('restores a shifted copy to its own value and rejects ambiguous placement', () => {
    const secret = 'fixture-sequence-private';
    const source = `openai_api_key: ${secret}\nmodels: [first-${secret}, second-${secret}]\n`;
    const draft = parseDocument(protectSettingsYaml(source, 'config.yaml').content);
    draft.deleteIn(['models', 0]);
    expect(parse(restoreSettingsYaml(source, draft.toString(), 'config.yaml')).models).toEqual([`second-${secret}`]);
    const marker = draft.getIn(['models', 0]);
    draft.setIn(['another', 0], marker);
    expect(() => restoreSettingsYaml(source, draft.toString(), 'config.yaml')).toThrow(ProtectedSettingsError);
  });

  it('restores protected block scalar headers and distinguishes comments from scalar text', () => {
    const secret = 'fixture-block-private';
    const credentials = settingsCredentialValues([['config.yaml', `openai_api_key: ${secret}`]]);
    const header = `model: |- # ${secret}\n  ${secret}\nconcurrency: 2\n`;
    const body = `model: |-\n  # ${secret}\nconcurrency: 2\n`;
    for (const source of [header, body]) {
      const { content } = protectSettingsYaml(source, 'config.yaml', credentials);
      expect(content).not.toContain(secret);
      const candidate = content.replace('concurrency: 2', 'concurrency: 3');
      expect(restoreSettingsYaml(source, candidate, 'config.yaml', credentials)).toBe(source.replace('concurrency: 2', 'concurrency: 3'));
    }
  });

  it('classifies settings documents while collecting credentials independently of editable positions', () => {
    const source = 'openai_api_key: synthetic-first\nopenai_api_key: synthetic-second\n';
    const stream = 'concurrency: 2\n---\nopenai_api_key: synthetic-next\n';
    expect(() => parseSettingsYaml(source)).toThrow(SettingsYamlSyntaxError);
    expect(() => parseSettingsYaml(stream)).toThrow(SettingsYamlSyntaxError);
    expect(settingsCredentialValues([['config.yaml', source], ['config.yaml', stream]]).literals).toEqual(
      new Set(['synthetic-first', 'synthetic-second', 'synthetic-next']),
    );
    expect(parseSettingsYaml('worktree_dir: "---"\n').get('worktree_dir')).toBe('---');
    expect(parseSettingsYaml('').contents).toBeNull();
  });

  it('uses an explicit null runtime as empty settings during consultation', () => {
    const runtime = 'null # defaults\n';
    expect(settingsCredentialValues([
      ['config.yaml', 'openai_api_key: synthetic-keep\n'], ['runtime.yaml', runtime],
    ]).literals).toEqual(new Set(['synthetic-keep']));
    expect(settingsModelValues(runtime, 'runtime.yaml', new Set())).toBeNull();
    const proposal = applySettingsYamlPatch(runtime, { op: 'add', path: ['companion', 'enabled'], value: false }, 'runtime.yaml');
    expect(restoreSettingsYaml(runtime, proposal.content, 'runtime.yaml')).toBe(proposal.content);
    expect(parse(proposal.content)).toEqual({ companion: { enabled: false } });
    expect(proposal.content).toContain('# defaults');
  });

  it.each([false, true])('bounds repeated harmless YAML references during credential collection (partial: %s)', (partial) => {
    const source = (repeats: number) => [
      'labels: &labels [plain, sample]', 'samples:', ...Array.from({ length: repeats }, () => '  - *labels'),
      ...(partial ? ['unrelated: [open'] : []),
    ].join('\n');
    expect(settingsCredentialValues([['config.yaml', source(2)]]).literals).toEqual(new Set());
    expect(() => settingsCredentialValues([['config.yaml', source(101)]])).toThrow();
  });

  it('masks copies of an unshared local path in values and keys', () => {
    const path = '/fixture/working-tree';
    const source = `worktree_dir: ${path}\nmodel: ${path}\ncopies: { "prefix:${path}": "suffix ${path}" }\n`;
    expect(settingsModelValues(source, 'config.yaml', new Set())).toEqual({
      worktree_dir: '[LOCAL PATH]', model: '[LOCAL PATH]', copies: { 'prefix:[LOCAL PATH]': 'suffix [LOCAL PATH]' },
    });
    expect(settingsModelValues(source, 'config.yaml', new Set([path]))).toEqual(parse(source));
  });

  it('protects Pi extensions and Claude deny paths in legacy provider routing options', () => {
    const path = '/fixture/local-extension.ts';
    const deny = '/fixture/deny-source.ts';
    const source = `provider_routing:
  tags:
    code: { provider: pi, provider_options: { pi: { extensions: ["${path}", "npm:fixture"] } } }
  personas:
    review: { provider: claude, provider_options: { claude: { permissions: { deny: ["Read(${deny})"] } } } }
`;
    expect(listSettingsLocalPaths(parse(source), 'config.yaml')).toEqual([path, deny]);
    expect(settingsModelValues(source, 'config.yaml', new Set())).toEqual(
      parse(source.replace(path, '[LOCAL PATH]').replace(deny, '[LOCAL PATH]')),
    );
    expect(settingsModelValues(source, 'config.yaml', new Set([path, deny]))).toEqual(parse(source));
  });

  it('keeps copies of a credential from a malformed sibling out of YAML and restores the original comment', () => {
    const secret = 'fixture-broken-sibling-private';
    const malformed = `openai_api_key: ${secret}\nmodel: *missing\nworktree_dir: [open\n`;
    const credentials = settingsCredentialValues([['config.yaml', malformed]]);
    const source = `model: "${secret}" # copy of ${secret}\nconcurrency: 2\n`;

    const { content } = protectSettingsYaml(source, 'config.yaml', credentials);
    expect(content).not.toContain(secret);
    const edited = content.replace('concurrency: 2', 'concurrency: 3');
    expect(restoreSettingsYaml(source, edited, 'config.yaml', credentials)).toBe(source.replace('concurrency: 2', 'concurrency: 3'));
    expect(containsSettingsCredential({ [secret]: 'ordinary' }, credentials)).toBe(true);
    expect(containsSettingsCredential({ model: ['ordinary', `prefix-${secret}`] }, credentials)).toBe(true);
    expect(containsSettingsCredential({ model: ['ordinary'] }, credentials)).toBe(false);
  });

  it('protects credentials that can be read from a sibling with an unresolved worker credential alias', () => {
    const sibling = [
      'copies: &provider-credential fixture-worker-provider', 'openai_api_key: fixture-config-private',
      'daemon:', '  remote_worker:', '    credentials:',
      '      git: *missing', '      providers: {mock: *provider-credential}', '',
    ].join('\n');
    const source = 'version: 1\nloop_analysis: {enabled: true} # fixture-worker-provider fixture-config-private\n';
    expect(() => protectSettingsYaml(sibling, 'config.yaml')).toThrow(SettingsYamlInputError);
    const credentials = settingsCredentialValues([['config.yaml', sibling]]);
    expect(credentials.literals).toEqual(new Set(['fixture-worker-provider', 'fixture-config-private']));
    const { content } = protectSettingsYaml(source, 'runtime.yaml', credentials);
    expect(content).not.toMatch(/fixture-(?:worker-provider|config-private)/u);
    expect(restoreSettingsYaml(source, content.replace('enabled: true', 'enabled: false'), 'runtime.yaml', credentials))
      .toBe(source.replace('enabled: true', 'enabled: false'));
  });

  it.each([
    ['?token=fixture-url-value', 'fixture-url-value'],
    ['?view=compact?auth=fixture%20url-value?detail', 'fixture url-value?detail'],
  ])('masks a legacy credential from a diagnostic while preserving ordinary terms (%s)', (query, credential) => {
    const global = 'openai_api_key: fixture-config-value\nmodel: ordinary\n';
    const runtime = `mcp: {servers: {demo: {url: "https://example.invalid/mcp${query}"}}}\n`;
    expect(redactSettingsDiagnostic(`unknown: fixture-config-value ${credential} token=ordinary`, [
      ['config.yaml', global], ['runtime.yaml', runtime],
    ])).toBe('unknown: [REDACTED] [REDACTED] token=ordinary');
  });

  it('lists local paths and projects only the directory explicitly shared for the current message', () => {
    const source = 'provider: { directories: { "/private/alpha": first, "/private/beta": second } }\n';
    expect(listSettingsLocalPaths(parse(source), 'runtime.yaml')).toEqual(['/private/alpha', '/private/beta']);
    expect(settingsModelValues(source, 'runtime.yaml', new Set(['/private/alpha'])))
      .toEqual({ provider: { directories: { '/private/alpha': 'first' } } });
    expect(settingsModelValues(source, 'runtime.yaml', new Set())).toEqual({ provider: { directories: {} } });
  });

  it('rejects a cycle within an explicitly shared directory value', () => {
    const source = 'provider: { directories: { "/fixture/alpha": &cycle [*cycle] } }\n';
    expect(() => projectModelValues(source, 'runtime.yaml', new Set(['/fixture/alpha']))).toThrow();
  });

  it.each([
    { command: 'node', args: ['mcp.js', '--mode', 'standard'], scriptIndex: 0, paths: ['mcp.js'] },
    { command: 'node', args: ['./server.mjs', '--mode', 'mcp.js'], scriptIndex: 0, paths: ['./server.mjs'] },
    { command: 'node', args: ['--import', 'tsx', 'mcp.js'], scriptIndex: 2, paths: ['mcp.js'] },
    { command: 'node', args: ['--import=tsx', 'mcp.js'], scriptIndex: 1, paths: ['mcp.js'] },
    { command: 'node', args: ['--import', 'tsx', '--', 'mcp.js'], scriptIndex: 3, paths: ['mcp.js'] },
    {
      command: 'node', args: ['--import=tsx', '--', 'mcp.js', '--mode', 'standard'],
      scriptIndex: 2, paths: ['mcp.js'],
    },
    { command: 'node', args: ['--import=tsx', './server.ts', '--', 'mcp.js'], scriptIndex: 1, paths: ['./server.ts'] },
    { command: '/opt/node/bin/node', args: ['mcp.js'], scriptIndex: 0, paths: ['/opt/node/bin/node', 'mcp.js'] },
    {
      command: '/opt/node/bin/node', args: ['--import', 'tsx', 'mcp.js', '--mode', 'standard'],
      scriptIndex: 2, paths: ['/opt/node/bin/node', 'mcp.js'],
    },
    {
      command: '/opt/node/bin/node', args: ['--import', 'tsx', './server.ts', '--mode', 'mcp.js'],
      scriptIndex: 2, paths: ['/opt/node/bin/node', './server.ts'],
    },
  ])('lists the Node script path for $command $args and keeps ordinary arguments', ({ command, args, scriptIndex, paths }) => {
    const source = `version: 1\nmcp: {servers: {demo: {command: ${JSON.stringify(command)}, args: ${JSON.stringify(args)}}}}\n`;
    expect(listSettingsLocalPaths(parse(source), 'runtime.yaml')).toEqual(paths);
    const projectedArgs = args.map((argument, index) => index === scriptIndex ? '[LOCAL PATH]' : argument);
    expect(settingsModelValues(source, 'runtime.yaml', new Set()))
      .toMatchObject({ mcp: { servers: { demo: { args: projectedArgs } } } });
  });

  it.each([
    {
      args: ['--experimental-default-type=module', 'mcp', '--mode', 'standard'],
      paths: ['mcp'],
      projectedArgs: ['--experimental-default-type=module', '[LOCAL PATH]', '--mode', 'standard'],
    },
    {
      args: ['--experimental-default-type=module', '--', 'mcp'],
      paths: ['mcp'],
      projectedArgs: ['--experimental-default-type=module', '--', '[LOCAL PATH]'],
    },
    {
      args: ['--experimental-default-type=module', './server.mjs', 'mcp', '--mode', 'standard'],
      paths: ['./server.mjs'],
      projectedArgs: ['--experimental-default-type=module', '[LOCAL PATH]', 'mcp', '--mode', 'standard'],
    },
    { args: ['mcp'], paths: ['mcp'], projectedArgs: ['[LOCAL PATH]'] },
    {
      args: ['--experimental-default-type=module', '@scope/mcp', '--mode', 'standard'],
      paths: ['@scope/mcp'],
      projectedArgs: ['--experimental-default-type=module', '[LOCAL PATH]', '--mode', 'standard'],
    },
    {
      args: ['--experimental-default-type=module', '--', '@scope/mcp'],
      paths: ['@scope/mcp'],
      projectedArgs: ['--experimental-default-type=module', '--', '[LOCAL PATH]'],
    },
    {
      args: ['--experimental-default-type=module', './server.mjs', '@scope/mcp', '--mode', 'standard'],
      paths: ['./server.mjs'],
      projectedArgs: ['--experimental-default-type=module', '[LOCAL PATH]', '@scope/mcp', '--mode', 'standard'],
    },
    {
      args: ['--import=@scope/setup', '--import=@scope/mcp', '@scope/mcp'],
      paths: ['@scope/mcp'],
      projectedArgs: ['--import=@scope/setup', '--import=[LOCAL PATH]', '[LOCAL PATH]'],
    },
    {
      args: ['--entry-url', 'file:///example/project/entry.mjs', '@scope/package'],
      paths: ['/example/project/entry.mjs'],
      projectedArgs: ['--entry-url', 'file://[LOCAL PATH]', '@scope/package'],
    },
    {
      args: ['prefix:entry.mjs', 'prefix:entry.mjs'],
      paths: ['prefix:entry.mjs'],
      projectedArgs: ['[LOCAL PATH]', '[LOCAL PATH]'],
    },
    { args: ['inspect'], paths: [], projectedArgs: ['inspect'] },
    { args: [''], paths: [], projectedArgs: [''] },
    {
      args: ['--require', './startup.cjs', '--import=tsx', '--', 'mcp.js', '--mode', 'standard'],
      paths: ['./startup.cjs', 'mcp.js'],
      projectedArgs: ['--require', '[LOCAL PATH]', '--import=tsx', '--', '[LOCAL PATH]', '--mode', 'standard'],
    },
    {
      args: ['-r', './startup.cjs', '--import=tsx', 'mcp.js'],
      paths: ['./startup.cjs', 'mcp.js'],
      projectedArgs: ['-r', '[LOCAL PATH]', '--import=tsx', '[LOCAL PATH]'],
    },
    {
      args: ['--require', './startup.cjs', '--import=tsx', './server.mjs', '--', 'mcp.js'],
      paths: ['./startup.cjs', './server.mjs'],
      projectedArgs: ['--require', '[LOCAL PATH]', '--import=tsx', '[LOCAL PATH]', '--', 'mcp.js'],
    },
    {
      args: ['-C', 'development', 'mcp.js', '--mode', 'standard'],
      paths: ['mcp.js'],
      projectedArgs: ['-C', 'development', '[LOCAL PATH]', '--mode', 'standard'],
    },
    {
      args: ['--conditions=development', 'mcp.js', '--mode', 'standard'],
      paths: ['mcp.js'],
      projectedArgs: ['--conditions=development', '[LOCAL PATH]', '--mode', 'standard'],
    },
    {
      args: ['--conditions', 'development', 'mcp.js'],
      paths: ['mcp.js'],
      projectedArgs: ['--conditions', 'development', '[LOCAL PATH]'],
    },
    {
      args: ['./server.mjs', '--conditions=development', 'mcp.js'],
      paths: ['./server.mjs'],
      projectedArgs: ['[LOCAL PATH]', '--conditions=development', 'mcp.js'],
    },
    {
      args: ['--import', '/example/project/startup.mjs', './server.mjs'],
      paths: ['/example/project/startup.mjs', './server.mjs'],
      projectedArgs: ['--import', '[LOCAL PATH]', '[LOCAL PATH]'],
    },
    {
      args: ['--import=/example/project/startup.mjs', './server.mjs'],
      paths: ['/example/project/startup.mjs', './server.mjs'],
      projectedArgs: ['--import=[LOCAL PATH]', '[LOCAL PATH]'],
    },
    {
      args: ['--import=tsx', '--import=tsx/esm', './server.mjs', '--import=/example/project/startup.mjs'],
      paths: ['./server.mjs'],
      projectedArgs: ['--import=tsx', '--import=tsx/esm', '[LOCAL PATH]', '--import=/example/project/startup.mjs'],
    },
    {
      args: ['--import=file:///private/project/startup.mjs', 'mcp.js'],
      paths: ['/private/project/startup.mjs', 'mcp.js'],
      projectedArgs: ['--import=file://[LOCAL PATH]', '[LOCAL PATH]'],
    },
    {
      args: ['./server.mjs', '--import=file:///private/project/startup.mjs'],
      paths: ['./server.mjs'],
      projectedArgs: ['[LOCAL PATH]', '--import=file:///private/project/startup.mjs'],
    },
    {
      args: ['--env-file=.env', 'mcp.js', '--mode', 'standard'],
      paths: ['.env', 'mcp.js'],
      projectedArgs: ['--env-file=[LOCAL PATH]', '[LOCAL PATH]', '--mode', 'standard'],
    },
    {
      args: ['--env-file', '.env', '--import=tsx', 'mcp.js'],
      paths: ['.env', 'mcp.js'],
      projectedArgs: ['--env-file', '[LOCAL PATH]', '--import=tsx', '[LOCAL PATH]'],
    },
    {
      args: ['--env-file-if-exists=env', 'mcp.js', '--env-file-if-exists', '.env.local'],
      paths: ['env', 'mcp.js', '.env.local'],
      projectedArgs: ['--env-file-if-exists=[LOCAL PATH]', '[LOCAL PATH]', '--env-file-if-exists', '[LOCAL PATH]'],
    },
    {
      args: ['--env-file=env', 'mcp.js'],
      paths: ['env', 'mcp.js'],
      projectedArgs: ['--env-file=[LOCAL PATH]', '[LOCAL PATH]'],
    },
    {
      args: ['./server.mjs', '--env-file=.env', 'mcp.js'],
      paths: ['./server.mjs', '.env'],
      projectedArgs: ['[LOCAL PATH]', '--env-file=[LOCAL PATH]', 'mcp.js'],
    },
    {
      args: ['./server.mjs', '--', '--env-file=.env', 'mcp.js'],
      paths: ['./server.mjs'],
      projectedArgs: ['[LOCAL PATH]', '--', '--env-file=.env', 'mcp.js'],
    },
    {
      args: ['--no-warnings', '--experimental-loader=file:///private/project/loader.mjs', 'mcp.js', '--mode', 'standard'],
      paths: ['/private/project/loader.mjs', 'mcp.js'],
      projectedArgs: ['--no-warnings', '--experimental-loader=file://[LOCAL PATH]', '[LOCAL PATH]', '--mode', 'standard'],
    },
    {
      args: ['--loader', 'file:///private/project/loader.mjs', 'mcp.js'],
      paths: ['/private/project/loader.mjs', 'mcp.js'],
      projectedArgs: ['--loader', 'file://[LOCAL PATH]', '[LOCAL PATH]'],
    },
    {
      args: ['--experimental-loader=tsx', '--loader', 'tsx/esm', 'mcp.js'],
      paths: ['mcp.js'],
      projectedArgs: ['--experimental-loader=tsx', '--loader', 'tsx/esm', '[LOCAL PATH]'],
    },
    {
      args: ['./server.mjs', '--experimental-loader=file:///private/project/loader.mjs', 'mcp.js'],
      paths: ['./server.mjs'],
      projectedArgs: ['[LOCAL PATH]', '--experimental-loader=file:///private/project/loader.mjs', 'mcp.js'],
    },
    {
      args: ['--redirect-warnings', 'warnings.js', '--conditions', 'site/development', 'mcp.js'],
      paths: ['warnings.js', 'mcp.js'],
      projectedArgs: ['--redirect-warnings', '[LOCAL PATH]', '--conditions', 'site/development', '[LOCAL PATH]'],
    },
    {
      args: ['--permission', '--allow-fs-read=/example/private-mcp', '--allow-fs-write', '/example/private-state', 'mcp.js'],
      paths: ['/example/private-mcp', '/example/private-state', 'mcp.js'],
      projectedArgs: ['--permission', '--allow-fs-read=[LOCAL PATH]', '--allow-fs-write', '[LOCAL PATH]', '[LOCAL PATH]'],
    },
    {
      args: ['--permission', '--allow-fs-read', '/example/with,comma', '--allow-fs-read=/example/second', '--allow-fs-write=/example/out', 'mcp.js'],
      paths: ['/example/with,comma', '/example/second', '/example/out', 'mcp.js'],
      projectedArgs: ['--permission', '--allow-fs-read', '[LOCAL PATH]', '--allow-fs-read=[LOCAL PATH]', '--allow-fs-write=[LOCAL PATH]', '[LOCAL PATH]'],
    },
    {
      args: ['--report-filename=/fixture/diagnostic.json', 'mcp.js'],
      paths: ['/fixture/diagnostic.json', 'mcp.js'],
      projectedArgs: ['--report-filename=[LOCAL PATH]', '[LOCAL PATH]'],
    },
    {
      args: ['--report-filename', 'diagnostic.json', 'mcp.js'],
      paths: ['diagnostic.json', 'mcp.js'],
      projectedArgs: ['--report-filename', '[LOCAL PATH]', '[LOCAL PATH]'],
    },
    {
      args: ['--inspect=localhost:9229', '--trace-events-enabled', 'mcp.js'],
      paths: ['mcp.js'],
      projectedArgs: ['--inspect=localhost:9229', '--trace-events-enabled', '[LOCAL PATH]'],
    },
    {
      args: ['-pe', '1/2', 'mcp.js'],
      paths: [],
      projectedArgs: ['-pe', '1/2', 'mcp.js'],
    },
  ])('classifies local paths before and at the Node script in $args', ({ args, paths, projectedArgs }) => {
    const source = `version: 1\nmcp: {servers: {demo: {command: node, args: ${JSON.stringify(args)}}}}\n`;
    expect(listSettingsLocalPaths(parse(source), 'runtime.yaml')).toEqual(paths);
    expect(settingsModelValues(source, 'runtime.yaml', new Set()))
      .toMatchObject({ mcp: { servers: { demo: { args: projectedArgs } } } });
    expect(settingsModelValues(source, 'runtime.yaml', new Set(paths)))
      .toMatchObject({ mcp: { servers: { demo: { args } } } });
  });

  it('lists paths in stdio MCP args and leaves flags, URLs and package names alone', () => {
    const args = ['./scripts/demo.mjs', 'C:\\scripts\\other.mjs', '--mode', 'standard', 'https://example.invalid/mcp', '@demo/mcp'];
    const source = `version: 1\nmcp: {servers: {demo: {command: node, args: ${JSON.stringify(args)}}}}\n`;
    const normal = args.slice(2);
    expect(listSettingsLocalPaths(parse(source), 'runtime.yaml')).toEqual(args.slice(0, 2));
    expect(settingsModelValues(source, 'runtime.yaml', new Set([args[0]!])))
      .toMatchObject({ mcp: { servers: { demo: { args: [args[0], '[LOCAL PATH]', ...normal] } } } });
    const stdinArgs = ['-', ...normal];
    const ordinaryArgs = source.replace(JSON.stringify(args), JSON.stringify(stdinArgs));
    expect(listSettingsLocalPaths(parse(ordinaryArgs), 'runtime.yaml')).toEqual([]);
    expect(settingsModelValues(ordinaryArgs, 'runtime.yaml', new Set()))
      .toMatchObject({ mcp: { servers: { demo: { args: stdinArgs } } } });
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
