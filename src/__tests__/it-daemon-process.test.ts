import { AsyncLocalStorage } from 'node:async_hooks';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs/promises';
import { Client } from './helpers/conversation-ipc-client.js';
import { snapshotItemKey } from '../features/manager/snapshotChanges.js';
import type { SnapshotItem } from '../features/manager/conversationPort.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { access, appendFile, cp, mkdir, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { readDaemonOwner, readDaemonStartupDeadline, isDaemonOwnerRunning, writeDaemonOwner } from '../infra/daemon/owner.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { readDaemonIpcState } from '../infra/daemon/ipcEndpoint.js';
import { connectConversationIpc, isConversationIpcReady } from '../features/daemon/conversationReadiness.js';
import { encodeConversationFrame } from '../features/daemon/conversationFrames.js';
import { packageVersion } from '../shared/package-info.js';
import { expectDaemonSurvivesIdle, managerDaemonFixture, submitManagerText, waitForManager } from './helpers/manager-daemon-tui.js';
import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { EpicStore } from '../infra/epics/store.js';
import { getEpic } from '../infra/epics/index.js';
import { applyEpicVerificationResult, beginEpicVerification, finishEpic, reviseEpic } from '../infra/epics/state.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { EventRecordSchema } from '../infra/daemon/eventRecord.js';
import type { AcceptedEvent } from '../core/daemon/events.js';
import { EpicSchema } from '../infra/epics/schema.js';
import { completedEpicGoal, epicRecord, verificationResultFor, verificationRunId, verificationStartedAt } from './helpers/epic-fixtures.js';
import { captureOwnedChild, terminateOwnedProcess } from './helpers/owned-process.js';
import { UPDATE_NOTIFIER_DISABLED_ARG } from '../shared/utils/updateNotifierProcess.js';
import { conversationId } from '../infra/conversations/identity.js';
import { registerFixtureGoal } from './helpers/registered-goal.js';
import { TaskRunner } from '../infra/task/runner.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { directorConversationRecord } from './helpers/conversation-fixtures.js';

const lifecycle = await import(pathToFileURL(join(process.cwd(), 'dist/features/daemon/lifecycle.js')).href) as typeof import('../features/daemon/lifecycle.js');
const webUi = await import(pathToFileURL(join(process.cwd(), 'dist/features/web-ui/index.js')).href) as typeof import('../features/web-ui/index.js');
const io = () => ({ signal: new AbortController().signal, timeoutMs: 5000 });
afterEach(async () => { await lifecycle.stopDaemon(); });

async function directorApi(origin: string) {
  const { token } = await (await fetch(`${origin}/api/session`)).json() as { token: string };
  return (path: string, command?: object) => fetch(`${origin}/api/director/${path}`, {
    headers: { 'X-TAKT-Web-Token': token, 'Content-Type': 'application/json' },
    ...(command === undefined ? {} : { method: 'POST', body: JSON.stringify(command) }),
  });
}

it('starts one independent resident daemon on the first Director requests and keeps it running after Web UI stops', async () => {
  const directory = getGlobalConfigDir();
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
  const web = await webUi.startWebUi({ port: 0 });
  try {
    expect(await readDaemonOwner(directory)).toBeUndefined();
    const api = await directorApi(web.origin);
    const [state, workers] = await Promise.all([api('state?target=director'), api('workers')]);
    expect(state.status, await state.clone().text()).toBe(200);
    expect(workers.status, await workers.clone().text()).toBe(200);
    const owner = await readDaemonOwner(directory);
    expect(owner).toMatchObject({ resident: true, cliPath: lifecycle.daemonEntryPath() });
    expect((await readdir(join(directory, 'logs'))).filter((name) => /^daemon-start-.+\.log$/u.test(name))).toHaveLength(1);

    await expect(webUi.stopWebUi()).resolves.toMatchObject({ disposition: 'stopped' });
    expect(await readDaemonOwner(directory)).toEqual(owner);
    expect(await isConversationIpcReady(directory, owner!)).toBe(true);
    await expectDaemonSurvivesIdle(directory, owner!);
  } finally {
    if (web.server.listening) await webUi.stopWebUi();
  }
});

