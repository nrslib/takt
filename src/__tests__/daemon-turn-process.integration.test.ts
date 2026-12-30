import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import * as spawnModule from '../shared/utils/spawn.js';
import { resolveSystem32ExecutablePath } from '../shared/utils/executable-path.js';
import { createTurnProcessHost } from '../features/daemon/turnProcessHost.js';
import { parseTurnProcessMessage, type DaemonProcessMessage, type TurnProcessMessage } from '../core/daemon/processProtocol.js';
import { conversationId } from '../infra/conversations/identity.js';
import { deferred, turnStart } from './helpers/daemon-turn.js';

const windows = process.platform === 'win32';
const exitTimeout = 8_000;
const startupTimeout = 10_000;

async function expectConnectedAfterAcknowledgement(child: ChildProcess): Promise<void> {
  const disconnected = vi.fn();
  child.once('disconnect', disconnected);
  try {
    await delay(100);
    expect(disconnected).not.toHaveBeenCalled();
    expect(child.connected).toBe(true);
  } finally { child.off('disconnect', disconnected); }
}

it('executes the real IPC entry without a provider and acknowledges shutdown', async () => {
  const configDirectory = await mkdtemp(join(tmpdir(), 'takt-turn-child-'));
  const managed = spawnModule.spawnManagedProcess(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../app/daemon-turn/index.ts', import.meta.url))], {
    cwd: process.cwd(), shell: false, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, TAKT_CONFIG_DIR: configDirectory, TAKT_SLACK_APP_TOKEN: undefined, TAKT_SLACK_BOT_TOKEN: undefined },
  }, undefined);
  const envelope = { protocolVersion: 1 as const, launchId: 'real-child' };
  const messages: TurnProcessMessage[] = [];
  const pending = new Map<string, ReturnType<typeof deferred<TurnProcessMessage>>>();
  let stderr = '';
  managed.child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString(); });
  managed.child.on('message', (value: unknown) => {
    const message = parseTurnProcessMessage(value, envelope.launchId);
    messages.push(message); pending.get(message.kind)?.resolve(message);
  });
  const exit = managed.wait();
  const wait = (kind: string) => {
    const response = deferred<TurnProcessMessage>(); pending.set(kind, response);
    return Promise.race([response.promise, exit.then(() => { throw new Error(`Child exited before ${kind}: ${stderr}`); })]);
  };
  const send = (message: DaemonProcessMessage) => new Promise<void>((resolve, reject) => {
    managed.child.send(message, (error: Error | null) => { if (error !== null) reject(error); else resolve(); });
  });
  try {
    const start = turnStart(); start.state.assignment = { kind: 'daemon' };
    start.turn.conversationId = conversationId(start.state.assignment); start.event.conversationId = start.turn.conversationId;
    // A proposal command is rejected before runtime/provider preparation, exercising the actual business boundary.
    start.event.event = { kind: 'human_command', command: { kind: 'propose_summary', conversationId: start.turn.conversationId,
      summary: { objective: 'goal', acceptanceCriteria: ['criterion'], constraints: [], outOfScope: [] } }, speaker: { namespace: 'human', id: 'test' } };
    const ready = wait('ready');
    await send({ ...envelope, kind: 'initialize', conversationId: start.turn.conversationId,
      assignment: start.state.assignment, configDirectory });
    await ready;
    expect(messages.map((message) => message.kind)).toEqual(['ready']);
    const finished = wait('turn_finished');
    await send({ ...envelope, kind: 'start_turn', input: start });
    expect(await finished).toMatchObject({ turn: start.turn, outcome: { kind: 'completed', result: { kind: 'error', code: 'invalid_input' } } });
    await send({ ...envelope, kind: 'result_committed', turn: start.turn });
    const stopped = wait('shutdown_complete');
    await send({ ...envelope, kind: 'shutdown' });
    await stopped;
    if (windows) {
      await expectConnectedAfterAcknowledgement(managed.child);
      await managed.terminate();
    } else {
      expect(await exit).toEqual({ code: 0, signal: null });
    }
  } finally {
    await managed.terminate();
    await rm(configDirectory, { recursive: true, force: true });
  }
}, 40_000);

// SDK などが閉じ忘れたハンドルの代わり。これだけでイベントループは空にならない。
const strayHandle = 'data:text/javascript,import{createServer}from"node:http";createServer(()=>{}).listen(0,"127.0.0.1");';

