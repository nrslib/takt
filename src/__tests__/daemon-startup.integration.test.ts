import { EventEmitter } from 'node:events';
import * as net from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { startDaemon } from '../features/daemon/runDaemon.js';
import * as lifecycle from '../features/daemon/lifecycle.js';
import * as readiness from '../features/daemon/conversationReadiness.js';
import * as watchLoop from '../features/daemon/watchers/loop.js';
import * as daemonProcess from '../infra/daemon/process.js';
import * as owners from '../infra/daemon/owner.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { readDaemonIpcState } from '../infra/daemon/ipcEndpoint.js';
import { packageVersion } from '../shared/package-info.js';
import { ConversationIpcClient } from '../features/manager/conversationIpcClient.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import { Client } from './helpers/conversation-ipc-client.js';
import { ControlledTurnRunner } from './helpers/controlledDaemon.js';
import { deferred } from './helpers/daemon-turn.js';
import { mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { FileDaemonWatchSource } from '../features/daemon/watchSource.js';
import { readWatchTasks } from '../features/daemon/watchers/state.js';
import { createSessionImageAttachmentStore } from '../features/interactive/imageAttachments.js';
import { ManagerImageAttachments } from '../features/manager/imageAttachments.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { directorConversationRecord } from './helpers/conversation-fixtures.js';
import { randomUUID } from 'node:crypto';

const doubles = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:net', async (original) => ({ ...await original<typeof import('node:net')>() }));
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => {
    if (args[1]?.[0] === lifecycle.daemonEntryPath()) return doubles.spawn(...args);
    return actual.spawn(...args);
  } };
});
const startLoop = watchLoop.startWatchLoop;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.unstubAllEnvs(); vi.restoreAllMocks(); }
});

async function fixture(existing = true) {
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(daemonProcess, 'readProcessOwner').mockImplementation(async (pid) => ({ pid, startTime: 'fixture' }));
  vi.spyOn(owners, 'isDaemonOwnerRunning').mockResolvedValue(true);
  let checkIdle!: () => Promise<void>;
  let checkImages: (() => Promise<void>) | undefined;
  vi.spyOn(watchLoop, 'startWatchLoop').mockImplementation((interval, check, onError) => {
    if (interval === 5000 && checkImages === undefined) {
      checkImages = () => check(new AbortController().signal);
      return { wake() {}, async drain() {}, async close() {} };
    }
    if (interval !== 500) return startLoop(interval, check, onError);
    checkIdle = () => check(new AbortController().signal);
    return { wake() {}, async drain() {}, async close() {} };
  });
  const directory = getGlobalConfigDir();
  const owner = { pid: process.pid, identity: { startTime: 'fixture' }, version: packageVersion, cliPath: lifecycle.daemonEntryPath() };
  const runner = new ControlledTurnRunner();
  const start = async () => {
    await owners.writeDaemonOwner(directory, owner);
    const daemon = await startDaemon({ configDirectory: directory, owner, tokens: undefined,
      signal: new AbortController().signal, runnerFactory(bus) { runner.bus = bus; return runner; } });
    cleanups.push(daemon.close);
    await daemon.watchers.drain();
    return daemon;
  };
  let starting: ReturnType<typeof start> | undefined;
  doubles.spawn.mockReset().mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { pid: process.pid + 1, exitCode: null, signalCode: null, unref() {} });
    starting ??= start();
    void starting.then(() => child.emit('spawn'), (error: unknown) => child.emit('error', error));
    return child;
  });
  if (existing) starting = start();
  if (starting !== undefined) await starting;
  return { directory, owner, runner,
    async cleanupImages() {
      if (checkImages === undefined) throw new Error('Image cleanup loop was not started');
      await checkImages();
    },
    async daemon() { return starting!; },
    async idleAfter(ms: number) { now += ms; await checkIdle(); },
    async stopWhenIdle() {
      const daemon = await starting!;
      await checkIdle();
      await daemon.stopped;
      await daemon.close();
      expect(runner.closed).toBe(true);
      expect(await readDaemonIpcState(directory)).toBeUndefined();
    },
  };
}

