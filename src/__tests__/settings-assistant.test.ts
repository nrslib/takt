import { parse, parseDocument } from 'yaml';
import { describe, expect, it } from 'vitest';
import { limitSettingsChatText, listSettingsLocalPaths, type SettingsYamlFile } from '../core/models/settings-yaml.js';
import { savedSettingsContext } from '../features/web-ui/settings-chat-context.js';
import { containsSettingsCredential, LegacySettingsMigrationError, protectSettingsYaml, ProtectedSettingsError, redactSettingsDiagnostic, restoreSettingsYaml, settingsCredentialValues,
  settingsModelValues as projectModelValues, UnmaskedSettingsDraftError } from '../features/web-ui/settings-privacy.js';
import { applySettingsYamlPatch, SettingsPatchError } from '../features/web-ui/settings-yaml-patch.js';
import { parseSettingsYaml, SettingsYamlSyntaxError } from '../infra/config/settingsYaml.js';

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
    const legacy = snapshot('openai_api_key: fixture-hidden-key\nbase_branch: hidden-branch\n# fixture-hidden-comment\n');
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
    }, scope, new Set(), new Set(['fixture-hidden-key']));
    const config = savedSettings['config.yaml'];
    expect(config).toMatchObject({ fields: { concurrency: { [available]: 4 } } });
    expect(config).not.toHaveProperty(['fields', 'concurrency', migrating]);
    expect(config).not.toHaveProperty(['fields', 'concurrency', 'effective']);
    expect(config).not.toHaveProperty(['fields', 'base_branch']);
    expect(JSON.stringify(config)).not.toMatch(/fixture-hidden-(?:key|comment)|hidden-branch/u);
  });
});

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
      '      git: fixture-git-token', '      providers:', '        openai: fixture-openai-token',
      'concurrency: 2', '',
    ].join('\n');
    const safe = protectSettingsYaml(source, 'config.yaml').content;
    expect(safe).not.toContain('fixture-git-token');
    expect(safe).not.toContain('fixture-openai-token');
    expect(restoreSettingsYaml(source, safe.replace('concurrency: 2', 'concurrency: 3'), 'config.yaml'))
      .toBe(source.replace('concurrency: 2', 'concurrency: 3'));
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
  ])('requires migration before opening credential-bearing YAML with comments (%#)', (source) => {
    expect(() => protectSettingsYaml(source, 'config.yaml')).toThrow(LegacySettingsMigrationError);
    expect(() => restoreSettingsYaml(source, 'openai_api_key: "[REDACTED]"\n', 'config.yaml'))
      .toThrow(LegacySettingsMigrationError);
  });

  it('requires migration before writing a block scalar with a newly added inline comment', () => {
    const source = 'openai_api_key: |-\n  fixture-block-value\nconcurrency: 2\n';
    const { content } = protectSettingsYaml(source, 'config.yaml');
    expect(() => restoreSettingsYaml(source, content.replace('"[REDACTED]"', '"[REDACTED]" # note'), 'config.yaml'))
      .toThrow(LegacySettingsMigrationError);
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
    const credentials = new Set([secret]);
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
    expect(settingsCredentialValues([['config.yaml', source], ['config.yaml', stream]])).toEqual(
      new Set(['synthetic-first', 'synthetic-second', 'synthetic-next']),
    );
    expect(parseSettingsYaml('worktree_dir: "---"\n').get('worktree_dir')).toBe('---');
    expect(parseSettingsYaml('').contents).toBeNull();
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

  it('masks a legacy credential from a diagnostic while preserving ordinary terms', () => {
    const global = 'openai_api_key: fixture-config-value\nmodel: ordinary\n';
    const runtime = 'mcp: {servers: {demo: {url: "https://example.invalid/mcp?token=fixture-url-value"}}}\n';
    expect(redactSettingsDiagnostic('unknown: fixture-config-value fixture-url-value token=ordinary', [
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