it('attaches Director Web to a daemon from another installation without replacing it', async () => {
  const directory = getGlobalConfigDir();
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
  const installation = join(directory, 'daemon-installation');
  await mkdir(installation);
  await cp(join(process.cwd(), 'dist'), join(installation, 'dist'), { recursive: true });
  await cp(join(process.cwd(), 'package.json'), join(installation, 'package.json'));
  for (const asset of ['node_modules', 'builtins']) {
    await symlink(join(process.cwd(), asset), join(installation, asset), 'junction');
  }
  const cliPath = join(installation, 'dist/app/daemon/index.js');
  // The direct IPC channel can request self-termination even when the OS identity probe fails.
  const disconnectHandler = 'const stop = () => process.kill(process.pid, "SIGTERM"); if (process.connected) process.once("disconnect", stop); else stop();';
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(disconnectHandler)}`, cliPath], {
    cwd: directory, env: { ...process.env, TAKT_CONFIG_DIR: directory, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const closed = new Promise<Error | undefined>((resolve) => {
    child.once('error', resolve);
    child.once('close', () => resolve(undefined));
  });
  let owned: Awaited<ReturnType<typeof captureOwnedChild>>;
  let attached: Client | undefined;
  try {
    owned = await captureOwnedChild(child);
    const { owner, socket } = await vi.waitFor(async () => {
      const owner = await readDaemonOwner(directory);
      if (owner === undefined || owner.pid !== child.pid) throw new Error(`Waiting for the alternate daemon: ${output}`);
      const socket = await connectConversationIpc(directory, owner);
      if (socket === undefined) throw new Error('Waiting for authenticated daemon IPC');
      return { owner, socket };
    }, { timeout: 30_000 });
    attached = new Client(socket);
    const conversation = await createTuiConversationPort(directory, { async deliver() { return { kind: 'delivered' }; } }).resolve({ kind: 'daemon' });
    const opened = (await attached.request('open', conversation)).result!;
    await attached.items(opened.read.transferId);
    expect(owner.resident).not.toBe(true);
    expect(await realpath(owner.cliPath)).toBe(await realpath(cliPath));
    expect(await realpath(owner.cliPath)).not.toBe(await realpath(lifecycle.daemonEntryPath()));

    const web = await webUi.startWebUi({ port: 0 });
    try {
      const api = await directorApi(web.origin);
      const state = await api('state?target=director');
      expect(state.status, await state.clone().text()).toBe(200);
      const delivery = await api('commands', { kind: 'message', target: 'director', text: 'Check the independent connection' });
      expect(delivery.status, await delivery.clone().text()).toBe(202);
      await expect(webUi.stopWebUi()).resolves.toMatchObject({ disposition: 'stopped' });
      expect(await readDaemonOwner(directory)).toEqual(owner);
      const refreshed = (await attached.request('snapshot', { attachmentId: opened.attachmentId })).result!;
      expect(await attached.items(refreshed.read.transferId)).toContainEqual(expect.objectContaining({ kind: 'state' }));
    } finally {
      if (web.server.listening) await webUi.stopWebUi();
    }
  } finally {
    attached?.socket.destroy();
    if (owned !== undefined) await terminateOwnedProcess(owned, () => child.exitCode !== null || child.signalCode !== null);
    else if (child.connected) child.disconnect();
    const error = await closed;
    if (error !== undefined) throw error;
  }
});

it.each([true, false].flatMap((ambient) => [false, true].map((assigned) => ({ ambient, assigned }))))(
  'keeps unassigned manager authentication after MCP auto-start (ambient=$ambient, assigned=$assigned)', async ({ ambient, assigned }) => {
    const fixture = managerDaemonFixture('en', ['Authentication checked']);
    fixture.release();
    const built = (path: string) => pathToFileURL(join(process.cwd(), 'dist', path)).href;
    const bin = join(fixture.directory, 'bin');
    const observations = join(fixture.directory, 'github-accounts.jsonl');
    const preload = join(fixture.directory, 'observe.mjs');
    const baseAccount = ambient ? 'base-token-account' : 'base-keyring-account';
    const git = (args: string[], input?: string) => execFileSync('git', args, {
      cwd: fixture.repository, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    let connection: Awaited<ReturnType<typeof import('../features/manager/managerMcp.js').connectManagerMcp>> | undefined;
    let scope: import('../features/daemonTurn/toolScope.js').TurnToolScope | undefined;
    const controller = new AbortController();
    try {
      await mkdir(bin);
      await writeFile(observations, '');
      await writeFile(join(bin, 'gh'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'token') {
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) process.exit(90);
  process.stdout.write('fixture-account-a-value');
} else {
  const account = process.env.GH_TOKEN === 'fixture-account-a-value' ? 'account-a'
    : process.env.GH_TOKEN === 'fixture-base-value' ? 'base-token-account' : 'base-keyring-account';
  const { appendFileSync } = require('node:fs');
  appendFileSync(${JSON.stringify(observations)}, JSON.stringify({ command: args.slice(0, 2), account, pid: process.pid }) + '\\n');
  if (args[0] === 'api') process.stdout.write(account);
  else if (args[0] === 'pr' && args[1] === 'list') process.stdout.write('[]');
  else if (args[0] === 'pr' && args[1] === 'create') process.stdout.write('https://github.com/owner/repo/pull/9');
  else if (args[0] !== 'auth') process.exit(91);
}
`, { mode: 0o700 });
      await appendFile(preload, `
import { execFileSync } from 'node:child_process';
import { buildChildProcessEnv } from ${JSON.stringify(built('shared/utils/child-process-env.js'))};
const observedSetup = MockProvider.prototype.setup;
MockProvider.prototype.setup = function(config) {
  const agent = observedSetup.call(this, config);
  return { ...agent, call: async (...args) => {
    if (config.name === 'manager' && args[0].includes('Check authentication')) {
      const account = execFileSync('gh', ['api', 'user', '--jq', '.login'], { env: buildChildProcessEnv(), encoding: 'utf8' });
      record({ event: 'github_account', account, parentPid: process.ppid });
    }
    return agent.call(...args);
  } };
};
`);
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
      vi.stubEnv('HOME', join(fixture.directory, 'home'));
      vi.stubEnv('GH_CONFIG_DIR', join(fixture.directory, 'gh'));
      vi.stubEnv('GH_TOKEN', ambient ? 'fixture-base-value' : undefined);
      vi.stubEnv('GITHUB_TOKEN', undefined);
      vi.stubEnv('NODE_OPTIONS', `--import=${pathToFileURL(preload).href}`);
      vi.stubEnv('TAKT_MOCK_SCENARIO', join(fixture.directory, 'scenario.json'));
      await mkdir(join(fixture.repository, '.takt'));
      await writeFile(join(fixture.repository, '.takt', 'config.yaml'), 'provider: mock\nvcs_provider: github\nbranch_name_strategy: romaji\nmanager:\n  main_merge: approve\n  auto_run: true\n');
      const remote = join(fixture.directory, 'origin.git');
      git(['init', '--bare', '--quiet', remote]);
      git(['remote', 'add', 'origin', remote]);
      git(['push', 'origin', 'main']);
      const goal = await registerFixtureGoal(fixture.repository);
      const blob = git(['hash-object', '-w', '--stdin'], 'Result\n');
      const tree = git(['mktree'], `100644 blob ${blob}\tresult.txt\n`);
      const sha = git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit-tree', tree,
        '-p', git(['rev-parse', 'main']), '-m', 'Result']);
      git(['update-ref', `refs/heads/${goal.branch}`, sha]);
      new TaskRunner(fixture.repository).addTask('Pending work', { goal_id: goal.id, workflow: 'default', slug: 'pending-work' });
      const id = conversationId({ kind: 'repository', repositoryDirectory: fixture.repository });
      await writeFile(join(fixture.directory, 'config.yaml'), `provider: mock\nlanguage: en\nmanager:\n  auto_run: true\ndaemon:\n  builtin_worker:\n    concurrency: 0\n${assigned ? `  manager_github_accounts:\n    ${id}: account-a\n` : ''}`);
      expect(await readDaemonOwner(fixture.directory)).toBeUndefined();
      const { connectManagerMcp } = await import(built('features/manager/managerMcp.js')) as typeof import('../features/manager/managerMcp.js');
      const { TurnToolScope } = await import(built('features/daemonTurn/toolScope.js')) as typeof import('../features/daemonTurn/toolScope.js');
      scope = new TurnToolScope();
      scope.begin(controller.signal);
      connection = await connectManagerMcp(fixture.repository, { kind: 'repository', repositoryDirectory: fixture.repository }, undefined, { turnScope: scope });
      const result = await connection.client.callTool({ name: 'takt_complete_goal', arguments: {
        cwd: fixture.repository, goalId: goal.id, expectedSha: sha, summary: 'Result', humanChecks: 'Inspect result.txt',
      } });
      expect(result.isError, firstTextContent(result.content)).not.toBe(true);
      const owner = (await readDaemonOwner(fixture.directory))!;
      expect(owner).toBeDefined();
      const other = fixture.createRepository(join(fixture.directory, 'team-b', 'repository'));
      const tui = await fixture.start(other, undefined);
      await waitForManager(tui, 'Discuss your goal');
      await submitManagerText(tui, 'Check authentication');
      await waitForManager(tui, 'Authentication checked');
      const records = (await readFile(observations, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { command: string[]; account: string });
      expect(records.filter(({ command }) => command.join(' ') === 'pr create').map(({ account }) => account))
        .toEqual([assigned ? 'account-a' : baseAccount]);
      const providerRecords = (await readFile(join(fixture.directory, 'observations.jsonl'), 'utf8')).trim().split('\n')
        .map((line) => JSON.parse(line) as { event: string; account?: string; parentPid?: number });
      expect(providerRecords.filter(({ event }) => event === 'github_account')).toEqual([
        expect.objectContaining({ account: baseAccount, parentPid: owner.pid }),
      ]);
      expect(await readDaemonOwner(fixture.directory)).toEqual(owner);
      await tui.exit();
    } finally {
      controller.abort();
      await scope?.end();
      await connection?.dispose();
      await fixture.cleanup();
      vi.unstubAllEnvs();
    }
  },
);

async function daemonStartupLog(directory: string, pid: number): Promise<string> {
  const root = join(directory, 'daemon-logs');
  const records = await Promise.all((await readdir(root)).filter((name) => name.endsWith('.json'))
    .map(async (name) => JSON.parse(await readFile(join(root, name), 'utf8')) as { level: string; message: string }));
  const startup = records.find((record) => record.level === 'info' && record.message.startsWith(`Daemon started (${pid})`));
  expect(startup).toBeDefined();
  return startup!.message;
}