// Windows では SIGTERM が強制終了になり、切断後に残ったハンドルの処理は #353 で扱う。
for (const trigger of ['SIGTERM', 'disconnect'] as const) {
  const reason = trigger === 'SIGTERM' ? 'Windows sends a forced termination' : 'Windows IPC loss with a retained handle, j5ik2o/takt#353';
  it.skipIf(windows)(`${windows ? `[${reason}] ` : ''}exits after ${trigger} even with a stray handle`, async () => {
    const configDirectory = await mkdtemp(join(tmpdir(), 'takt-turn-child-'));
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', strayHandle,
      fileURLToPath(new URL('../app/daemon-turn/index.ts', import.meta.url))], {
      cwd: process.cwd(), stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, TAKT_CONFIG_DIR: configDirectory, TAKT_SLACK_APP_TOKEN: undefined, TAKT_SLACK_BOT_TOKEN: undefined },
    });
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => { resolve({ code, signal }); });
    });
    try {
      const ready = deferred<void>();
      child.on('message', (value: unknown) => { if (parseTurnProcessMessage(value, 'stray-child').kind === 'ready') ready.resolve(); });
      const assignment = { kind: 'daemon' as const };
      child.send({ protocolVersion: 1, launchId: 'stray-child', kind: 'initialize', conversationId: conversationId(assignment),
        assignment, configDirectory } satisfies DaemonProcessMessage);
      await Promise.race([ready.promise, exit.then(() => { throw new Error('Child exited before ready'); })]);
      if (trigger === 'SIGTERM') child.kill('SIGTERM');
      else child.disconnect();
      const result = await Promise.race([exit, delay(10_000).then(() => 'still running' as const)]);
      // 切断では完了通知を送れないため、終了コードは 1 になる。
      expect(result).toEqual({ code: trigger === 'SIGTERM' ? 0 : 1, signal: null });
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit; }
      await rm(configDirectory, { recursive: true, force: true });
    }
  }, 30_000);
}

// 本物の入口（daemon-turn/index.ts）を起動し、turnBusiness.js だけを中断に応じない業務に差し替える。
const abortIgnoringBusiness = new URL('./fixtures/abort-ignoring-turn-business.ts', import.meta.url).href;
const replaceTurnBusiness = `data:text/javascript,${encodeURIComponent(`import{register}from"node:module";register("data:text/javascript,"+encodeURIComponent(${JSON.stringify(
  `export async function resolve(specifier,context,next){if(/\\/daemonTurn\\/turnBusiness\\.[jt]s$/.test(specifier))return{url:${JSON.stringify(abortIgnoringBusiness)},shortCircuit:true};return next(specifier,context);}`,
)}));`)}`;

for (const { trigger, holdsHandle } of [
  { trigger: 'SIGTERM', holdsHandle: true },
  { trigger: 'disconnect', holdsHandle: true },
  { trigger: 'disconnect', holdsHandle: false },
] as const) {
  const skip = windows && holdsHandle;
  const reason = trigger === 'SIGTERM' ? 'Windows sends a forced termination' : 'Windows IPC loss with a retained handle, j5ik2o/takt#353';
  it.skipIf(skip)(`${skip ? `[${reason}] ` : ''}exits with failure after ${trigger} while the turn ignores abort (holds handle: ${holdsHandle})`, async () => {
    const configDirectory = await mkdtemp(join(tmpdir(), 'takt-turn-child-'));
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', replaceTurnBusiness,
      fileURLToPath(new URL('../app/daemon-turn/index.ts', import.meta.url))], {
      cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, HOME: configDirectory, TAKT_CONFIG_DIR: configDirectory, TAKT_SLACK_APP_TOKEN: undefined, TAKT_SLACK_BOT_TOKEN: undefined,
        TAKT_TEST_TURN_HOLDS_HANDLE: holdsHandle ? '1' : '0' },
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString(); });
    const stderrEnd = child.stderr === null
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
        child.stderr!.once('end', resolve);
        child.stderr!.once('close', resolve);
      });
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => { resolve({ code, signal }); });
    });
    // Node では child.disconnect() 後に child の close が発火しないことがあるため、exit と stderr の end を両方待つ。
    const exitedWithStderr = Promise.all([exit, stderrEnd]).then(([result]) => result);
    const envelope = { protocolVersion: 1 as const, launchId: 'abort-ignoring-child' };
    const seen = new Map<string, ReturnType<typeof deferred<void>>>([['ready', deferred<void>()], ['turn_progress', deferred<void>()]]);
    child.on('message', (value: unknown) => { seen.get(parseTurnProcessMessage(value, envelope.launchId).kind)?.resolve(); });
    const reach = (kind: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        seen.get(kind)!.promise,
        exitedWithStderr.then(() => { throw new Error(`Child exited before ${kind}: ${stderr}`); }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { reject(new Error(`Timed out waiting for ${kind}: ${stderr}`)); }, startupTimeout);
        }),
      ]).finally(() => { clearTimeout(timer); });
    };
    try {
      const start = turnStart();
      child.send({ ...envelope, kind: 'initialize', conversationId: start.turn.conversationId,
        assignment: start.state.assignment, configDirectory } satisfies DaemonProcessMessage);
      await reach('ready');
      child.send({ ...envelope, kind: 'start_turn', input: start } satisfies DaemonProcessMessage);
      await reach('turn_progress');
      // 親の daemon が先に落ちた後の状況（IPC 切断、その後の SIGTERM）: 誰も SIGKILL しない。親と同じ 5 秒の猶予に 3 秒の余裕を足して待つ。
      if (trigger === 'SIGTERM') child.kill('SIGTERM');
      else child.disconnect();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        exitedWithStderr,
        new Promise<'still running'>((resolve) => { timer = setTimeout(() => { resolve('still running'); }, exitTimeout); }),
      ]).finally(() => { clearTimeout(timer); });
      expect(result).toEqual({ code: 1, signal: null });
      if (!windows) expect(stderr).toContain('Turn process cleanup timed out');
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit; }
      await rm(configDirectory, { recursive: true, force: true });
    }
  }, 30_000);
}

