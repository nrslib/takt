import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspect } from 'node:util';
// New module under test (implemented in the following `implement` step).
import {
  resolveRuntimeProviderFile,
} from '../infra/config/runtime-provider/loader.js';
import { RUNTIME_PROVIDER_FILENAME } from '../infra/config/runtime-provider/constants.js';
import { resolveMcpAssignment } from '../infra/config/runtime-provider/mcp-assignment.js';
import { createCodexMcpAdapter } from '../infra/providers/mcp/codex.js';
import { createOpenCodeMcpAdapter } from '../infra/providers/mcp/opencode.js';
import { getMcpRelayPlans, resolveMcpRelays } from '../infra/opencode/mcp-relay.js';
import { createClaudeSdkMcpAdapter } from '../infra/providers/mcp/claude-sdk.js';
import { buildCodexSessionConfig } from '../infra/codex/session-config.js';
import { portableRemoteConfiguration } from '../features/workerPool/remoteMcpConfiguration.js';

/**
 * Contracts covered (see plan.md 完了契約):
 * - `MCP-MERGE` (要件14,102)
 *   - global/project で同名 server は project 側で全体置換（field 単位 merge しない）
 *   - `mcp` セクション全体でも project 側が存在すれば project 採用（`defaults`/`targets` 含む）
 *
 * 反例:
 *   - 同名 server の `command` だけ混ぜる → 結果が project 全体にならない
 *   - `defaults` を field 単位で merge する → reject
 *
 * 既存 `mergeProviderSections` と同 pattern だが `mcp` セクション向け。
 */

let root: string;
let globalDir: string;
let projectDir: string;

function writeRuntimeYaml(dir: string, lines: string[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, RUNTIME_PROVIDER_FILENAME), lines.join('\n'), 'utf-8');
}