async function connectWorkerFromCli(directory: string, port: number, token: string): Promise<void> {
  const workerHome = join(directory, `worker-${randomUUID()}`);
  await mkdir(workerHome);
  const child = spawn(process.execPath, [join(process.cwd(), 'dist/app/cli/index.js'), UPDATE_NOTIFIER_DISABLED_ARG,
    'worker', '--url', `http://127.0.0.1:${port}`, '--token', token], {
    cwd: workerHome, env: { ...process.env, HOME: workerHome, TAKT_CONFIG_DIR: join(workerHome, '.takt'), NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const closed = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', () => resolve()); });
  const owned = await captureOwnedChild(child);
  try {
    await vi.waitFor(() => {
      expect(child.exitCode ?? child.signalCode, output).toBeNull();
      expect(output).toMatch(/Worker w1 connected/);
    }, { timeout: 15_000 });
  } finally {
    if (owned !== undefined) await terminateOwnedProcess(owned, () => child.exitCode !== null || child.signalCode !== null);
    await closed;
  }
}

it.each(['manual', 'automatic'] as const)('connects a worker using the logged port after %s daemon startup with port 0 and a fixed port', async (mode) => {
  const fixture = managerDaemonFixture('en');
  let retained: import('node:net').Socket | undefined;
  try {
    const registered = await fixture.runCli(['worker', 'add', 'w1', '--concurrency', '1']);
    expect(registered.code).toBe(0);
    const token = registered.output.trim();
    let selectedPort = 0;
    for (const fixed of [false, true]) {
      await writeFile(join(fixture.directory, 'config.yaml'), `provider: mock\nlanguage: en\nmanager:\n  auto_run: false\ndaemon:\n  remote_worker:\n    host: 127.0.0.1\n    port: ${selectedPort}\n`);
      const owner = mode === 'manual' ? await fixture.startDaemon(true) : await (async () => {
        retained = await lifecycle.ensureDaemon({ retainConnection: true });
        return (await readDaemonOwner(fixture.directory))!;
      })();
      await vi.waitFor(async () => {
        const message = await daemonStartupLog(fixture.directory, owner.pid);
        const match = /worker port: (\d+)/.exec(message);
        expect(match).not.toBeNull();
        const port = Number(match![1]);
        expect(port).toBeGreaterThan(0);
        expect(port).toBeLessThanOrEqual(65535);
        if (fixed) expect(port).toBe(selectedPort);
      }, { timeout: 5000 });
      const message = await daemonStartupLog(fixture.directory, owner.pid);
      selectedPort = Number(/worker port: (\d+)/.exec(message)![1]);
      expect(message.includes(token)).toBe(false);
      await connectWorkerFromCli(fixture.directory, selectedPort, token);
      retained?.destroy(); retained = undefined;
      expect((await fixture.runCli(['daemon', 'stop'])).code).toBe(0);
    }
  } finally { retained?.destroy(); await fixture.cleanup(); }
});

it('prints a description of --resident in the real daemon CLI help', async () => {
  const fixture = managerDaemonFixture('en');
  try {
    const result = await fixture.runCli(['daemon', '--help']);
    expect(result.code).toBe(0);
    expect(result.output).toMatch(/--resident\s+\S[^\n]*(?:running|alive|idle|常駐|自動終了)/iu);
  } finally { await fixture.cleanup(); }
});

it.each(['stop command', 'SIGTERM'] as const)('keeps an idle resident daemon alive and shuts it down with %s', async (instruction) => {
  const fixture = managerDaemonFixture('en');
  try {
    const owner = await fixture.startDaemon(true);
    expect(owner).toMatchObject({ resident: true });
    await expectDaemonSurvivesIdle(fixture.directory, owner);
    if (instruction === 'stop command') {
      expect((await fixture.runCli(['daemon', 'stop'])).code).toBe(0);
    } else process.kill(owner.pid, 'SIGTERM');

    await vi.waitFor(async () => {
      expect(await isDaemonOwnerRunning(owner, io())).toBe(false);
      expect(await readDaemonOwner(fixture.directory)).toBeUndefined();
      expect(await readDaemonIpcState(fixture.directory)).toBeUndefined();
    }, { timeout: 30000 });
  } finally { await fixture.cleanup(); }
});

it.each([{ version: 'old-version' }, { cliPath: '/old/cli.js' }])('exits a mismatching manager with update instructions and preserves the resident daemon: %j', async (difference) => {
  const fixture = managerDaemonFixture('en');
  try {
    const owner = await fixture.startDaemon(true);
    const recorded = { ...owner, ...difference };
    // 実際の daemon を置き換えず、起動元が読む記録にだけ不一致を作る。
    await writeDaemonOwner(fixture.directory, recorded);

    const result = await fixture.runCli(['manager']);

    expect(result.code).toBe(1);
    expect(result.output).toMatch(/resident/iu);
    expect(result.output).toContain(difference.version ?? difference.cliPath);
    expect(result.output).toContain('takt daemon stop');
    expect(result.output).toContain('takt daemon --resident');
    expect(result.output.indexOf('takt daemon stop')).toBeLessThan(result.output.indexOf('takt daemon --resident'));
    await expectDaemonSurvivesIdle(fixture.directory, recorded);
    expect((await readDaemonIpcState(fixture.directory))?.owner).toEqual(owner);
    expect(await isConversationIpcReady(fixture.directory, owner)).toBe(true);
  } finally { await fixture.cleanup(); }
});

it('automatically stops a manually started daemon without --resident when there is no work', async () => {
  const fixture = managerDaemonFixture('en');
  try {
    const owner = await fixture.startDaemon(false);
    await vi.waitFor(async () => {
      expect(await isDaemonOwnerRunning(owner, io())).toBe(false);
      expect(await readDaemonOwner(fixture.directory)).toBeUndefined();
      expect(await readDaemonIpcState(fixture.directory)).toBeUndefined();
    }, { timeout: 10000 });
  } finally { await fixture.cleanup(); }
});

it.each([true, false])('preserves the running daemon and TUI after duplicate startup with resident=%s', async (resident) => {
  const fixture = managerDaemonFixture('en', ['The existing daemon still responds']);
  fixture.release();
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, 'Discuss your goal');
    const owner = (await readDaemonOwner(fixture.directory))!;
    expect(owner).toBeDefined();
    expect(owner.resident).not.toBe(true);
    const ipc = await readDaemonIpcState(fixture.directory);
    expect(ipc?.owner).toEqual(owner);

    const result = await fixture.runCli(['daemon', ...(resident ? ['--resident'] : [])]);

    if (resident) {
      expect(result.code).not.toBeNull();
      expect(result.code).not.toBe(0);
      expect(result.output).toMatch(/already running/iu);
      expect(result.output).toContain('takt daemon stop');
      expect(result.output).toContain('takt daemon --resident');
      expect(result.output.indexOf('takt daemon stop')).toBeLessThan(result.output.indexOf('takt daemon --resident'));
    } else expect(result.code).toBe(0);
    expect(await readDaemonOwner(fixture.directory)).toEqual(owner);
    expect(await isDaemonOwnerRunning(owner, io())).toBe(true);
    expect(await readDaemonIpcState(fixture.directory)).toEqual(ipc);
    await submitManagerText(tui, 'Continue using this daemon after the duplicate startup');
    await waitForManager(tui, 'The existing daemon still responds');
    await vi.waitFor(async () => expect(await fixture.state()).toMatchObject({ proposals: [], running: null, turn: null }), { timeout: 30000 });
    expect(await readDaemonOwner(fixture.directory)).toEqual(owner);

    await tui.exit();

    await vi.waitFor(async () => {
      expect(await isDaemonOwnerRunning(owner, io())).toBe(false);
      expect(await readDaemonOwner(fixture.directory)).toBeUndefined();
      expect(await readDaemonIpcState(fixture.directory)).toBeUndefined();
    }, { timeout: 10000 });
  } finally { await fixture.cleanup(); }
});

it('starts the dedicated daemon entry, confirms authenticated IPC, reuses the owner and stops it', async () => {
  await lifecycle.ensureDaemon();
  const directory = getGlobalConfigDir();
  const owner = (await readDaemonOwner(directory))!;
  expect(owner).toMatchObject({ version: packageVersion, cliPath: lifecycle.daemonEntryPath() });
  expect(owner.pid).not.toBe(process.pid);
  expect(await isDaemonOwnerRunning(owner, io())).toBe(true);
  expect(await isConversationIpcReady(directory, owner)).toBe(true);
  await vi.waitFor(async () => expect(await daemonStartupLog(directory, owner.pid)).not.toMatch(/worker port:/), { timeout: 5000 });
  await lifecycle.ensureDaemon();
  expect(await readDaemonOwner(directory)).toEqual(owner);
  await lifecycle.stopDaemon();
  expect(await readDaemonOwner(directory)).toBeUndefined();
  expect(await readDaemonIpcState(directory)).toBeUndefined();
  expect(await isDaemonOwnerRunning(owner, io())).toBe(false);
});

it.each([
  { mode: 'managed', holdMs: 0 }, { mode: 'managed', holdMs: 6_000 },
  { mode: 'resident', holdMs: 0 }, { mode: 'resident', holdMs: 6_000 },
] as const)('returns an authenticated $mode connection after holding the owner lock for $holdMs ms', async ({ mode, holdMs }) => {
  const directory = getGlobalConfigDir();
  const release = await new FileAsyncLock().acquire(join(directory, 'daemon.json.lock'), io());
  const starting = mode === 'managed' ? lifecycle.ensureDaemon({ retainConnection: true })
    : lifecycle.connectOrStartIndependentDaemon(directory);
  void starting.catch(() => {});
  try {
    if (holdMs > 0) {
      await vi.waitFor(async () => {
        expect((await readdir(join(directory, 'logs'))).some((name) => name.startsWith('daemon-start-'))).toBe(true);
      });
      await new Promise<void>((resolve) => setTimeout(resolve, holdMs));
      expect(await readDaemonOwner(directory)).toBeUndefined();
    }
  } finally { await release(); }
  const socket = await starting;
  try {
    const owner = (await readDaemonOwner(directory))!;
    expect(owner.resident === true).toBe(mode === 'resident');
    const selected = await createTuiConversationPort(directory, { async deliver() { return { kind: 'delivered' }; } }).resolve({ kind: 'daemon' });
    const client = new Client(socket);
    const opened = (await client.request('open', selected)).result!;
    expect(await client.items(opened.read.transferId)).toContainEqual(expect.objectContaining({ kind: 'state' }));
  } finally { socket.destroy(); }
}, 20_000);

async function daemonOwnerAttempts(directory: string): Promise<string[]> {
  const logs = await readdir(join(directory, 'daemon-logs'));
  const messages = await Promise.all(logs.filter((name) => name.endsWith('.json')).map(async (name) =>
    (JSON.parse(await readFile(join(directory, 'daemon-logs', name), 'utf8')) as { message: string }).message));
  return messages.flatMap((message) => {
    const attempt = /owner-register (attempt=\d outcome=\w+) lockWaitMs=\d+ writeMs=\d+/u.exec(message)?.[1];
    return attempt === undefined ? [] : [attempt];
  }).sort();
}

it('retries the real owner lock for both daemon entrypoints and stops after all three attempts expire', async () => {
  const root = getGlobalConfigDir();
  const cases = (['managed', 'resident'] as const).flatMap((mode) => [false, true].map((exhausted) => ({
    mode, exhausted, directory: join(root, `${mode}-${exhausted ? 'exhausted' : 'third-attempt'}`),
  })));

  const results = await Promise.allSettled(cases.map(async ({ mode, exhausted, directory }) => {
    let release: (() => Promise<void>) | undefined = await new FileAsyncLock().acquire(join(directory, 'daemon.json.lock'), io());
    let socket: import('node:net').Socket | undefined;
    try {
      await writeFile(join(directory, 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
      const start = mode === 'managed' ? lifecycle.ensureDaemon({ retainConnection: true, configDirectory: directory })
        : lifecycle.connectOrStartIndependentDaemon(directory);
      const outcome = start.then((connected) => ({ socket: connected }), (error: unknown) => ({ error }));
      if (exhausted) {
        const result = await outcome;
        if ('socket' in result) socket = result.socket;
        expect(result).toEqual({ error: expect.any(Error) });
        expect(await readDaemonOwner(directory)).toBeUndefined();
        expect(await readDaemonIpcState(directory)).toBeUndefined();
        await expect(access(join(directory, 'daemon-startup.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        const logs = (await readdir(join(directory, 'logs'))).filter((name) => name.startsWith('daemon-start-'));
        expect(logs).toHaveLength(1);
        expect(await readFile(join(directory, 'logs', logs[0]!), 'utf8')).toContain('I/O deadline exceeded');
      } else {
        await vi.waitFor(async () => {
          expect(await daemonOwnerAttempts(directory)).toContain('attempt=2 outcome=retry');
        }, { timeout: 90_000, interval: 250 });
        expect(await readDaemonOwner(directory)).toBeUndefined();
        await release();
        release = undefined;
        socket = await start;
        const owner = await readDaemonOwner(directory);
        expect(owner).toBeDefined();
        expect(owner?.resident === true).toBe(mode === 'resident');
        expect(await readDaemonIpcState(directory)).toMatchObject({ owner });
        expect((await readdir(join(directory, 'logs'))).filter((name) => name.startsWith('daemon-start-'))).toHaveLength(1);
      }

      await vi.waitFor(async () => {
        expect(await daemonOwnerAttempts(directory)).toEqual([
          'attempt=1 outcome=retry', 'attempt=2 outcome=retry', `attempt=3 outcome=${exhausted ? 'exhausted' : 'saved'}`,
        ]);
      });
    } finally {
      socket?.destroy();
      await release?.();
    }
  }));

  try {
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  } finally {
    try {
      for (const { directory } of cases) {
        vi.stubEnv('TAKT_CONFIG_DIR', directory);
        await lifecycle.stopDaemon();
      }
    } finally { vi.stubEnv('TAKT_CONFIG_DIR', root); }
  }
}, 120_000);

it.each(['managed', 'resident'] as const)('lets a second caller join the $mode daemon while the startup marker is active', async (mode) => {
  const directory = await realpath(getGlobalConfigDir());
  const lock = new FileAsyncLock();
  let releaseEvents: (() => Promise<void>) | undefined = await lock.acquire(join(directory, 'daemon-events', '.lock'), io());
  const requests: Promise<import('node:net').Socket>[] = [];
  const managed = () => lifecycle.ensureDaemon({ retainConnection: true });
  const resident = () => lifecycle.connectOrStartIndependentDaemon(directory);
  const completed = vi.fn();
  const observe = (request: Promise<import('node:net').Socket>) => {
    requests.push(request);
    void request.then(completed, completed);
  };
  try {
    const releaseOwner = await lock.acquire(join(directory, 'daemon.json.lock'), io());
    try {
      observe((mode === 'managed' ? managed : resident)());
      await vi.waitFor(async () => expect((await readdir(join(directory, 'logs')))
        .filter((name) => name.startsWith('daemon-start-'))).toHaveLength(1));
      expect(await readDaemonOwner(directory)).toBeUndefined();
      expect(completed).not.toHaveBeenCalled();
    } finally { await releaseOwner(); }

    const owner = await vi.waitFor(async () => {
      const value = await readDaemonOwner(directory);
      if (value === undefined) throw new Error('Waiting for the daemon to register its owner');
      await access(join(directory, 'conversations', `${conversationId({ kind: 'daemon' })}.json`));
      return value;
    }, { timeout: 5_000 });
    expect(owner.resident === true).toBe(mode === 'resident');
    expect(await readDaemonStartupDeadline(directory, owner)).toBeGreaterThan(Date.now());
    expect(await readDaemonIpcState(directory)).toBeUndefined();

    const caller = new AsyncLocalStorage<{ reads: number }>();
    const joiner = { reads: 0 };
    const now = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + ((caller.getStore()?.reads ?? 0) > 0 ? 6_000 : 0));
    const open = fs.open;
    const observeMarker = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const file = await open(...args);
      if (caller.getStore() === joiner && args[0] === join(directory, 'daemon-startup.json')) {
        const close = file.close.bind(file);
        file.close = async () => { await close(); joiner.reads++; };
      }
      return file;
    });
    syncBuiltinESMExports();
    try {
      observe(caller.run(joiner, mode === 'managed' ? resident : managed));
      // The second marker read follows a failed connection after the ordinary readiness deadline.
      await vi.waitFor(() => expect(joiner.reads).toBeGreaterThanOrEqual(2));
      expect(completed).not.toHaveBeenCalled();
      expect(await readDaemonIpcState(directory)).toBeUndefined();
      expect(await isDaemonOwnerRunning(owner, io())).toBe(true);
    } finally {
      clock.mockRestore();
      observeMarker.mockRestore();
      syncBuiltinESMExports();
    }

    await releaseEvents();
    releaseEvents = undefined;
    const sockets = await Promise.all(requests);
    expect(sockets).toHaveLength(2);
    expect(sockets[0]).not.toBe(sockets[1]);
    expect(sockets.every((socket) => !socket.destroyed)).toBe(true);
    expect(await readDaemonStartupDeadline(directory, owner)).toBeUndefined();
    expect(await readDaemonOwner(directory)).toEqual(owner);
    expect((await readdir(join(directory, 'logs'))).filter((name) => name.startsWith('daemon-start-'))).toHaveLength(1);
  } finally {
    await releaseEvents?.();
    for (const result of await Promise.allSettled(requests)) {
      if (result.status === 'fulfilled') result.value.destroy();
    }
  }
}, 25_000);

function launchDaemon(mode: 'managed' | 'resident', directory: string) {
  return mode === 'managed' ? lifecycle.ensureDaemon({ retainConnection: true, configDirectory: directory })
    : lifecycle.connectOrStartIndependentDaemon(directory);
}

async function writeStartupProbe(directory: string, source: string): Promise<void> {
  const path = join(directory, 'startup-probe.mjs');
  await writeFile(path, source);
  vi.stubEnv('NODE_OPTIONS', `--import=${pathToFileURL(path).href}`);
}

it.each(['managed', 'resident'] as const)('waits for IPC publication and startup completion for the %s daemon and its joiner', async (mode) => {
  const directory = await realpath(getGlobalConfigDir());
  const publishing = join(directory, 'ipc-publishing');
  const publish = join(directory, 'publish-ipc');
  const removingMarker = join(directory, 'startup-marker-removing');
  const removeMarker = join(directory, 'remove-startup-marker');
  const originalNodeOptions = process.env.NODE_OPTIONS;
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
  await writeStartupProbe(directory, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { setTimeout as delay } from 'node:timers/promises';
    async function pause(entered, release) {
      await fs.writeFile(entered, '');
      while (!(await fs.access(release).then(() => true, () => false))) await delay(20);
    }
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to === ${JSON.stringify(join(directory, 'daemon-ipc.json'))}) {
        await pause(${JSON.stringify(publishing)}, ${JSON.stringify(publish)});
      }
      return rename(from, to);
    };
    const unlink = fs.unlink;
    fs.unlink = async (path) => {
      if (path === ${JSON.stringify(join(directory, 'daemon-startup.json'))}) {
        await pause(${JSON.stringify(removingMarker)}, ${JSON.stringify(removeMarker)});
      }
      return unlink(path);
    };
    syncBuiltinESMExports();
  `);
  const connections = [launchDaemon(mode, directory)];
  void connections[0]!.catch(() => {});
  try {
    await vi.waitFor(() => access(publishing), { timeout: 8_000 });
    const owner = (await readDaemonOwner(directory))!;
    expect(owner).toBeDefined();
    expect(await readDaemonStartupDeadline(directory, owner)).toBeGreaterThan(Date.now() + 6_000);
    expect(await readDaemonIpcState(directory)).toBeUndefined();

    const joiner = launchDaemon(mode === 'managed' ? 'resident' : 'managed', directory);
    connections.push(joiner);
    let joined = false;
    void joiner.then(() => { joined = true; }, () => { joined = true; });
    await new Promise<void>((resolve) => setTimeout(resolve, 6_000));
    expect(joined).toBe(false);
    await writeFile(publish, '');
    await vi.waitFor(() => access(removingMarker), { timeout: 8_000 });
    expect(await readDaemonIpcState(directory)).toMatchObject({ owner });
    expect(await connectConversationIpc(directory, owner)).toBeUndefined();
    expect(joined).toBe(false);

    await writeFile(removeMarker, '');
    const sockets = await Promise.all(connections);
    expect(sockets.every((socket) => !socket.destroyed)).toBe(true);
    expect(await readDaemonOwner(directory)).toEqual(owner);
    expect(await readDaemonIpcState(directory)).toMatchObject({ owner });
    expect(await readDaemonStartupDeadline(directory, owner)).toBeUndefined();
    expect((await readdir(join(directory, 'logs'))).filter((name) => name.startsWith('daemon-start-'))).toHaveLength(1);
  } finally {
    vi.stubEnv('NODE_OPTIONS', originalNodeOptions);
    await Promise.all([writeFile(publish, ''), writeFile(removeMarker, '')]);
    for (const result of await Promise.allSettled(connections)) if (result.status === 'fulfilled') result.value.destroy();
  }
}, 30_000);

async function seedLegacyQueue(directory: string, count: number, runningOperation?: string) {
  const record = directorConversationRecord();
  record.directorMessages = Array.from({ length: count }, (_, index) => ({
    operationId: randomUUID(), text: `Previously accepted message ${index}`, speaker: record.counterpart,
  }));
  if (runningOperation !== undefined) {
    record.lastSpeaker = record.counterpart;
    record.running = { kind: 'message', operationId: runningOperation, owner: { pid: 123, identity: { startTime: 'legacy' } } };
  }
  const path = join(directory, 'conversations', `${record.id}.json`);
  await mkdir(join(directory, 'conversations'), { recursive: true });
  await writeFile(path, JSON.stringify(record));
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
  return { path, operations: record.directorMessages.map((message) => message.operationId) };
}

async function readLegacyEvents(directory: string) {
  const eventsPath = join(directory, 'daemon-events');
  const names = (await readdir(eventsPath)).filter((name) => name.endsWith('.json'));
  const events = await Promise.all(names.map(async (name) =>
    EventRecordSchema.parse(JSON.parse(await readFile(join(eventsPath, name), 'utf8')))));
  return events.filter(({ event }) => event.eventId.startsWith('legacy-'))
    .sort((left, right) => left.event.acceptedSequence - right.event.acceptedSequence);
}

const builtEventStore = pathToFileURL(join(process.cwd(), 'dist/infra/daemon/eventStore.js')).href;

it('waits for history scan and enumeration to advance, and fails when the same scan stalls', async () => {
  const directory = getGlobalConfigDir();
  await seedLegacyQueue(directory, 0);
  const director = directorConversationRecord();
  const writer = new FileEventStore(directory);
  const operations = [];
  for (let sequence = 1; sequence <= 24; sequence++) {
    const operationId = randomUUID();
    operations.push(operationId);
    const event: AcceptedEvent = { eventId: operationId, requestId: operationId, conversationId: director.id, operationId,
      acceptedSequence: sequence, source: 'daemon', lane: 'human', occurredAt: new Date().toISOString(),
      event: { kind: 'human_command', command: { kind: 'message', text: `Saved event ${sequence}` }, speaker: director.counterpart } };
    const result = { event, conversationId: director.id, operationId, generation: 1, outcome: { kind: 'interrupted' as const } };
    await writer.accept(event);
    await writer.markStarted(event.eventId, result);
    await writer.saveResult(event.eventId, result);
    await writer.markSettled(event.eventId, result);
  }

  const scale = 20;
  const originalNodeOptions = process.env.NODE_OPTIONS;
  const stallFile = join(directory, 'stall-history');
  await writeStartupProbe(directory, `
    import { FileEventStore } from ${JSON.stringify(builtEventStore)};
    import { existsSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    const now = Date.now;
    const started = now();
    Date.now = () => started + ${scale} * (now() - started);
    const stall = existsSync(${JSON.stringify(stallFile)});
    const stopped = new Promise((resolve) => process.once('SIGTERM', resolve));
    const prefetch = FileEventStore.prototype.prefetchSettled;
    const pending = FileEventStore.prototype.pending;
    const read = FileEventStore.prototype.readStored;
    let phase, prefetched = 0;
    FileEventStore.prototype.prefetchSettled = async function (...args) {
      phase = 'prefetch';
      try { return await prefetch.apply(this, args); } finally { phase = undefined; }
    };
    FileEventStore.prototype.pending = async function* (...args) {
      phase = 'pending';
      try { yield* pending.apply(this, args); } finally { phase = undefined; }
    };
    FileEventStore.prototype.readStored = async function (...args) {
      if (phase === 'prefetch') {
        if (++prefetched > 8 && stall) await stopped;
        else await delay(${70_000 / scale});
      } else if (phase === 'pending') await delay(${9_000 / scale});
      return read.apply(this, args);
    };
  `);
  try {
    for (const stalled of [false, true]) {
      if (stalled) await writeFile(stallFile, 'stop after the first batch');
      const now = Date.now;
      const started = now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => started + scale * (now() - started));
      const calls = [launchDaemon('managed', directory)];
      void calls[0]!.catch(() => {});
      try {
        const owner = await vi.waitFor(async () => {
          const owner = await readDaemonOwner(directory);
          if (owner === undefined) throw new Error('Waiting for the owner to be registered');
          return owner;
        }, { timeout: 4_000 });
        const initialDeadline = await readDaemonStartupDeadline(directory, owner);
        expect(initialDeadline).toBeGreaterThan(Date.now());
        expect(await readDaemonIpcState(directory)).toBeUndefined();
        calls.push(launchDaemon('resident', directory));

        if (stalled) {
          expect(await Promise.allSettled(calls)).toEqual(calls.map(() => ({ status: 'rejected', reason: expect.any(Error) })));
          expect(await readDaemonIpcState(directory)).toBeUndefined();
        } else {
          const [socket] = await Promise.all(calls);
          expect(Date.now()).toBeGreaterThan(initialDeadline!);
          expect(await readDaemonIpcState(directory)).toMatchObject({ owner });
          const client = new Client(socket!);
          const selected = await createTuiConversationPort(directory, { async deliver() { return { kind: 'delivered' }; } }).resolve({ kind: 'daemon' });
          const opened = (await client.request('open', selected)).result!;
          const items = await client.items(opened.read.transferId) as SnapshotItem[];
          expect(items.flatMap((item) => item.kind === 'turn_result' ? [item.operationId] : [])).toEqual(operations);
        }
      } finally {
        for (const status of await Promise.allSettled(calls)) if (status.status === 'fulfilled') status.value.destroy();
        clock.mockRestore();
        await lifecycle.stopDaemon();
      }
    }
  } finally { vi.stubEnv('NODE_OPTIONS', originalNodeOptions); }
}, 65_000);

it.each(['managed', 'resident'] as const)('waits for the $mode daemon and its joiner to restore fifteen slow legacy saves', async (mode) => {
  const directory = getGlobalConfigDir();
  const { path, operations } = await seedLegacyQueue(directory, 15);
  const originalNodeOptions = process.env.NODE_OPTIONS;
  const scale = 20;
  await writeStartupProbe(directory, `
    import { FileEventStore } from ${JSON.stringify(builtEventStore)};
    import { setTimeout as delay } from 'node:timers/promises';
    const now = Date.now;
    const started = now();
    Date.now = () => started + ${scale} * (now() - started);
    const accept = FileEventStore.prototype.accept;
    FileEventStore.prototype.accept = async function (event, ...args) {
      if (event.eventId.startsWith('legacy-')) await delay(${29_000 / scale});
      return accept.call(this, event, ...args);
    };
  `);
  const now = Date.now;
  const started = now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => started + scale * (now() - started));
  const connections: Promise<import('node:net').Socket>[] = [];
  try {
    const startup = launchDaemon(mode, directory);
    connections.push(startup);
    void startup.catch(() => {});
    const owner = await vi.waitFor(async () => {
      const value = await readDaemonOwner(directory);
      if (value === undefined) throw new Error('Waiting for the owner to be registered');
      return value;
    }, { timeout: 4_000 });
    expect(await readDaemonIpcState(directory)).toBeUndefined();
    const joiner = launchDaemon(mode === 'managed' ? 'resident' : 'managed', directory);
    connections.push(joiner);
    const sockets = await Promise.all(connections);

    expect(Date.now() - started).toBeGreaterThan(411_000);
    expect(sockets.every((socket) => !socket.destroyed)).toBe(true);
    expect(await readDaemonOwner(directory)).toEqual(owner);
    expect(await readDaemonIpcState(directory)).toMatchObject({ owner });
    expect(await readDaemonStartupDeadline(directory, owner)).toBeUndefined();
    expect((await readdir(join(directory, 'logs'))).filter((name) => name.startsWith('daemon-start-'))).toHaveLength(1);
    expect((await readLegacyEvents(directory)).map(({ event }) => event.operationId)).toEqual(operations);
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ directorMessages: [] });
  } finally {
    clock.mockRestore();
    vi.stubEnv('NODE_OPTIONS', originalNodeOptions);
    for (const result of await Promise.allSettled(connections)) if (result.status === 'fulfilled') result.value.destroy();
  }
}, 45_000);

it.each(['queued message', 'running result'] as const)('resumes legacy recovery after failing to retire a saved %s', async (phase) => {
  const directory = getGlobalConfigDir();
  const isRunning = phase === 'running result';
  const runningOperation = isRunning ? randomUUID() : undefined;
  const { path, operations } = await seedLegacyQueue(directory, 3, runningOperation);
  const target = isRunning ? null : operations[1];
  const stateStore = pathToFileURL(join(process.cwd(), 'dist/infra/daemon/conversationStateStore.js')).href;
  const originalNodeOptions = process.env.NODE_OPTIONS;
  await writeStartupProbe(directory, `
    import { ConversationStateStore } from ${JSON.stringify(stateStore)};
    const retireLegacy = ConversationStateStore.prototype.retireLegacy;
    ConversationStateStore.prototype.retireLegacy = function (id, operation) {
      if (operation === ${JSON.stringify(target)}) throw new Error('Injected legacy retirement failure');
      return retireLegacy.call(this, id, operation);
    };
  `);
  try {
    await expect(launchDaemon(isRunning ? 'resident' : 'managed', directory)).rejects.toThrow();
    expect(await readDaemonOwner(directory)).toBeUndefined();
    expect(await readDaemonIpcState(directory)).toBeUndefined();
    const names = (await readdir(join(directory, 'logs'))).filter((name) => name.startsWith('daemon-start-'));
    expect(names).toHaveLength(1);
    expect(await readFile(join(directory, 'logs', names[0]!), 'utf8')).toContain('Injected legacy retirement failure');
  } finally { vi.stubEnv('NODE_OPTIONS', originalNodeOptions); }

  const committed = await readLegacyEvents(directory);
  const savedQueue = JSON.parse(await readFile(path, 'utf8')) as ReturnType<typeof directorConversationRecord>;
  expect(committed.map(({ event }) => event.operationId)).toEqual(isRunning ? [...operations, runningOperation] : operations.slice(0, 2));
  expect(savedQueue.directorMessages?.map((message) => message.operationId)).toEqual(isRunning ? [] : operations.slice(1));
  if (isRunning) expect(savedQueue.running?.operationId).toBe(runningOperation);

  const socket = await launchDaemon(isRunning ? 'managed' : 'resident', directory);
  try {
    const recovered = await readLegacyEvents(directory);
    expect(recovered.map(({ event }) => event.operationId)).toEqual(isRunning ? [...operations, runningOperation] : operations);
    expect(recovered.slice(0, committed.length).map(({ event }) => event)).toEqual(committed.map(({ event }) => event));
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ directorMessages: [], running: null });
    if (isRunning) {
      expect(recovered.at(-1)).toMatchObject({ state: 'settled', result: { operationId: runningOperation, outcome: { kind: 'interrupted' } } });
      const notes = [];
      for await (const note of new DaemonNotifications(directory).iterateHistory()) if (note.id === `result-${runningOperation}`) notes.push(note);
      expect(notes).toHaveLength(1);
    }
  } finally { socket.destroy(); }
}, 20_000);

it.each([
  { operation: 'rename', file: 'daemon-startup.json', phase: 'marker publication' },
  { operation: 'unlink', file: 'daemon-startup.json', phase: 'marker removal' },
  { operation: 'rename', file: 'daemon-ipc.json', phase: 'IPC publication after rename' },
] as const)('does not leave an IPC server after $phase fails', async ({ operation, file, phase }) => {
  const directory = await realpath(getGlobalConfigDir());
  const entered = join(directory, 'startup-failure-entered');
  const release = join(directory, 'startup-failure-release');
  const errorMessage = `Injected ${phase} failure`;
  const publishesIpc = file === 'daemon-ipc.json';
  const probe = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { setTimeout as delay } from 'node:timers/promises';
    const operation = ${JSON.stringify(operation)};
    const original = fs[operation];
    fs[operation] = async (...args) => {
      if (args.at(-1) !== ${JSON.stringify(join(directory, file))}) return original(...args);
      if (${publishesIpc}) await original(...args);
      if (${operation === 'unlink' || publishesIpc}) {
        await fs.writeFile(${JSON.stringify(entered)}, '');
        while (!(await fs.access(${JSON.stringify(release)}).then(() => true, () => false))) await delay(20);
      }
      throw new Error(${JSON.stringify(errorMessage)});
    };
    syncBuiltinESMExports();
  `;
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(probe)}`, lifecycle.daemonEntryPath(), '--resident'],
    { cwd: directory, env: { ...process.env, TAKT_CONFIG_DIR: directory, NODE_OPTIONS: '' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  child.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
  const closed = once(child, 'close');
  const owned = await captureOwnedChild(child);
  try {
    let endpoint: string | undefined;
    if (operation === 'unlink' || publishesIpc) {
      await vi.waitFor(() => access(entered), { timeout: 8_000 });
      const state = (await readDaemonIpcState(directory))!;
      expect(state).toBeDefined();
      endpoint = state.endpoint;
      expect(await readDaemonOwner(directory)).toEqual(state.owner);
      expect(await readDaemonStartupDeadline(directory, state.owner)).toBeGreaterThan(Date.now());
      expect(await connectConversationIpc(directory, state.owner)).toBeUndefined();
      await writeFile(release, '');
    }
    await vi.waitFor(() => expect(child.exitCode ?? child.signalCode).not.toBeNull(), { timeout: 8_000 });
    const [code] = await closed;
    expect(code).toBe(1);
    expect(errors).toContain(errorMessage);
    expect(await readDaemonIpcState(directory)).toBeUndefined();
    expect(await readDaemonOwner(directory)).toBeUndefined();
    if (endpoint !== undefined && process.platform !== 'win32') {
      await expect(access(endpoint)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  } finally {
    await writeFile(release, '');
    if (owned !== undefined) await terminateOwnedProcess(owned, () => child.exitCode !== null || child.signalCode !== null);
  }
}, 20_000);

it.each(['initial trial', 'retry'] as const)('stops the CLI after an admitted message is saved by the %s', async (releaseOn) => {
  const directory = getGlobalConfigDir();
  const admittedPath = join(directory, 'admission-entered');
  const stoppingPath = join(directory, 'stop-received');
  const text = 'Save this admission before exiting';
  const eventStoreUrl = pathToFileURL(join(process.cwd(), 'dist/infra/daemon/eventStore.js')).href;
  const probe = `
    import { writeFileSync } from 'node:fs';
    import { FileEventStore } from ${JSON.stringify(eventStoreUrl)};
    const accept = FileEventStore.prototype.accept;
    FileEventStore.prototype.accept = function (input) {
      if (input.event.command?.text === ${JSON.stringify(text)}) writeFileSync(${JSON.stringify(admittedPath)}, input.eventId);
      return accept.call(this, input);
    };
    process.once('SIGTERM', () => writeFileSync(${JSON.stringify(stoppingPath)}, 'stopping'));
  `;
  const env = { ...process.env, TAKT_CONFIG_DIR: directory, NODE_OPTIONS: '' };
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(probe)}`, lifecycle.daemonEntryPath(), '--resident'],
    { cwd: directory, env, stdio: 'ignore' });
  const exited = once(child, 'exit');
  const owned = await captureOwnedChild(child);
  let socket: import('node:net').Socket | undefined;
  let unlock: (() => Promise<void>) | undefined;
  try {
    const owner = await vi.waitFor(async () => {
      const owner = await readDaemonOwner(directory);
      expect(owner?.pid).toBe(child.pid);
      expect(await isConversationIpcReady(directory, owner!)).toBe(true);
      return owner!;
    }, { timeout: 10_000 });
    socket = await connectConversationIpc(directory, owner);
    const selected = await createTuiConversationPort(directory, { async deliver() { return { kind: 'delivered' }; } }).resolve({ kind: 'daemon' });
    const client = new Client(socket!);
    const opened = (await client.request('open', selected)).result!;
    await client.items(opened.read.transferId);
    const events = join(directory, 'daemon-events');
    unlock = await new FileAsyncLock().acquire(join(events, '.lock'), io());
    socket!.write(encodeConversationFrame({ protocolVersion: 1, type: 'request', requestId: randomUUID(), method: 'submit',
      params: { attachmentId: opened.attachmentId, speaker: selected.speaker, command: { kind: 'message', text } } }));
    const eventId = await vi.waitFor(() => readFile(admittedPath, 'utf8'), { timeout: 5_000 });

    const stopping = spawn(process.execPath, [join(process.cwd(), 'dist/app/cli/index.js'), UPDATE_NOTIFIER_DISABLED_ARG, 'daemon', 'stop'],
      { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [stopping.stdout, stopping.stderr]) stream.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    const stopped = once(stopping, 'close');
    const stopOwner = await captureOwnedChild(stopping);
    try {
      await vi.waitFor(() => access(stoppingPath), { timeout: 5_000 });
      if (releaseOn === 'retry') {
        await vi.waitFor(async () => {
          const logDirectory = join(directory, 'daemon-logs');
          const records = await Promise.all((await readdir(logDirectory)).filter((file) => file.endsWith('.json'))
            .map((file) => readFile(join(logDirectory, file), 'utf8')));
          expect(records.some((record) => record.includes('Daemon storage events attempt=1 outcome=retry'))).toBe(true);
        }, { timeout: 35_000 });
      }
      await unlock();
      unlock = undefined;
      await vi.waitFor(() => expect(stopping.exitCode ?? stopping.signalCode).not.toBeNull(), { timeout: 8_000 });
      const [code] = await stopped;
      expect(code, output).toBe(0);
      expect(await isDaemonOwnerRunning(owner, io())).toBe(false);
      expect(await readDaemonOwner(directory)).toBeUndefined();
      await vi.waitFor(() => expect(child.exitCode ?? child.signalCode).not.toBeNull(), { timeout: 5_000 });
      expect(await exited).toEqual([0, null]);
      const records = await Promise.all((await readdir(events)).filter((file) => file.endsWith('.json'))
        .map(async (file) => EventRecordSchema.parse(JSON.parse(await readFile(join(events, file), 'utf8')))));
      expect(records.filter(({ event }) => event.eventId === eventId)).toHaveLength(1);
    } finally {
      if (stopOwner !== undefined) await terminateOwnedProcess(stopOwner, () => stopping.exitCode !== null || stopping.signalCode !== null);
    }
  } finally {
    socket?.destroy();
    await unlock?.();
    if (owned !== undefined) await terminateOwnedProcess(owned, () => child.exitCode !== null || child.signalCode !== null);
  }
}, 50_000);

it('lets concurrent starters reuse the single daemon owner', async () => {
  await Promise.all([lifecycle.ensureDaemon(), lifecycle.ensureDaemon()]);
  const owner = (await readDaemonOwner(getGlobalConfigDir()))!;
  expect(await isDaemonOwnerRunning(owner, io())).toBe(true);
  expect(await isConversationIpcReady(getGlobalConfigDir(), owner)).toBe(true);
});

it('replaces an owner from another executable before admitting new connections', async () => {
  await lifecycle.ensureDaemon();
  const directory = getGlobalConfigDir(); const previous = (await readDaemonOwner(directory))!;
  await writeDaemonOwner(directory, { ...previous, version: 'old-version' });
  await lifecycle.ensureDaemon();
  const current = (await readDaemonOwner(directory))!;
  expect(current.pid).not.toBe(previous.pid);
  expect(current.version).toBe(packageVersion);
  expect(await isDaemonOwnerRunning(previous, io())).toBe(false);
  expect(await isConversationIpcReady(directory, current)).toBe(true);
});

it('forwards manual CLI startup and termination to the dedicated daemon process', async () => {
  const cli = spawn(process.execPath, [join(process.cwd(), 'dist/app/cli/index.js'), 'daemon'], {
    cwd: getGlobalConfigDir(), env: { ...process.env, TAKT_CONFIG_DIR: getGlobalConfigDir() }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  cli.stdout!.resume(); cli.stderr!.resume();
  const exit = new Promise<number | null>((resolve, reject) => { cli.once('error', reject); cli.once('close', resolve); });
  try {
    await vi.waitFor(async () => {
      const started = await readDaemonOwner(getGlobalConfigDir());
      expect(started).toBeDefined();
      expect(await isConversationIpcReady(getGlobalConfigDir(), started!)).toBe(true);
    }, { timeout: 30_000 });
    const owner = (await readDaemonOwner(getGlobalConfigDir()))!;
    expect(owner.cliPath).toBe(lifecycle.daemonEntryPath());
    expect(owner.pid).not.toBe(cli.pid);
    cli.kill('SIGTERM');
    const code = await exit;
    expect(code).toBe(0);
  } finally { if (cli.exitCode === null && cli.signalCode === null) cli.kill('SIGTERM'); await exit; }
});

it('hands new, concurrent and already-ready daemon connections through delayed opens and returns to idle after detach', async () => {
  const sockets: import('node:net').Socket[] = [];
  try {
    const results = await Promise.allSettled([
      lifecycle.ensureDaemon({ retainConnection: true }), lifecycle.ensureDaemon({ retainConnection: true }),
    ]);
    for (const result of results) if (result.status === 'fulfilled') sockets.push(result.value);
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length > 0) throw new AggregateError(failures.map((result) => result.reason), 'Daemon startup failed');
    const directory = getGlobalConfigDir();
    const owner = (await readDaemonOwner(directory))!;
    const survivesIdle = async () => {
      const readyAt = Date.now();
      // 最初の open を送らず、実子プロセスの複数回の idle 判定をまたぐ。
      await vi.waitFor(async () => {
        expect(await isDaemonOwnerRunning(owner, io())).toBe(true);
        expect(await readDaemonOwner(directory)).toEqual(owner);
        expect(Date.now() - readyAt).toBeGreaterThanOrEqual(1500);
      }, { timeout: 5000 });
    };
    await survivesIdle();
    const selected = await createTuiConversationPort(directory, { async deliver() { return { kind: 'delivered' }; } }).resolve({ kind: 'daemon' });
    const existing = await lifecycle.ensureDaemon({ retainConnection: true });
    sockets.push(existing);
    const openAndDetach = async (socket: import('node:net').Socket) => {
      const client = new Client(socket);
      const opened = (await client.request('open', selected)).result!;
      expect(await client.items(opened.read.transferId)).toContainEqual(expect.objectContaining({ kind: 'state' }));
      await client.request('detach', { attachmentId: opened.attachmentId });
    };
    await openAndDetach(sockets[0]!);
    await openAndDetach(sockets[1]!);
    // 既存 daemon から受け取った接続だけで待機する状態へ移す。
    await survivesIdle();
    await openAndDetach(existing);
    await vi.waitFor(async () => {
      expect(await isDaemonOwnerRunning(owner, io())).toBe(false);
      expect(await readDaemonOwner(directory)).toBeUndefined();
      expect(await readDaemonIpcState(directory)).toBeUndefined();
    }, { timeout: 10_000 });
  } finally { for (const socket of sockets) socket.destroy(); }
});

async function persistedEpic(phase: 'running' | 'succeeded' | 'completed') {
  const directory = getGlobalConfigDir();
  const repositoryDirectory = join(directory, 'epic-repository');
  await mkdir(join(repositoryDirectory, '.takt'), { recursive: true });
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n  patrol_interval: 86400\n');
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: '結合確認', repositoryDirectories: [] });
  await writeFile(join(directory, 'workspaces', workspace.id, 'workspace.json'), JSON.stringify({
    ...workspace, repositoryDirectories: [repositoryDirectory],
  }));
  const goal = completedEpicGoal('b'.repeat(40), 'a'.repeat(40));
  const goalDirectory = join(repositoryDirectory, '.takt', 'goals', goal.id);
  await mkdir(goalDirectory, { recursive: true });
  await writeFile(join(goalDirectory, 'goal.json'), JSON.stringify(goal));
  const member = { repositoryDirectory, goalId: goal.id };
  const marker = join(directory, 'verification-executed');
  const started = beginEpicVerification({ ...epicRecord(), revision: 3, workspaceId: workspace.id, members: [member],
    targets: [{ ...member, targetSha: goal.completion!.targetSha! }],
    verificationProcedure: { version: 1, steps: [`printf executed >> '${marker}'`] },
  }, verificationRunId, verificationStartedAt);
  const verified = phase === 'running' ? started.epic : applyEpicVerificationResult(started.epic, verificationResultFor(started.run));
  const epic = phase === 'completed' ? finishEpic(verified) : verified;
  const store = new EpicStore(directory, workspace.id);
  await store.create(epic);
  return { directory, workspace, store, epic, run: started.run, marker,
    context: { globalConfigDirectory: directory, workspaceId: workspace.id, epicId: epic.id } };
}