it.each(['startup', 'periodic', 'shutdown'] as const)('cleans unused director images on daemon %s while retaining session references', async (phase) => {
  const directory = getGlobalConfigDir();
  const root = join(directory, 'director');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const record = directorConversationRecord();
  const temporary = createSessionImageAttachmentStore(root);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const source = await temporary.saveImage(png, 'image/png');
  const images = new ManagerImageAttachments(new FileEventStore(directory));
  const retained = await images.prepare(root, record.id, randomUUID(), source.tempPath);
  await new ConversationStateStore(directory).create({ ...record, sessionId: 'director-session', sessionImageAttachmentIds: [retained.id] });
  let unused: typeof retained;
  if (phase === 'startup') unused = await images.prepare(root, record.id, randomUUID(), source.tempPath);
  const f = await fixture();
  if (phase !== 'startup') {
    unused = await images.prepare(root, record.id, randomUUID(), source.tempPath);
    if (phase === 'periodic') await f.cleanupImages();
    else await (await f.daemon()).close();
  }
  await expect(readFile(unused!.path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(retained.path)).toEqual(png);
  temporary.cleanup();
});

it.each(['disabled', 'enabled', 'unavailable'] as const)('serves the first open with IPC timing output %s', async (mode) => {
  vi.stubEnv('TAKT_LOGGING', undefined);
  vi.stubEnv('TAKT_LOGGING_LEVEL', undefined);
  vi.stubEnv('TAKT_LOGGING_TRACE', undefined);
  vi.stubEnv('TAKT_LOGGING_DEBUG', mode === 'disabled' ? '0' : '1');
  const logs = join(getGlobalConfigDir(), 'logs');
  await mkdir(getGlobalConfigDir(), { recursive: true });
  if (mode === 'unavailable') await writeFile(logs, 'unavailable');
  else await mkdir(logs);

  const f = await fixture();
  const state = (await readDaemonIpcState(f.directory))!;
  const connection = new Client(state.endpoint);
  cleanups.push(async () => { connection.socket.destroy(); });
  await connection.request('hello', { capability: state.capability });
  const selected = await createTuiConversationPort(f.directory, { async deliver() { return { kind: 'delivered' }; } }).resolve({ kind: 'daemon' });
  const opened = (await connection.request('open', selected)).result!;
  expect(await connection.items(opened.read.transferId)).toContainEqual(expect.objectContaining({ kind: 'state' }));

  await (await f.daemon()).close();
  if (mode === 'unavailable') { expect(await readFile(logs, 'utf8')).toBe('unavailable'); return; }
  const timingFiles = (await readdir(logs)).filter((file) => /^daemon-ipc-timing-.*\.jsonl$/.test(file));
  if (mode === 'disabled') { expect(timingFiles).toHaveLength(0); return; }
  expect(timingFiles).toHaveLength(1);
  const timingFile = join(logs, timingFiles[0]!);
  const metadata = await stat(timingFile);
  expect(metadata.isFile()).toBe(true);
  if (process.platform !== 'win32') expect(metadata.mode & 0o777).toBe(0o600);
  const events = (await readFile(timingFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as unknown);
  expect(events[0]).toMatchObject({ event: 'enabled', pid: f.owner.pid });
});

it.each(['new', 'existing'] as const)('keeps the %s daemon alive between authenticated readiness and the first open on the same socket', async (kind) => {
  const f = await fixture(kind === 'existing');
  const reached = deferred<net.Socket>();
  const resume = deferred<void>();
  const connect = readiness.connectConversationIpc;
  const connections = vi.spyOn(net, 'createConnection');
  vi.spyOn(readiness, 'connectConversationIpc').mockImplementation(async (...args) => {
    const socket = await connect(...args);
    if (socket === undefined) throw new Error('Readiness failed');
    reached.resolve(socket);
    await resume.promise;
    return socket;
  });
  cleanups.push(async () => { resume.resolve(); });
  const client = new ConversationIpcClient({ kind: 'daemon' }, undefined, {
    port: createTuiConversationPort(f.directory, { async deliver() { return { kind: 'delivered' }; } }), reconnect: false,
  });
  cleanups.push(async () => { client.close(); });
  const connecting = client.connect();
  try {
    const socket = await reached.promise;
    const daemon = await f.daemon();
    expect(daemon.input.attachmentCount).toBe(0);
    await f.idleAfter(10_000);
    expect(f.runner.closed).toBe(false);
    expect(socket.destroyed).toBe(false);
    resume.resolve();
    await connecting;
    await vi.waitFor(() => expect(client.getSnapshot().readStatus).toBe('complete'));
    expect(client.getSnapshot().state?.assignment).toEqual({ kind: 'daemon' });
    expect(daemon.input.attachmentCount).toBe(1);
    expect(connections).toHaveBeenCalledTimes(1);
    expect(doubles.spawn).toHaveBeenCalledTimes(kind === 'new' ? 1 : 0);
    client.close();
    await vi.waitFor(() => expect(daemon.input.attachmentCount).toBe(0));
    await f.stopWhenIdle();
  } finally { resume.resolve(); await connecting.catch(() => {}); }
});

it('keeps independent handoffs alive for multiple starters until each opens or disconnects', async () => {
  const f = await fixture(false);
  const sockets = await Promise.all([lifecycle.ensureDaemon({ retainConnection: true }), lifecycle.ensureDaemon({ retainConnection: true })]);
  for (const socket of sockets) cleanups.push(async () => { socket.destroy(); });
  expect(sockets[0]).not.toBe(sockets[1]);
  const daemon = await f.daemon();
  const selected = await createTuiConversationPort(f.directory, { async deliver() { return { kind: 'delivered' }; } }).resolve({ kind: 'daemon' });
  const first = new Client(sockets[0]!);
  const opened = (await first.request('open', selected)).result!;
  await first.items(opened.read.transferId);
  await first.request('detach', { attachmentId: opened.attachmentId });
  await f.idleAfter(10_000);
  expect(f.runner.closed).toBe(false);
  expect(daemon.input.attachmentCount).toBe(0);
  const second = new Client(sockets[1]!);
  const next = (await second.request('open', selected)).result!;
  expect(await second.items(next.read.transferId)).toContainEqual(expect.objectContaining({ kind: 'state' }));
  await second.request('detach', { attachmentId: next.attachmentId });
  // open 済み接続自体は idle 終了を妨げない。
  await f.stopWhenIdle();
});

it('releases a handoff abandoned before open and resumes normal idle shutdown', async () => {
  const f = await fixture();
  const socket = await lifecycle.ensureDaemon({ retainConnection: true });
  cleanups.push(async () => { socket.destroy(); });
  await f.idleAfter(1000);
  expect(f.runner.closed).toBe(false);
  socket.destroy();
  // サーバー側の close 通知まで待つ。
  await new Promise<void>((resolve) => setImmediate(resolve));
  await vi.waitFor(async () => { await f.idleAfter(500); expect(f.runner.closed).toBe(true); });
  await f.stopWhenIdle();
});

it('preserves idle shutdown after an ordinary ensure without retaining an attachment', async () => {
  const f = await fixture();
  await lifecycle.ensureDaemon();
  await vi.waitFor(async () => { await f.idleAfter(500); expect(f.runner.closed).toBe(true); });
  await f.stopWhenIdle();
});

it('starts when a registered project reuses a workflow quality gate through a YAML alias', async () => {
  const directory = getGlobalConfigDir();
  const repository = join(directory, 'repository');
  await mkdir(join(repository, '.takt'), { recursive: true });
  await writeFile(join(repository, '.takt', 'config.yaml'), `workflow_overrides:
  steps:
    implement:
      quality_gates:
        - &build
          type: command
          run_at: before_report
          command: npm run build
    fix:
      quality_gates:
        - *build
`);
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });

  const f = await fixture(false);
  const socket = await lifecycle.ensureDaemon({ retainConnection: true });
  cleanups.push(async () => { socket.destroy(); });
  expect(await readDaemonIpcState(f.directory)).toBeDefined();
});