// 親が落ちたあと、ターン用プロセスのグループに残った子孫（detached なしで起こされた子）を、ターン用プロセスが終わる前に止める。
// 実物と同じく detached: true で起動してグループを率いさせ、cwd と設定ディレクトリは隔離済み tmpdir() 配下にする。
// cwd が変わるので tsx は絶対 URL で読み込む。
const tsxLoader = new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
const descendantSpawningBusiness = new URL('./fixtures/descendant-spawning-turn-business.ts', import.meta.url).href;
const replaceWithDescendantSpawningBusiness = `data:text/javascript,${encodeURIComponent(`import{register}from"node:module";register("data:text/javascript,"+encodeURIComponent(${JSON.stringify(
  `export async function resolve(specifier,context,next){if(/\\/daemonTurn\\/turnBusiness\\.[jt]s$/.test(specifier))return{url:${JSON.stringify(descendantSpawningBusiness)},shortCircuit:true};return next(specifier,context);}`,
)}));`)}`;

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
  // init のないコンテナなどでは、止まった孤児が回収されずゾンビとして残り、kill(pid, 0) は成功し続ける。
  // コンテナの ps は -p を受け付けないことがあるため /proc を読む。/proc がない OS では kill の結果だけで判断する。
  try { return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
}

function killQuietly(target: number): void {
  try { process.kill(target, 'SIGKILL'); } catch (error) {
    // ESRCH: もういない。EPERM: macOS で未回収ゾンビだけのグループ。
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH' && code !== 'EPERM') throw error;
  }
}