async function openEpicSnapshot(workspaceId: string, expectedNotices?: number) {
  const socket = await lifecycle.ensureDaemon({ retainConnection: true });
  const client = new Client(socket);
  try {
    if (expectedNotices !== undefined) await waitForNotificationCount(expectedNotices);
    const selected = await createTuiConversationPort(getGlobalConfigDir(), { async deliver() { return { kind: 'delivered' }; } })
      .resolve({ kind: 'workspace', workspaceId });
    const opened = (await client.request('open', selected)).result!;
    // 通知の反映が初回転送を置き換える場合も、完了した最新の転送まで復元する。
    await vi.waitFor(() => {
      const latest = client.frames.filter(({ output }) => output?.kind === 'transfer_start' && output.purpose === 'snapshot').at(-1)?.output;
      expect(latest).toBeDefined();
      expect(client.frames.some(({ output }) => output?.transferId === latest!.transferId && output.kind === 'transfer_end')).toBe(true);
    }, { timeout: 5_000 });
    const items = new Map<string, SnapshotItem>();
    for (const frame of [...client.frames]) {
      const start = frame.output;
      if (start?.kind !== 'transfer_start' || start.purpose !== 'snapshot'
        || !client.frames.some(({ output }) => output?.transferId === start.transferId && output.kind === 'transfer_end')) continue;
      if ((start as typeof start & { mode: string }).mode === 'initial') items.clear();
      for (const item of await client.items(start.transferId) as SnapshotItem[]) {
        if (item.kind === 'remove') items.delete(item.key);
        else items.set(snapshotItemKey(item), item);
      }
    }
    return { client, opened, items: [...items.values()] };
  } catch (error) { socket.destroy(); throw error; }
}