it.each(['global', 'project'] as const)('starts and completes a manager conversation read with a %s configuration symlink', async (scope) => {
  const directory = getGlobalConfigDir();
  const repository = join(directory, 'repository');
  const projectConfigDirectory = join(repository, '.takt');
  await mkdir(projectConfigDirectory, { recursive: true });
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  const target = join(directory, 'dotfiles-config.yaml');
  await writeFile(target, 'language: ja\nmanager:\n  auto_run: false\n');
  await symlink(target, join(scope === 'global' ? directory : projectConfigDirectory, 'config.yaml'), 'file');

  const f = await fixture(false);
  const client = new ConversationIpcClient({ kind: 'repository', repositoryDirectory: repository }, undefined, {
    port: createTuiConversationPort(f.directory, { async deliver() { return { kind: 'delivered' }; } }), reconnect: false,
  });
  cleanups.push(async () => { client.close(); });

  await client.connect();
  await vi.waitFor(() => expect(client.getSnapshot().readStatus).toBe('complete'));
  expect(client.getSnapshot().state?.assignment).toEqual({ kind: 'repository', repositoryDirectory: repository });
  expect(await readDaemonIpcState(f.directory)).toBeDefined();
  expect(doubles.spawn).toHaveBeenCalledTimes(1);
});

