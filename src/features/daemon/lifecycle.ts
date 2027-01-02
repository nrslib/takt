import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DAEMON_SAVE_WAIT_MS } from '../../core/daemon/io.js';
import { getGlobalConfigDir } from '../../infra/config/paths.js';
import { isDaemonOwnerRunning, readDaemonOwner, readDaemonStartupDeadline, removeDaemonOwner, type DaemonOwner } from '../../infra/daemon/owner.js';
import { packageVersion } from '../../shared/package-info.js';
import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
import { createLogger } from '../../shared/utils/debug.js';
import { ensurePrivateDirectory } from '../../infra/daemon/privateFile.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { connectConversationIpc } from './conversationReadiness.js';
import type { Socket } from 'node:net';

const PROCESS_WAIT_MS = 5_000;
// The child saves its owner between the initial process check and the IPC readiness check.
const START_WAIT_MS = PROCESS_WAIT_MS + DAEMON_SAVE_WAIT_MS + PROCESS_WAIT_MS;
// 受付保存と子側の owner 削除は直列。残りの猶予は子の終了や IPC の後片付けに使う。
const STOP_WAIT_MS = 2 * DAEMON_SAVE_WAIT_MS + 30_000;
const PROCESS_POLL_MS = 50;
const log = createLogger('daemon');
const io = () => ({ signal: new AbortController().signal, timeoutMs: PROCESS_WAIT_MS });
export const daemonEntryPath = (): string => fileURLToPath(new URL('../../app/daemon/index.js', import.meta.url));

function daemonEnvironment(): NodeJS.ProcessEnv {
  return buildChildProcessEnv(process.env, { executionEnvironmentSnapshot: {} });
}

/**
 * daemon が起動時に記録した実パスと、呼出し側のパスが今指している実体を比べる。
 * 記録側は解決し直さない。起動後にその場所が別の配置へのリンクに置き換わると、古い daemon を新しい配置と取り違えるため。
 */
async function isCurrentInstallation(owner: DaemonOwner, cliPath: string): Promise<boolean> {
  if (owner.version !== packageVersion) return false;
  return owner.cliPath === cliPath || owner.cliPath === await realpath(cliPath);
}

function connectDirectorIpc(directory: string, owner: DaemonOwner): Promise<Socket | undefined> {
  return connectConversationIpc(directory, owner, 'director');
}

async function waitForDaemonConnection(directory: string, owner: DaemonOwner,
  connect: typeof connectConversationIpc, deadline: number, followStartupProgress: boolean,
): Promise<{ socket: Socket } | { kind: 'exited' | 'not-ready'; deadline: number }> {
  for (;;) {
    if (followStartupProgress) {
      const startupDeadline = await readDaemonStartupDeadline(directory, owner);
      if (startupDeadline !== undefined) deadline = Math.max(deadline, startupDeadline);
    }
    if (Date.now() >= deadline) return { kind: 'not-ready', deadline };
    if (!await isDaemonOwnerRunning(owner, io())) return { kind: 'exited', deadline };
    const socket = await connect(directory, owner);
    if (socket !== undefined) return { socket };
    await delay(PROCESS_POLL_MS);
  }
}

export async function stopDaemon(): Promise<void> {
  return stopDaemonInDirectory(resolve(getGlobalConfigDir()));
}

async function stopDaemonInDirectory(directory: string): Promise<void> {
  const owner = await readDaemonOwner(directory);
  if (owner === undefined) return;
  if (await isDaemonOwnerRunning(owner, io())) {
    try { process.kill(owner.pid, 'SIGTERM'); }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
    }
    const deadline = Date.now() + STOP_WAIT_MS;
    while (await isDaemonOwnerRunning(owner, io())) {
      if (Date.now() >= deadline) throw new Error(`Daemon did not stop (PID ${owner.pid})`);
      await delay(PROCESS_POLL_MS);
    }
  }
  await removeDaemonOwner(directory, owner, new AbortController().signal);
  log.info('Daemon exit confirmed', { pid: owner.pid });
}