async function notificationIds() {
  const ids: string[] = [];
  for await (const notice of new DaemonNotifications(getGlobalConfigDir()).iterate()) ids.push(notice.id);
  return ids.sort();
}

async function waitForNotificationCount(count: number) {
  await vi.waitFor(async () => expect(await notificationIds()).toHaveLength(count), { timeout: 5_000 });
  return notificationIds();
}

function snapshotNotices(items: unknown[]) {
  return items.filter((item): item is { kind: 'display_event'; event: { id: string; message: string } } =>
    typeof item === 'object' && item !== null && 'kind' in item && item.kind === 'display_event');
}

async function requeueSavedEpicEvents(directory: string, epicId: string) {
  const root = join(directory, 'daemon-events');
  let requeued = 0;
  for (const name of (await readdir(root)).filter((name) => name.endsWith('.json'))) {
    const path = join(root, name);
    const record = EventRecordSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    if (record.event.event.kind === 'patrol' || !JSON.stringify(record.event.event).includes(epicId)) continue;
    expect(record.state).toBe('settled');
    await writeFile(path, JSON.stringify({ state: 'queued', event: record.event }));
    requeued++;
  }
  expect(requeued).toBeGreaterThan(0);
}

it('retains one verification notification after repeated reads and daemon restart', async () => {
  const f = await persistedEpic('succeeded');
  const before = await getEpic(f.context);
  const first = await openEpicSnapshot(f.workspace.id, 1);
  try {
    const ids = await waitForNotificationCount(1);
    for (const _attempt of [1, 2]) {
      f.store.save(f.epic);
      const response = (await first.client.request('snapshot', { attachmentId: first.opened.attachmentId })).result!;
      await first.client.items(response.read.transferId);
    }
    first.client.socket.destroy();
    await lifecycle.stopDaemon();
    await requeueSavedEpicEvents(f.directory, f.epic.id);
    const restarted = await openEpicSnapshot(f.workspace.id, 1);
    try {
      expect(await waitForNotificationCount(1)).toEqual(ids);
      expect(snapshotNotices(restarted.items).map(({ event }) => event.id).sort()).toEqual(ids);
      expect(await getEpic(f.context)).toEqual(before);
      expect((await getEpic(f.context)).verificationRuns).toHaveLength(1);
      expect((await getEpic(f.context)).status).toBe('active');
    } finally { restarted.client.socket.destroy(); }
  } finally { first.client.socket.destroy(); }
});