it.each([true, false])('keeps saved work when the idle scan starts before saving: %s', async (scanBeforeSave) => {
  const directory = getGlobalConfigDir();
  const repository = join(directory, 'repository');
  await mkdir(join(repository, '.takt'), { recursive: true });
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  const f = await fixture();
  const daemon = await f.daemon();
  await daemon.watchers.close();
  const reached = deferred<boolean>();
  const resume = deferred<void>();
  const hasWork = FileDaemonWatchSource.prototype.hasWork;
  const observed: boolean[] = [];
  vi.spyOn(FileDaemonWatchSource.prototype, 'hasWork').mockImplementationOnce(async function (this: FileDaemonWatchSource, files) {
    const result = await hasWork.call(this, files);
    observed.push(result);
    reached.resolve(result);
    await resume.promise;
    return result;
  });
  const taskPath = join(repository, '.takt', 'tasks.yaml');
  const tasks = [{ name: 'task', status: 'running', created_at: '2026-11-03T00:00:00Z', started_at: null, completed_at: null }];
  let checking: Promise<void> | undefined;
  try {
    if (scanBeforeSave) { checking = f.idleAfter(1000); expect(await reached.promise).toBe(false); }
    const socket = await lifecycle.ensureDaemon({ retainConnection: true });
    cleanups.push(async () => { socket.destroy(); });
    const client = new Client(socket);
    const selected = await createTuiConversationPort(directory, { async deliver() { return { kind: 'delivered' }; } })
      .resolve({ kind: 'repository', repositoryDirectory: repository });
    const opened = (await client.request('open', selected)).result!;
    await client.items(opened.read.transferId);
    await writeFile(taskPath, JSON.stringify({ tasks }));
    expect(await readWatchTasks(repository)).toEqual(tasks);
    await client.request('detach', { attachmentId: opened.attachmentId });
    expect(daemon.input.attachmentCount).toBe(0);
    if (!scanBeforeSave) { checking = f.idleAfter(1000); expect(await reached.promise).toBe(true); }
    resume.resolve();
    await checking;
    expect(observed).toEqual([!scanBeforeSave]);
    expect(f.runner.closed).toBe(false);
    await f.idleAfter(500);
    expect(f.runner.closed).toBe(false);
    await writeFile(taskPath, '{"tasks":[]}');
    expect(await readWatchTasks(repository)).toEqual([]);
    await f.stopWhenIdle();
  } finally { resume.resolve(); await checking; }
});