describe('runtime-provider loader — mcp merge (MCP-MERGE)', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-runtime-mcp-merge-'));
    globalDir = join(root, 'global-.takt');
    projectDir = join(root, 'project-.takt');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('runtime MCP credential migration', () => {
    const token = 'fixture-runtime-mcp-credential';
    const context = {
      persona: undefined, tags: [], stepQualifiedName: undefined,
      isWorkflowCallNode: false, isInternalAgent: false,
    };
    let warnings: () => string[];

    function runtimeWithAuthorization(value: string): string[] {
      return [
        'version: 1',
        'mcp:',
        '  defaults: { servers: [auth] }',
        '  servers:',
        '    auth:',
        '      type: http',
        '      url: https://example.invalid/mcp',
        `      headers: { Authorization: ${JSON.stringify(value)} }`,
      ];
    }

    async function configuredHttpHeaders(runtimeFilePath: string | undefined, project?: string) {
      const runtime = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir, runtimeFilePath });
      if (runtime?.mcp === undefined) throw new Error('Expected a loaded MCP section');
      const resolved = resolveMcpAssignment(runtime.mcp, context, project);
      const prepared = await createCodexMcpAdapter().prepare(resolved, { cwd: root });
      try {
        const server = prepared.config?.mcp_servers?.auth as { http_headers?: Record<string, string> } | undefined;
        return server?.http_headers;
      } finally {
        await prepared.dispose();
      }
    }

    async function configuredSdkServer(server: Record<string, unknown>, project?: string) {
      writeRuntimeYaml(projectDir, [JSON.stringify({
        version: 1,
        mcp: { defaults: { servers: ['auth'] }, servers: { auth: server } },
      })]);
      const runtime = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
      if (runtime?.mcp === undefined) throw new Error('Expected a loaded MCP section');
      const resolved = resolveMcpAssignment(runtime.mcp, context, project);
      const adapter = createClaudeSdkMcpAdapter();
      adapter.validate(resolved);
      const prepared = await adapter.prepare(resolved, { cwd: root });
      try {
        return prepared.sdkOptions?.mcpServers?.auth;
      } finally {
        await prepared.dispose();
      }
    }

    function expectLiteralWarning(key: string): void {
      const messages = warnings();
      expect(messages.some((message) => message.includes(RUNTIME_PROVIDER_FILENAME)
        && message.includes(`mcp.servers.auth.${key}`) && message.includes('credentials.yaml')
        && /next (?:release|version)/iu.test(message) && /error|reject/iu.test(message))).toBe(true);
      expect(messages.some((message) => message.includes(token))).toBe(false);
    }

    beforeEach(() => {
      const nodeWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
      const consoleWarning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      warnings = () => [...nodeWarning.mock.calls, ...consoleWarning.mock.calls]
        .map((args) => args.map(String).join(' '));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it.each(['default', 'explicit'] as const)('uses a legacy authorization header and warns for the %s runtime file', async (selection) => {
      const content = runtimeWithAuthorization(`Bearer ${token}`);
      const selectedPath = join(root, 'selected-runtime.yaml');
      if (selection === 'default') {
        writeRuntimeYaml(projectDir, content);
      } else {
        writeRuntimeYaml(projectDir, ['version: 1']);
        writeFileSync(selectedPath, content.join('\n'));
      }

      const headers = await configuredHttpHeaders(selection === 'explicit' ? selectedPath : undefined);

      expect(headers?.Authorization === `Bearer ${token}`).toBe(true);
      const filename = selection === 'explicit' ? 'selected-runtime.yaml' : RUNTIME_PROVIDER_FILENAME;
      const messages = warnings();
      expect(messages.some((message) => message.includes(filename)
        && message.includes('auth') && message.includes('headers') && message.includes('Authorization')
        && message.includes('credentials.yaml')
        && /next (?:release|version)/iu.test(message) && /error|reject/iu.test(message))).toBe(true);
      expect(messages.some((message) => message.includes(token))).toBe(false);
    });

    it('resolves an environment reference in the same header without a migration warning', async () => {
      vi.stubEnv('MCP_TOKEN', token);
      writeRuntimeYaml(projectDir, runtimeWithAuthorization('Bearer ${MCP_TOKEN}'));

      const headers = await configuredHttpHeaders(undefined);

      expect(headers?.Authorization === `Bearer ${token}`).toBe(true);
      expect(warnings().some((message) => message.includes('Authorization'))).toBe(false);
    });

    describe.each(['stdio', 'http', 'sse'] as const)('%s Proxy-Authorization', (type) => {
      it.each([
        { source: 'a reference without warning', value: '${MCP_TOKEN}', warns: false },
        { source: 'a literal with a migration warning', value: token, warns: true },
      ])('uses $source', async ({ value, warns }) => {
        vi.stubEnv('MCP_TOKEN', token);
        const header = 'Proxy-Authorization';
        const server = await configuredSdkServer(type === 'stdio'
          ? { command: 'fixture-command', args: ['-H', `${header}: Basic ${value}`] }
          : { type, url: 'https://example.invalid/mcp', headers: { [header]: `Basic ${value}` } }) as {
            type: string;
            args?: string[];
            headers?: Record<string, string>;
          } | undefined;

        expect(server?.type === type).toBe(true);
        const authorization = server?.type === 'stdio'
          ? server.args?.[1]
          : server?.headers?.[header];
        const expected = type === 'stdio' ? `${header}: Basic ${token}` : `Basic ${token}`;
        expect(authorization === expected).toBe(true);
        if (warns) {
          expectLiteralWarning(type === 'stdio' ? 'args[1]' : `headers.${header}`);
        } else {
          expect(warnings()).toHaveLength(0);
        }
      });
    });

    it.each([
      { name: 'separate -H', key: 'args[1]', args: (value: string) => ['-H', `Authorization: Bearer ${value}`] },
      { name: 'inline --header', key: 'args[0]', args: (value: string) => [`--header=Authorization: Bearer ${value}`] },
      { name: 'compact -H', key: 'args[0]', args: (value: string) => [`-HAuthorization: Bearer ${value}`] },
    ])('only warns about literals in a $name header while retaining its arguments', async ({ key, args }) => {
      vi.stubEnv('MCP_TOKEN', token);
      const resolvedArgs = args(token);
      const reference = await configuredSdkServer({ command: 'fixture-command', args: args('${MCP_TOKEN}') });
      expect(JSON.stringify(reference) === JSON.stringify({ type: 'stdio', command: 'fixture-command', args: resolvedArgs })).toBe(true);
      expect(warnings()).toHaveLength(0);

      const literal = await configuredSdkServer({ command: 'fixture-command', args: resolvedArgs });
      expect(JSON.stringify(literal) === JSON.stringify(reference)).toBe(true);
      expectLiteralWarning(key);
    });

    it.each([
      { key: 'args[0]', field: (value: string) => ({ args: [`--token=${value}`] }) },
      { key: 'env.API_TOKEN', field: (value: string) => ({ env: { API_TOKEN: value } }) },
    ])('uses the legacy stdio field $key and reports its migration', async ({ key, field }) => {
      vi.stubEnv('MCP_TOKEN', token);
      const command = { type: 'stdio', command: 'fixture-command' };
      const server = { ...command, ...field(token) };
      const reference = await configuredSdkServer({ ...command, ...field('${MCP_TOKEN}') });
      expect(JSON.stringify(reference) === JSON.stringify(server)).toBe(true);
      expect(warnings()).toHaveLength(0);
      expect(JSON.stringify(await configuredSdkServer(server)) === JSON.stringify(server)).toBe(true);
      expectLiteralWarning(key);
    });

    it.each(['http', 'sse'] as const)('uses a legacy %s authentication URL and reports its migration', async (type) => {
      vi.stubEnv('MCP_TOKEN', token);
      vi.stubEnv('MCP_USERINFO', `test:${token}`);
      const url = `https://test:${token}@example.invalid/mcp?token=${token}`;
      const server = { type, url };
      const reference = await configuredSdkServer({ type, url: 'https://${MCP_USERINFO}@example.invalid/mcp?token=${MCP_TOKEN}' });
      expect(JSON.stringify(reference) === JSON.stringify(server)).toBe(true);
      expect(warnings()).toHaveLength(0);
      expect(JSON.stringify(await configuredSdkServer(server)) === JSON.stringify(server)).toBe(true);
      expectLiteralWarning('url.userinfo');
      expectLiteralWarning('url.token');
    });

    it.each([
      ['nested query', `https://example.invalid/mcp?view=compact?auth=${token}`, 'auth'],
      ['fragment start', `https://example.invalid/mcp?view=compact#auth=${token}`, 'auth'],
      ['fragment parameter', `https://example.invalid/mcp#view=compact&token=${token}`, 'token'],
      ['fragment query', `https://example.invalid/mcp#section?token=${token}`, 'token'],
      ['fragment value starting with a question mark', `https://example.invalid/mcp#auth=?${token}`, 'auth'],
    ])('uses a legacy URL credential at the %s and warns about its key', async (_location, url, key) => {
      const server = await configuredSdkServer({ type: 'http', url });

      expect(server).toHaveProperty('url', url);
      expectLiteralWarning(`url.${key}`);
    });

    it.each([
      ['authentication follows a fragment section', `section?auth=fixture-first&secret=${token}`],
      ['authentication contains another key-like string', `auth=?fixture-private-key=fixture-tail&secret=${token}`],
    ])('warns only for independent fragment credentials when %s', async (_case, fragment) => {
      const url = `https://example.invalid/mcp#${fragment}`;

      expect(await configuredSdkServer({ type: 'http', url })).toHaveProperty('url', url);
      const [warning] = warnings();
      expect(warnings()).toHaveLength(1);
      expect(warning).toContain('"mcp.servers.auth.url.auth", "mcp.servers.auth.url.secret"');
      expect(warning).toContain('credentials.yaml');
      expect(warning).toContain('next release');
      for (const value of ['fixture-first', 'fixture-private-key', 'fixture-tail', token]) {
        expect(warning).not.toContain(value);
      }
    });

    it('preserves a URL with encoded delimiters and a fragment flag without a migration warning', async () => {
      const url = `https://example.invalid/mcp%23auth%3D${token}#view=${token}&auth`;
      const server = await configuredSdkServer({ type: 'http', url });

      expect(server).toHaveProperty('url', url);
      expect(warnings()).toHaveLength(0);
    });

    it.each([
      ['environment', 'fixture-env-source', token, 'fixture-env-source'],
      ['project', undefined, token, token],
      ['global', undefined, undefined, 'fixture-global-source'],
    ])('uses the %s credential in a query reference without a warning', async (_source, env, local, expected) => {
      vi.stubEnv('MCP_TOKEN', env);
      vi.stubEnv('TAKT_CONFIG_DIR', globalDir);
      const project = join(root, 'project');
      const localDir = join(project, '.takt');
      mkdirSync(globalDir, { recursive: true });
      mkdirSync(localDir, { recursive: true });
      writeFileSync(join(globalDir, 'credentials.yaml'), 'mcp: { servers: { auth: { MCP_TOKEN: fixture-global-source } } }\n');
      if (local !== undefined) {
        writeFileSync(join(localDir, 'credentials.yaml'), `mcp: { servers: { auth: { MCP_TOKEN: ${local} } } }\n`);
      }

      const server = await configuredSdkServer({
        type: 'http', url: 'https://example.invalid/mcp?auth=${MCP_TOKEN}',
      }, project);

      expect(server).toHaveProperty('url', `https://example.invalid/mcp?auth=${expected}`);
      expect(warnings()).toHaveLength(0);
    });

    it('resolves an existing environment reference in a fragment without a warning', async () => {
      vi.stubEnv('MCP_TOKEN', token);
      const server = await configuredSdkServer({
        type: 'http', url: 'https://example.invalid/mcp#section?token=${MCP_TOKEN}',
      });

      expect(server).toHaveProperty('url', `https://example.invalid/mcp#section?token=${token}`);
      expect(warnings()).toHaveLength(0);
    });

    it.each([
      'https://example.invalid/mcp#section?token=${MCP_TOKEN}',
      'https://example.invalid/mcp#view=${MCP_TOKEN}',
      'https://example.invalid/mcp#view=compact%26auth%3D${MCP_TOKEN}',
    ])('rejects a file-backed fragment reference in %s', async (url) => {
      vi.stubEnv('MCP_TOKEN', undefined);
      vi.stubEnv('TAKT_CONFIG_DIR', globalDir);
      const project = join(root, 'project');
      const localDir = join(project, '.takt');
      mkdirSync(localDir, { recursive: true });
      writeFileSync(join(localDir, 'credentials.yaml'), `mcp: { servers: { auth: { MCP_TOKEN: ${token} } } }\n`);

      const preparation = configuredSdkServer({ type: 'http', url }, project);

      await expect(preparation).rejects.toThrow(/MCP_TOKEN/);
      await expect(preparation).rejects.not.toThrow(token);
      expect(warnings()).toHaveLength(0);
    });

    it('uses the environment, project, and global candidates in order for one header reference', async () => {
      vi.stubEnv('TAKT_CONFIG_DIR', globalDir);
      const project = join(root, 'project');
      const credentials = join(project, '.takt');
      mkdirSync(globalDir, { recursive: true });
      mkdirSync(credentials, { recursive: true });
      const projectFile = join(credentials, 'credentials.yaml');
      writeFileSync(join(globalDir, 'credentials.yaml'), 'mcp: { servers: { auth: { MCP_TOKEN: fixture-global-source } } }\n');
      writeFileSync(projectFile, `mcp: { servers: { auth: { MCP_TOKEN: ${token} } } }\n`);
      writeRuntimeYaml(projectDir, runtimeWithAuthorization('Bearer ${MCP_TOKEN}'));

      vi.stubEnv('MCP_TOKEN', 'fixture-env-source');
      expect((await configuredHttpHeaders(undefined, project))?.Authorization === 'Bearer fixture-env-source').toBe(true);
      vi.stubEnv('MCP_TOKEN', undefined);
      expect((await configuredHttpHeaders(undefined, project))?.Authorization === `Bearer ${token}`).toBe(true);
      writeFileSync(projectFile, 'mcp: { servers: { auth: { OTHER_KEY: fixture-unrelated } } }\n');
      expect((await configuredHttpHeaders(undefined, project))?.Authorization === 'Bearer fixture-global-source').toBe(true);
    });

    it.each([
      ['argument', 'command: fixture-command', 'args: ["--token=${MCP_TOKEN}"]', 'args: ["--label=${MCP_TOKEN}"]'],
      ['environment', 'command: fixture-command', 'env: { API_TOKEN: "${MCP_TOKEN}" }', 'env: { MCP_LABEL: "${MCP_TOKEN}" }'],
      ['url', 'type: http', 'url: "https://example.invalid/mcp?api_key=${MCP_TOKEN}"', 'url: "https://example.invalid/mcp?label=${MCP_TOKEN}"'],
    ] as const)('resolves a file reference only in the authentication %s field', (field, base, allowed, disallowed) => {
      vi.stubEnv('MCP_TOKEN', undefined);
      vi.stubEnv('TAKT_CONFIG_DIR', globalDir);
      const project = join(root, 'project');
      const credentials = join(project, '.takt');
      mkdirSync(credentials, { recursive: true });
      writeFileSync(join(credentials, 'credentials.yaml'), `mcp: { servers: { auth: { MCP_TOKEN: ${token} } } }\n`);
      const resolveServer = (line: string) => {
        writeRuntimeYaml(projectDir, ['version: 1', 'mcp:', '  defaults: { servers: [auth] }', '  servers:',
          '    auth:', `      ${base}`, `      ${line}`]);
        const runtime = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
        if (runtime?.mcp === undefined) throw new Error('Expected a loaded MCP section');
        return resolveMcpAssignment(runtime.mcp, context, project).servers.auth!;
      };
      const server = resolveServer(allowed);
      if ('command' in server) {
        const matched = field === 'argument' ? server.args?.[0] === `--token=${token}` : server.env?.API_TOKEN === token;
        expect(matched).toBe(true);
      } else {
        expect(new URL(server.url).searchParams.get('api_key') === token).toBe(true);
      }
      expect(() => resolveServer(disallowed)).toThrow(/MCP_TOKEN/);
    });

    it('resolves a file reference after a question mark inside a query credential value', () => {
      vi.stubEnv('MCP_TOKEN', undefined);
      vi.stubEnv('TAKT_CONFIG_DIR', globalDir);
      const project = join(root, 'project');
      const credentials = join(project, '.takt');
      mkdirSync(credentials, { recursive: true });
      writeFileSync(join(credentials, 'credentials.yaml'), `mcp: { servers: { auth: { MCP_TOKEN: ${token} } } }\n`);
      const url = `https://example.invalid/mcp?token=prefix?${'${MCP_TOKEN}'}`;
      writeRuntimeYaml(projectDir, [
        'version: 1', 'mcp:', '  defaults: { servers: [auth] }', '  servers:', '    auth:',
        '      type: http', `      url: ${JSON.stringify(url)}`,
      ]);

      const runtime = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
      if (runtime?.mcp === undefined) throw new Error('Expected a loaded MCP section');
      const server = resolveMcpAssignment(runtime.mcp, context, project).servers.auth;

      expect(server).toMatchObject({ url: `https://example.invalid/mcp?token=prefix?${token}` });
    });

    it.each(['legacy', 'native'] as const)('resolves a project MCP credential through a %s reference', async (syntax) => {
      vi.stubEnv('MCP_TOKEN', undefined);
      vi.stubEnv('TAKT_CONFIG_DIR', globalDir);
      const project = join(root, 'project');
      const credentials = join(project, '.takt');
      mkdirSync(credentials, { recursive: true });
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(join(globalDir, 'credentials.yaml'), 'mcp: { servers: { auth: { MCP_TOKEN: fixture-other-value } } }\n');
      writeFileSync(join(credentials, 'credentials.yaml'), `mcp: { servers: { auth: { MCP_TOKEN: ${token} } } }\n`);
      const reference = syntax === 'native' ? '${env:MCP_TOKEN}' : '${MCP_TOKEN}';
      writeRuntimeYaml(projectDir, runtimeWithAuthorization(`Bearer ${reference}`));

      const runtime = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
      if (runtime?.mcp === undefined) throw new Error('Expected a loaded MCP section');
      const portable = JSON.stringify(portableRemoteConfiguration(runtime));
      expect(portable.includes(reference)).toBe(true);
      expect(portable.includes(token)).toBe(false);

      const resolved = resolveMcpAssignment(runtime.mcp, context, project);
      const prepared = await createCodexMcpAdapter().prepare(resolved, { cwd: project });
      try {
        const server = prepared.config?.mcp_servers?.auth as {
          http_headers?: Record<string, string>;
          bearer_token_env_var?: string;
        } | undefined;
        if (syntax === 'legacy') {
          expect(server?.http_headers?.Authorization === `Bearer ${token}`).toBe(true);
        } else {
          const alias = server?.bearer_token_env_var;
          expect(typeof alias).toBe('string');
          const session = buildCodexSessionConfig({ cwd: project, preparedMcp: prepared });
          expect(alias !== undefined && session.env[alias] === token).toBe(true);
          expect(alias === undefined ? undefined : prepared.config?.shell_environment_policy?.filters[alias]).toBe('exclude');
          const openCode = createOpenCodeMcpAdapter();
          const original = await openCode.prepare(resolved, { cwd: project });
          const originalRelayIdentity = resolveMcpRelays(getMcpRelayPlans(original), {}).identity;
          writeFileSync(join(credentials, 'credentials.yaml'), 'mcp: { servers: { auth: { MCP_TOKEN: fixture-rotated-value } } }\n');
          const updated = await openCode.prepare(resolveMcpAssignment(runtime.mcp, context, project), { cwd: project });
          try {
            expect(alias !== undefined && original.env?.[alias] === undefined).toBe(true);
            expect(JSON.stringify(original.serverConfig).includes(token)).toBe(false);
            expect(JSON.stringify(original.serverConfig)).toBe(JSON.stringify(updated.serverConfig));
            expect(originalRelayIdentity === resolveMcpRelays(getMcpRelayPlans(updated), {}).identity).toBe(false);
          } finally {
            await Promise.all([original.dispose(), updated.dispose()]);
          }
        }
        expect(warnings().length).toBe(0);
      } finally {
        await prepared.dispose();
      }
    });

    it('reports the selected runtime file when YAML is malformed without echoing its credential', () => {
      const selectedPath = join(root, 'selected-runtime.yaml');
      writeFileSync(selectedPath, [
        'version: 1',
        'mcp:',
        '  servers:',
        '    auth:',
        '      type: http',
        '      url: https://example.invalid/mcp',
        '      headers:',
        `        Authorization: "Bearer ${token}`,
        '',
      ].join('\n'));

      let failure: unknown;
      try {
        resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir, runtimeFilePath: selectedPath });
      } catch (error) {
        failure = error;
      }

      expect(failure instanceof Error && failure.message.includes(selectedPath)).toBe(true);
      expect(inspect(failure).includes(token)).toBe(false);
      expect(warnings().some((message) => message.includes(token))).toBe(false);
    });
  });

  it('Given only the global mcp, When resolving, Then the global mcp is returned', () => {
    writeRuntimeYaml(globalDir, [
      'version: 1',
      'mcp:',
      '  servers:',
      '    common:',
      '      command: global-srv',
      '  defaults:',
      '    servers:',
      '      - common',
    ]);
    const resolved = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
    expect(resolved?.mcp?.servers?.common).toMatchObject({ command: 'global-srv' });
    expect(resolved?.mcp?.defaults?.servers).toEqual(['common']);
  });

  it('Given only the project mcp, When resolving, Then the project mcp is returned', () => {
    writeRuntimeYaml(projectDir, [
      'version: 1',
      'mcp:',
      '  servers:',
      '    common:',
      '      command: project-srv',
      '  defaults:',
      '    servers:',
      '      - common',
    ]);
    const resolved = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
    expect(resolved?.mcp?.servers?.common).toMatchObject({ command: 'project-srv' });
  });

  it('Given global and project same-name servers, When resolving, Then project replaces the whole server (no field-level merge)', () => {
    // global `common` carries an `args` field that project's `common` omits.
    writeRuntimeYaml(globalDir, [
      'version: 1',
      'mcp:',
      '  servers:',
      '    common:',
      '      command: global-srv',
      '      args:',
      '        - --global-only',
    ]);
    writeRuntimeYaml(projectDir, [
      'version: 1',
      'mcp:',
      '  servers:',
      '    common:',
      '      command: project-srv',
    ]);
    const resolved = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
    // same-name server fully replaced: project command wins AND the global-only `args` is gone.
    expect(resolved?.mcp?.servers?.common).toMatchObject({ command: 'project-srv' });
    expect((resolved?.mcp?.servers?.common as { args?: string[] } | undefined)?.args).toBeUndefined();
  });

  it('Given global and project disjoint servers, When resolving, Then project replaces the whole servers map', () => {
    writeRuntimeYaml(globalDir, [
      'version: 1',
      'mcp:',
      '  servers:',
      '    global-only:',
      '      command: g-srv',
    ]);
    writeRuntimeYaml(projectDir, [
      'version: 1',
      'mcp:',
      '  servers:',
      '    project-only:',
      '      command: p-srv',
    ]);
    const resolved = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
    // When both files carry `mcp`, the project's whole `mcp` replaces global's;
    // global `global-only` disappears unless project also defines it.
    expect(resolved?.mcp?.servers?.['project-only']).toMatchObject({ command: 'p-srv' });
    expect(resolved?.mcp?.servers?.['global-only']).toBeUndefined();
  });

  it('Given project mcp.targets but no global targets, When resolving, Then project targets survive', () => {
    writeRuntimeYaml(projectDir, [
      'version: 1',
      'mcp:',
      '  servers:',
      '    a:',
      '      command: x',
      '  targets:',
      '    personas:',
      '      rm:',
      '        servers:',
      '          - a',
    ]);
    const resolved = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
    expect(resolved?.mcp?.targets?.personas?.rm?.servers).toEqual(['a']);
  });

  it('Given both carry mcp.targets, When resolving, Then project targets replaces global targets (no deep merge)', () => {
    writeRuntimeYaml(globalDir, [
      'version: 1',
      'mcp:',
      '  servers:',
      '    a:',
      '      command: x',
      '    b:',
      '      command: y',
      '  targets:',
      '    personas:',
      '      rm:',
      '        servers:',
      '          - a',
    ]);
    writeRuntimeYaml(projectDir, [
      'version: 1',
      'mcp:',
      '  servers:',
      '    a:',
      '      command: x',
      '    b:',
      '      command: y',
      '  targets:',
      '    tags:',
      '      github:',
      '        servers:',
      '          - b',
    ]);
    const resolved = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
    // project's whole mcp replaces global's; project targets only contains tags, not personas.
    expect(resolved?.mcp?.targets?.tags?.github?.servers).toEqual(['b']);
    expect(resolved?.mcp?.targets?.personas).toBeUndefined();
  });

  it('Given project mcp missing but global mcp present, When resolving, Then global mcp survives', () => {
    writeRuntimeYaml(globalDir, [
      'version: 1',
      'mcp:',
      '  servers:',
      '    a:',
      '      command: x',
      '  defaults:',
      '    servers:',
      '      - a',
    ]);
    writeRuntimeYaml(projectDir, [
      'version: 1',
    ]);
    const resolved = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
    expect(resolved?.mcp?.servers?.a).toMatchObject({ command: 'x' });
    expect(resolved?.mcp?.defaults?.servers).toEqual(['a']);
  });

  it('Given both mcp and provider sections, When resolving, Then they are resolved independently', () => {
    writeRuntimeYaml(globalDir, [
      'version: 1',
      'provider:',
      '  defaults:',
      '    profile: g',
      '  profiles:',
      '    g:',
      '      provider: mock',
      '      model: g-model',
      'mcp:',
      '  servers:',
      '    a:',
      '      command: g-srv',
    ]);
    writeRuntimeYaml(projectDir, [
      'version: 1',
      'provider:',
      '  defaults:',
      '    profile: g',
      '  profiles:',
      '    g:',
      '      provider: codex',
      '      model: p-model',
      'mcp:',
      '  servers:',
      '    a:',
      '      command: p-srv',
    ]);
    const resolved = resolveRuntimeProviderFile({ globalConfigDir: globalDir, projectConfigDir: projectDir });
    expect(resolved?.provider?.profiles?.g?.model).toBe('p-model');
    expect(resolved?.mcp?.servers?.a).toMatchObject({ command: 'p-srv' });
  });
});