it('preserves separate notifications for different Epics with the same revision and run ID', async () => {
  const f = await persistedEpic('succeeded');
  const second = EpicSchema.parse({ ...f.epic, id: randomUUID() });
  await f.store.create(second);
  const port = await openEpicSnapshot(f.workspace.id, 2);
  try {
    const ids = await waitForNotificationCount(2);
    expect(new Set(ids).size).toBe(2);
    const notices = snapshotNotices(port.items);
    expect(notices.map(({ event }) => event.id).sort()).toEqual(ids);
  } finally { port.client.socket.destroy(); }
});

it('retains one completion notification alongside verification after rereading and reconnecting', async () => {
  const f = await persistedEpic('completed');
  const before = await getEpic(f.context);
  const first = await openEpicSnapshot(f.workspace.id, 2);
  try {
    const ids = await waitForNotificationCount(2);
    f.store.save(f.epic);
    first.client.socket.destroy();
    await lifecycle.stopDaemon();
    await requeueSavedEpicEvents(f.directory, f.epic.id);
    const restarted = await openEpicSnapshot(f.workspace.id, 2);
    try {
      expect(await waitForNotificationCount(2)).toEqual(ids);
      expect(snapshotNotices(restarted.items).map(({ event }) => event.id).sort()).toEqual(ids);
      expect(await getEpic(f.context)).toEqual(before);
    } finally { restarted.client.socket.destroy(); }
  } finally { first.client.socket.destroy(); }
});