export function ensureDaemon(options: { retainConnection: true; configDirectory?: string }): Promise<Socket>;
export function ensureDaemon(): Promise<void>;
export async function ensureDaemon(options?: { retainConnection: true; configDirectory?: string }): Promise<Socket | void> {
  const handoff = (socket: Socket): Socket | void => {
    if (options?.retainConnection) return socket;
    socket.destroy();
  };
  const directory = await resolveDaemonConfigDirectory(options?.configDirectory ?? getGlobalConfigDir());
  const cliPath = daemonEntryPath();
  const owner = await readDaemonOwner(directory);
  if (owner !== undefined && await isDaemonOwnerRunning(owner, io())) {
    if (await isCurrentInstallation(owner, cliPath)) {
      const ready = await waitForDaemonConnection(directory, owner, connectConversationIpc, Date.now() + PROCESS_WAIT_MS, true);
      if ('socket' in ready) return handoff(ready.socket);
      if (ready.kind === 'exited') await removeDaemonOwner(directory, owner, new AbortController().signal);
      if (await isDaemonOwnerRunning(owner, io())) throw new Error('Daemon IPC readiness was not confirmed');
    } else {
      if (owner.resident === true) {
        throw new Error(`Resident daemon version/CLI path mismatch (daemon: ${owner.version} at ${owner.cliPath}; manager: ${packageVersion} at ${cliPath}). Run "takt daemon stop", then restart it with the new version using "takt daemon --resident".`);
      }
      await stopDaemonInDirectory(directory);
    }
  }
  return handoff((await startDaemon(directory, cliPath, 'managed')).socket);
}

type ConnectedDaemon = { owner: DaemonOwner; socket: Socket };
const independentConnections = new Map<string, Promise<ConnectedDaemon>>();

/** Connects using the canonical configuration directory without replacing an existing daemon. */
export async function connectOrStartIndependentDaemon(directory: string): Promise<Socket> {
  const current = independentConnections.get(directory);
  if (current !== undefined) return attachToDaemon(directory, (await current).owner);

  const attempt = connectOrLaunchIndependentDaemon(directory);
  independentConnections.set(directory, attempt);
  try { return (await attempt).socket; }
  finally { independentConnections.delete(directory); }
}

async function connectOrLaunchIndependentDaemon(directory: string): Promise<ConnectedDaemon> {
  const owner = await readDaemonOwner(directory);
  if (owner !== undefined && await isDaemonOwnerRunning(owner, io())) {
    return { owner, socket: await attachToDaemon(directory, owner) };
  }
  return startDaemon(directory, daemonEntryPath(), 'independent');
}

async function attachToDaemon(directory: string, owner: DaemonOwner): Promise<Socket> {
  const ready = await waitForDaemonConnection(directory, owner, connectDirectorIpc, Date.now() + PROCESS_WAIT_MS, true);
  if ('socket' in ready) return ready.socket;
  throw new Error('Daemon IPC readiness was not confirmed');
}

async function startDaemon(directory: string, cliPath: string, mode: 'managed' | 'independent'): Promise<ConnectedDaemon> {
  const args = mode === 'independent' ? [cliPath, '--resident'] : [cliPath];
  const connect = mode === 'independent' ? connectDirectorIpc : connectConversationIpc;
  const logs = join(directory, 'logs');
  await ensurePrivateDirectory(logs);
  const descriptor = await open(join(logs, `daemon-start-${randomUUID()}.log`), 'wx', 0o600);
  let child: ReturnType<typeof spawn>;
  try {
    const env = daemonEnvironment();
    env.TAKT_CONFIG_DIR = directory;
    child = spawn(process.execPath, args, {
      cwd: directory, detached: true, shell: false, stdio: ['ignore', descriptor.fd, descriptor.fd], env,
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  } finally {
    await descriptor.close();
  }
  const startDeadline = Date.now() + START_WAIT_MS;
  let connectionDeadline: number | undefined;
  while (Date.now() < (connectionDeadline ?? startDeadline)) {
    const started = await readDaemonOwner(directory);
    // A concurrent owner can win registration even if this child has already exited.
    if (started !== undefined && await isDaemonOwnerRunning(started, io())
      && (mode === 'independent' || started.pid === child.pid || await isCurrentInstallation(started, cliPath))) {
      const ready = await waitForDaemonConnection(directory, started, connect, connectionDeadline ?? startDeadline, connectionDeadline === undefined);
      if ('socket' in ready) {
        log.info('Daemon startup confirmed', { pid: started.pid });
        return { owner: started, socket: ready.socket };
      }
      if (ready.kind === 'not-ready') break;
      // A replacement candidate can use the remaining wait but cannot extend it.
      connectionDeadline = ready.deadline;
    } else if (child.exitCode !== null || child.signalCode !== null) {
      break;
    }
    await delay(PROCESS_POLL_MS);
  }
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  throw new Error('Daemon startup was not confirmed; see the global logs directory');
}

/** 手動起動も daemon 専用入口に入り、端末・シグナル・終了状態を引き継ぐ。 */
export async function runDaemonForeground(resident: boolean): Promise<void> {
  const child = spawn(process.execPath, [daemonEntryPath(), ...(resident ? ['--resident'] : [])], { stdio: 'inherit', shell: false, env: daemonEnvironment() });
  const forward = (signal: NodeJS.Signals): void => { child.kill(signal); };
  const interrupt = (): void => forward('SIGINT');
  const terminate = (): void => forward('SIGTERM');
  process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)));
    });
    process.exitCode = code;
  } finally { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate); }
}
