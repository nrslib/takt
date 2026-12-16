import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Codex } from '@openai/codex-sdk';
import '../../src/infra/codex/codex-spawn-guard.js';
import { buildCodexSessionConfig } from '../../src/infra/codex/session-config.js';
import { prepareCodexPermissionResume } from '../../src/infra/codex/permission-resume.js';
import type { CodexCallOptions } from '../../src/infra/codex/types.js';

const executable = process.argv[2] ?? 'codex';
const version = spawnSync(executable, ['--version'], { encoding: 'utf8' });
assert.equal(version.status, 0, version.stderr);
const results: unknown[] = [];

for (const kind of ['sandbox', 'profile', 'default-profile', 'default-sandbox'] as const) {
  const root = await mkdtemp(join(tmpdir(), 'takt-codex-resume-probe-'));
  const cwd = join(root, 'workspace');
  const codexHome = join(root, 'codex');
  await mkdir(join(cwd, 'forbidden'), { recursive: true });
  await mkdir(codexHome);
  let command = '';
  let rounds = 0;
  let turnNumber = 0;
  const requests: unknown[] = [];
  const commandResults = new Map<number, string>();
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    if (request.method !== 'POST' || body.length === 0) { response.writeHead(404).end(); return; }
    const input = JSON.parse(body) as { tools?: { name?: string }[]; input?: { type?: string; call_id?: string; output?: unknown }[] };
    for (const entry of input.input ?? []) {
      if (entry.type === 'function_call_output' && entry.call_id === `call_probe_${turnNumber}` && typeof entry.output === 'string') {
        commandResults.set(turnNumber, entry.output);
      }
    }
    requests.push({ command, tools: input.tools?.map((entry) => entry.name),
      outputs: input.input?.filter((entry) => entry.type === 'function_call_output').map((entry) => entry.output) });
    const tool = input.tools?.some((entry) => entry.name === 'shell_command') ? 'shell_command' : 'exec_command';
    const item = rounds++ === 0
      ? { type: 'function_call', id: `fc_probe_${turnNumber}`, call_id: `call_probe_${turnNumber}`, name: tool,
          arguments: JSON.stringify(tool === 'shell_command' ? { command, workdir: cwd } : { cmd: command, workdir: cwd }) }
      : { type: 'message', id: `msg_probe_${turnNumber}`, role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id: `resp_${turnNumber}_${rounds}` } },
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: `resp_${turnNumber}_${rounds}`, status: 'completed', output: [item],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } } } },
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    assert(address !== null && typeof address !== 'string');
    await writeFile(join(codexHome, 'config.toml'), [
      'model="probe"', 'model_provider="probe"',
      `[model_providers.probe]`, 'name="probe"', `base_url="http://127.0.0.1:${address.port}"`,
      'wire_api="responses"', 'requires_openai_auth=false',
      '[features]', 'plugins=false', 'shell_snapshot=false',
      '',
    ].join('\n'));
    await writeFile(join(codexHome, 'automation.config.toml'), (kind === 'sandbox' || kind === 'default-sandbox')
      ? 'sandbox_mode="workspace-write"\n'
      : ['default_permissions="limited-writer"', '[permissions.limited-writer]', 'extends=":workspace"',
          '[permissions.limited-writer.filesystem]', `${JSON.stringify(join(cwd, 'forbidden'))}="read"`,
          '[permissions.limited-writer.network]', 'enabled=false', ''].join('\n'));
    if (kind === 'default-profile' || kind === 'default-sandbox') {
      const base = await readFile(join(codexHome, 'config.toml'), 'utf8');
      const [selection, ...definition] = (await readFile(join(codexHome, 'automation.config.toml'), 'utf8')).split('\n');
      await writeFile(join(codexHome, 'config.toml'), selection + '\n' + base + '\n' + definition.join('\n'));
    }
    const environment = { PATH: process.env.PATH ?? '', HOME: root, USERPROFILE: root, CODEX_HOME: codexHome,
      XDG_CONFIG_HOME: root, TMPDIR: tmpdir(), DISABLE_TELEMETRY: '1' };
    let sessionId: string | undefined;
    const observedIds: string[] = [];
    const turnIds: string[] = [];
    const exits: Array<number | undefined> = [];
    const toolResults: unknown[] = [];
    const observations: unknown[] = [];
    let originalPermissions: unknown;
    const permissionPath = join(codexHome, kind.startsWith('default-') ? 'config.toml' : 'automation.config.toml');
    const initialConfig = await readFile(permissionPath, 'utf8');
    const operations = ['initial', 'report', 'resume', ...(kind === 'profile' ? ['forbidden'] : []),
      'reader', 'writer-restored', kind.endsWith('sandbox') ? 'sandbox-removed' : 'reader-again'] as const;
    for (const operation of operations) {
      const phase = operation === 'report' ? 2 : 1;
      turnNumber++;
      rounds = 0;
      if (operation === 'reader') {
        await writeFile(permissionPath, kind.endsWith('sandbox')
          ? initialConfig.replace('sandbox_mode="workspace-write"', 'sandbox_mode="read-only"')
          : initialConfig.replace('default_permissions="limited-writer"', 'default_permissions="reader"') + '\n[permissions.reader]\nextends=":read-only"\n');
      }
      if (operation === 'writer-restored') await writeFile(permissionPath, initialConfig);
      if (operation === 'sandbox-removed' || operation === 'reader-again') await writeFile(permissionPath, kind.endsWith('sandbox')
        ? initialConfig.replace(/^sandbox_mode=.*\n/m, '')
        : initialConfig.replace('default_permissions="limited-writer"', 'default_permissions="reader"') + '\n[permissions.reader]\nextends=":read-only"\n');
      command = operation === 'initial' ? 'printf initial > writable.txt'
        : operation === 'report' ? 'printf report > report-blocked.txt'
          : operation === 'forbidden' ? 'printf denied > forbidden/blocked.txt'
            : 'printf resumed > writable.txt';
      const options: CodexCallOptions = { cwd, executionPhase: phase, sessionId, permissionControl: 'codex',
        ...(kind.startsWith('default-') ? {} : { configProfile: 'automation' }), ...(kind === 'profile' ? { readonlyPermissionBase: 'limited-writer' } : {}),
        childProcessEnv: environment };
      const originalEnvironment = process.env;
      let config: ReturnType<typeof buildCodexSessionConfig>;
      try {
        process.env = { ...environment };
        config = buildCodexSessionConfig(options);
      } finally { process.env = originalEnvironment; }
      const restored = await prepareCodexPermissionResume({ ...options, codexPathOverride: executable }, config.env, config.config, config.configOverrides, undefined);
      const sdk = new Codex({ codexPathOverride: executable, env: config.env, config: config.config,
        configOverrides: [...config.configOverrides, ...(restored?.configOverrides ?? []), 'allow_login_shell=false'] });
      const threadOptions = { workingDirectory: cwd, skipGitRepoCheck: true,
        ...config.permissionThreadOptions, ...restored?.threadOptions };
      const thread = sessionId === undefined ? sdk.startThread(threadOptions) : sdk.resumeThread(sessionId, threadOptions);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25_000);
      try {
        let completed = false;
        const stream = await thread.runStreamed('Execute the supplied probe command once.', { signal: controller.signal });
        for await (const event of stream.events) {
          if (event.type === 'thread.started') {
            sessionId = event.thread_id;
            observedIds.push(sessionId);
          }
          if (event.type === 'turn.failed') throw new Error(event.error.message);
          if (event.type === 'turn.completed') completed = true;
          if (event.type === 'item.completed' && event.item.type === 'command_execution') {
            toolResults.push({ phase, ...event.item });
          }
        }
        assert(completed, JSON.stringify({ phase, rounds, toolResults }));
        const output = commandResults.get(turnNumber);
        assert(output !== undefined, JSON.stringify({ phase, requests, toolResults }));
        const exit = /^Process exited with code (\d+)$/m.exec(output);
        assert(exit !== null, output);
        exits.push(Number(exit[1]));
        assert(thread.id !== null);
        turnIds.push(thread.id);
      } finally { clearTimeout(timer); }
      const content = await readFile(join(cwd, 'writable.txt'), 'utf8');
      const writeAllowed = operation === 'initial' || operation === 'resume' || operation === 'writer-restored';
      const observation = { operation, phase, sessionId: thread.id, command, exitCode: exits.at(-1), content };
      observations.push(observation);
      assert.equal(exits.at(-1) === 0, writeAllowed, JSON.stringify(observation));
      assert.equal(content, operation === 'initial' || operation === 'report' ? 'initial' : 'resumed', JSON.stringify(observation));
      assert(!(await readdir(cwd)).includes('report-blocked.txt'), JSON.stringify(observation));
      if (kind === 'profile') assert(!(await readdir(join(cwd, 'forbidden'))).includes('blocked.txt'), JSON.stringify(observation));
      const sessionFiles = await readdir(join(codexHome, 'sessions'), { recursive: true });
      const rollout = sessionFiles.find((name) => name.endsWith(`-${thread.id}.jsonl`));
      assert(rollout !== undefined);
      const contexts = (await readFile(join(codexHome, 'sessions', rollout), 'utf8')).trim().split('\n')
        .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> })
        .filter((record) => record.type === 'turn_context');
      const context = contexts.at(-1)?.payload;
      assert(context !== undefined);
      const permissions = { profile: context.permission_profile, active: context.active_permission_profile };
      if (operation === 'initial') originalPermissions = permissions;
      if (operation === 'resume') assert.deepEqual(permissions, originalPermissions);
    }
    assert(observedIds.length > 0);
    assert.equal(new Set(observedIds).size, 1);
    assert.equal(turnIds.length, operations.length);
    assert.equal(new Set(turnIds).size, 1);
    let content: string;
    try { content = await readFile(join(cwd, 'writable.txt'), 'utf8'); }
    catch (error) { throw new Error(JSON.stringify({ toolResults }), { cause: error }); }
    assert.equal(content, 'resumed', JSON.stringify({ toolResults }));
    assert(!(await readdir(cwd)).includes('report-blocked.txt'));
    if (kind === 'profile') assert(!(await readdir(join(cwd, 'forbidden'))).includes('blocked.txt'));
    assert.equal(exits.length, operations.length, JSON.stringify({ toolResults, requests }));
    results.push({ kind, sessionIds: turnIds, sameSession: true, writeRestored: true, reportWriteDenied: true, effectivePermissionsPreserved: true,
      ...(kind === 'profile' ? { profileRestrictionPreserved: true } : {}), commandExitCodes: exits, observations });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}
process.stdout.write(JSON.stringify({ version: version.stdout.trim(), results }, null, 2) + '\n');