it('retains previous notifications and adds distinct notifications after the same Epic is verified and completed again', async () => {
  const f = await persistedEpic('completed');
  const first = await openEpicSnapshot(f.workspace.id, 2);
  try {
    const previousIds = await waitForNotificationCount(2);
    first.client.socket.destroy();
    await lifecycle.stopDaemon();
    const changed = reviseEpic(f.epic, { objective: '改訂した結合確認' }, {
      kind: 'definition', reason: '追加修正を確認する', recordedAt: new Date().toISOString(),
    });
    const started = beginEpicVerification(changed, randomUUID(), new Date().toISOString());
    const completed = finishEpic(applyEpicVerificationResult(started.epic, verificationResultFor(started.run)));
    f.store.save(completed);
    const restarted = await openEpicSnapshot(f.workspace.id, 4);
    try {
      const ids = await waitForNotificationCount(4);
      expect(ids).toEqual(expect.arrayContaining(previousIds));
      expect(new Set(ids).size).toBe(4);
      expect(snapshotNotices(restarted.items).map(({ event }) => event.id).sort()).toEqual(ids);
      expect((await getEpic(f.context)).verificationRuns).toHaveLength(2);
    } finally { restarted.client.socket.destroy(); }
  } finally { first.client.socket.destroy(); }
});