it.skipIf(windows).each([
  // 期限切れの exit(1) の直前にグループへ SIGTERM を送る。直す前は子が残る。
  { name: 'the turn ignores abort and the deadline fires', abort: 'ignore', dropsSigtermListeners: false, ignoresSigterm: false, timesOut: true },
  // 後片付けが shutdown_complete を送れずに期限より前に exit(1) する。期限切れのときだけ送る形では子が残る。
  { name: 'the turn honors abort but cleanup fails before the deadline', abort: 'honor', dropsSigtermListeners: false, ignoresSigterm: false, timesOut: false },
  // SDK が SIGTERM のリスナーを外していても、自分に届く SIGTERM でシグナル終了にならない（終了コード 1 のまま）。
  { name: 'the turn ignores abort after its SIGTERM listeners were removed', abort: 'ignore', dropsSigtermListeners: true, ignoresSigterm: false, timesOut: true },
  // SIGTERM で終わらずグループへ送り直す子も、ターン用プロセスが先に終わった後に SIGKILL で止まる。直す前は子が残る。
  { name: 'a descendant ignores SIGTERM', abort: 'honor', dropsSigtermListeners: false, ignoresSigterm: true, timesOut: false },
  // PATH に sleep がなくても SIGKILL は届く。直す前は子が残る。
  { name: 'PATH has no sleep for the last SIGKILL', abort: 'honor', dropsSigtermListeners: false, ignoresSigterm: true, timesOut: false, path: '/nonexistent' },
] as const)('signals its own process group before exiting when the parent is gone and $name', async ({ abort, dropsSigtermListeners, ignoresSigterm, timesOut, path }) => {
  const configDirectory = await mkdtemp(join(tmpdir(), 'takt-turn-child-'));
  const child = spawn(process.execPath, ['--import', tsxLoader, '--import', replaceWithDescendantSpawningBusiness,
    fileURLToPath(new URL('../app/daemon-turn/index.ts', import.meta.url))], {
    cwd: configDirectory, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, HOME: configDirectory, TAKT_CONFIG_DIR: configDirectory, TAKT_SLACK_APP_TOKEN: undefined, TAKT_SLACK_BOT_TOKEN: undefined,
      TAKT_TEST_TURN_ABORT: abort, TAKT_TEST_TURN_DROPS_SIGTERM_LISTENERS: dropsSigtermListeners ? '1' : '0',
      TAKT_TEST_TURN_CHILD_IGNORES_SIGTERM: ignoresSigterm ? '1' : '0', PATH: path ?? process.env.PATH },
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString(); });
  const stderrEnd = child.stderr === null
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
      child.stderr!.once('end', resolve);
      child.stderr!.once('close', resolve);
    });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => { resolve({ code, signal }); });
  });
  const exitedWithStderr = Promise.all([exit, stderrEnd]).then(([result]) => result);
  const envelope = { protocolVersion: 1 as const, launchId: 'descendant-spawning-child' };
  const ready = deferred<void>();
  const descendantReported = deferred<number>();
  child.on('message', (value: unknown) => {
    const message = parseTurnProcessMessage(value, envelope.launchId);
    if (message.kind === 'ready') ready.resolve();
    if (message.kind === 'turn_progress' && typeof message.message === 'string' && message.message.startsWith('descendants:')) {
      descendantReported.resolve(Number(message.message.slice('descendants:'.length)));
    }
  });
  const reach = <T>(kind: string, promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      promise,
      exitedWithStderr.then(() => { throw new Error(`Child exited before ${kind}: ${stderr}`); }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { reject(new Error(`Timed out waiting for ${kind}: ${stderr}`)); }, 10_000);
      }),
    ]).finally(() => { clearTimeout(timer); });
  };
  let descendant: number | undefined;
  try {
    const start = turnStart();
    child.send({ ...envelope, kind: 'initialize', conversationId: start.turn.conversationId,
      assignment: start.state.assignment, configDirectory } satisfies DaemonProcessMessage);
    await reach('ready', ready.promise);
    child.send({ ...envelope, kind: 'start_turn', input: start } satisfies DaemonProcessMessage);
    descendant = await reach('descendant', descendantReported.promise);
    expect(isProcessRunning(descendant)).toBe(true);
    // 親の daemon が落ちた状況: IPC が切れ、誰もグループを掃除しない。
    child.disconnect();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      exitedWithStderr,
      new Promise<'still running'>((resolve) => { timer = setTimeout(() => { resolve('still running'); }, 8_000); }),
    ]).finally(() => { clearTimeout(timer); });
    expect(result).toEqual({ code: 1, signal: null });
    if (timesOut) expect(stderr).toContain('Turn process cleanup timed out');
    else expect(stderr).not.toContain('Turn process cleanup timed out');
    const reportedDescendant = descendant;
    await vi.waitFor(() => { expect(isProcessRunning(reportedDescendant)).toBe(false); }, { timeout: 10_000, interval: 50 });
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit; }
    if (child.pid !== undefined) killQuietly(-child.pid);
    if (descendant !== undefined) killQuietly(descendant);
    await rm(configDirectory, { recursive: true, force: true });
  }
}, 30_000);