it('exposes the original running verification after daemon restart without executing it and patrols the pending Epic', async () => {
  const f = await persistedEpic('running');
  const before = await getEpic(f.context);
  const first = await openEpicSnapshot(f.workspace.id);
  first.client.socket.destroy();
  await lifecycle.stopDaemon();
  const restarted = await openEpicSnapshot(f.workspace.id);
  try {
    expect(restarted.items).toContainEqual(expect.objectContaining({ kind: 'epic', epic: expect.objectContaining({
      id: f.epic.id, status: 'active', runningVerification: f.run,
    }), recovery: [f.run] }));
    const savedEvents = async () => {
      const root = join(f.directory, 'daemon-events');
      return Promise.all((await readdir(root)).filter((name) => name.endsWith('.json'))
        .map(async (name) => JSON.parse(await readFile(join(root, name), 'utf8')) as { event: { event: { kind: string } } }));
    };
    await vi.waitFor(async () => {
      const patrols = (await savedEvents()).filter(({ event }) => event.event.kind === 'patrol');
      expect(patrols.length).toBeGreaterThan(0);
      expect(patrols.some((record) => JSON.stringify(record.event.event).includes(f.epic.id))).toBe(true);
    }, { timeout: 5_000 });
    expect(await getEpic(f.context)).toEqual(before);
    await expect(access(f.marker)).rejects.toThrow();
    expect(await notificationIds()).toEqual([]);
  } finally { restarted.client.socket.destroy(); }
});