it('the real host stops the turn and its descendants on shutdown', async () => {
  const configDirectory = await mkdtemp(join(tmpdir(), 'takt-turn-host-'));
  const started = deferred<void>();
  const exited = deferred<spawnModule.ManagedProcessExit>();
  const errors: unknown[] = [];
  let managed: ReturnType<typeof spawnModule.spawnManagedProcess> | undefined;
  let acknowledged = false;
  let stoppedByHost = false;
  let treeStopped = false;
  let stderr = '';
  let descendants: number[] = [];
  let descendantsAtExit: number[] = [];
  const spawnManagedProcessOriginal = spawnModule.spawnManagedProcess;
  const spy = vi.spyOn(spawnModule, 'spawnManagedProcess').mockImplementation((command, args, options, signal, lifecycle) => {
    const child = spawnManagedProcessOriginal(command, args, { ...options, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }, signal, lifecycle);
    managed = child;
    child.child.once('exit', (code, signal) => {
      if (!windows) descendantsAtExit = descendants.filter(isProcessRunning);
      exited.resolve({ code, signal });
    });
    child.child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString(); });
    child.child.on('message', (message) => {
      if (typeof message === 'object' && message !== null && 'kind' in message && message.kind === 'shutdown_complete') acknowledged = true;
    });
    const terminate = child.terminate.bind(child);
    child.terminate = () => {
      stoppedByHost ||= acknowledged && child.child.exitCode === null && child.child.signalCode === null;
      return terminate();
    };
    return child;
  });
  const host = createTurnProcessHost({ configDirectory, onError: (error) => { errors.push(error); }, bus: {
    request: async () => { throw new Error('Fixture requested external work'); },
    post: async (message) => {
      if (message.kind === 'turn_progress' && typeof message.message === 'string' && message.message.startsWith('descendants:')) {
        descendants = message.message.slice('descendants:'.length).split(',').map(Number);
        started.resolve();
      }
    },
  } });
  const originalNodeOptions = process.env.NODE_OPTIONS;
  const originalAbort = process.env.TAKT_TEST_TURN_ABORT;
  const originalGrandchild = process.env.TAKT_TEST_TURN_SPAWNS_GRANDCHILD;
  const originalDelayedChildShutdown = process.env.TAKT_TEST_TURN_DELAYED_CHILD_SHUTDOWN;
  try {
    process.env.NODE_OPTIONS = `--import=${tsxLoader} --import=${replaceWithDescendantSpawningBusiness}`;
    process.env.TAKT_TEST_TURN_ABORT = 'honor';
    process.env.TAKT_TEST_TURN_SPAWNS_GRANDCHILD = windows ? '1' : '0';
    process.env.TAKT_TEST_TURN_DELAYED_CHILD_SHUTDOWN = windows ? '0' : '1';
    host.start(turnStart(), new AbortController().signal);
    const timer = new AbortController();
    try {
      await Promise.race([
        started.promise,
        managed?.waitForExit().then(() => {
          throw new Error(`Host stopped before the fixture tree started: ${stderr}`);
        }) ?? new Promise<never>(() => {}),
        delay(startupTimeout, undefined, { signal: timer.signal }).then(() => { throw new Error(`Host did not start the fixture tree: ${stderr}`); }),
      ]);
    } finally { timer.abort(); }
    expect(descendants).toHaveLength(windows ? 2 : 1);
    expect(descendants.every(isProcessRunning)).toBe(true);
    const pid = managed?.child.pid;
    if (pid === undefined) throw new Error('Turn process PID was not recorded');
    const closeTimer = new AbortController();
    try {
      await Promise.race([
        host.close(),
        delay(exitTimeout, undefined, { signal: closeTimer.signal }).then(() => { throw new Error(`Host shutdown timed out: ${stderr}`); }),
      ]);
    } finally { closeTimer.abort(); }
    expect(errors).toEqual([]);
    if (windows) expect(stoppedByHost).toBe(true);
    const exitTimer = new AbortController();
    const result = await Promise.race([
      exited.promise,
      delay(exitTimeout, 'still running' as const, { signal: exitTimer.signal }),
    ]).finally(() => { exitTimer.abort(); });
    expect(result).not.toBe('still running');
    if (windows) expect(result).not.toEqual({ code: 0, signal: null });
    else {
      expect(result).toEqual({ code: 0, signal: null });
      expect(descendantsAtExit).toEqual([]);
    }
    expect([pid, ...descendants].some(isProcessRunning)).toBe(false);
    treeStopped = true;
    if (windows) console.info('Windows host stopped the live turn and both descendants', result);
  } finally {
    for (const [key, value] of [
      ['NODE_OPTIONS', originalNodeOptions], ['TAKT_TEST_TURN_ABORT', originalAbort],
      ['TAKT_TEST_TURN_SPAWNS_GRANDCHILD', originalGrandchild],
      ['TAKT_TEST_TURN_DELAYED_CHILD_SHUTDOWN', originalDelayedChildShutdown],
    ]) {
      if (value === undefined) delete process.env[key!];
      else process.env[key!] = value;
    }
    spy.mockRestore();
    try {
      if (!treeStopped) {
        const root = managed?.child;
        if (root?.pid !== undefined && root.exitCode === null && root.signalCode === null) {
          try {
            if (windows) {
              spawnSync(resolveSystem32ExecutablePath('taskkill.exe'), ['/pid', String(root.pid), '/T', '/F'], {
                stdio: 'ignore', windowsHide: true, timeout: exitTimeout,
              });
            } else killQuietly(-root.pid);
          } finally { killQuietly(root.pid); }
        }
      }
    }
    finally {
      if (!treeStopped) for (const descendant of descendants.reverse()) killQuietly(descendant);
      await rm(configDirectory, { recursive: true, force: true });
    }
  }
}, 50_000);
