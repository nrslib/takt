import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getGlobalConfigDir } from '../../infra/config/paths.js';
import { isDaemonOwnerRunning, readDaemonOwner, removeDaemonOwner, type DaemonOwner } from '../../infra/daemon/owner.js';
import { packageVersion } from '../../shared/package-info.js';
import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
import { createLogger } from '../../shared/utils/debug.js';
import { ensurePrivateDirectory, readPrivateFile } from '../../infra/daemon/privateFile.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { connectConversationIpc } from './conversationReadiness.js';
import type { Socket } from 'node:net';

// 1 操作の I/O 期限。daemon の生存確認や IPC の 1 回の待ちに使う。
const PROCESS_WAIT_MS = 5_000;
// 起動確認の期限。daemon は登録を終えたあとも、会話の復元などの準備を終えるまで IPC に応答しない。
// この準備は 1 操作の期限を超えることがあるため、起動確認だけは別の期限で待つ。
const STARTUP_WAIT_MS = 30_000;
// 子の終了猶予（5秒）に加え、強制終了・保存・watcher/IPC の後片付けを待つ。
const STOP_WAIT_MS = 30_000;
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
  connect = connectConversationIpc): Promise<Socket | 'exited' | 'not-ready'> {
  const deadline = Date.now() + PROCESS_WAIT_MS;
  while (Date.now() < deadline) {
    if (!await isDaemonOwnerRunning(owner, io())) return 'exited';
    const socket = await connect(directory, owner);
    if (socket !== undefined) return socket;
    await delay(PROCESS_POLL_MS);
  }
  return 'not-ready';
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
  await removeDaemonOwner(directory, owner, io());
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
      const ready = await waitForDaemonConnection(directory, owner);
      if (typeof ready !== 'string') return handoff(ready);
      if (ready === 'exited') await removeDaemonOwner(directory, owner, io());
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
  const ready = await waitForDaemonConnection(directory, owner, connectDirectorIpc);
  if (typeof ready === 'string') throw new Error('Daemon IPC readiness was not confirmed');
  return ready;
}

async function startDaemon(directory: string, cliPath: string, mode: 'managed' | 'independent'): Promise<ConnectedDaemon> {
  const args = mode === 'independent' ? [cliPath, '--resident'] : [cliPath];
  const connect = mode === 'independent' ? connectDirectorIpc : connectConversationIpc;
  const logs = join(directory, 'logs');
  await ensurePrivateDirectory(logs);
  const logPath = join(logs, `daemon-start-${randomUUID()}.log`);
  const descriptor = await open(logPath, 'wx', 0o600);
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
  const deadline = Date.now() + STARTUP_WAIT_MS;
  while (Date.now() < deadline) {
    const started = await readDaemonOwner(directory);
    // A concurrent owner can win registration even if this child has already exited.
    if (started !== undefined && await isDaemonOwnerRunning(started, io())
      && (mode === 'independent' || started.pid === child.pid || await isCurrentInstallation(started, cliPath))) {
      const socket = await connect(directory, started);
      if (socket !== undefined) {
        log.info('Daemon startup confirmed', { pid: started.pid });
        return { owner: started, socket };
      }
    } else if (child.exitCode !== null || child.signalCode !== null) {
      break;
    }
    await delay(PROCESS_POLL_MS);
  }
  throw new Error(`Daemon startup was not confirmed${await startupFailureDetail(logPath, child)}`);
}

/** 起動確認に失敗した理由を、子の終了状態と起動ログの末尾から組み立てる。読み取りの失敗は原因究明を妨げない。 */
async function startupFailureDetail(logPath: string, child: ReturnType<typeof spawn>): Promise<string> {
  const state = child.exitCode !== null ? `exit code ${child.exitCode}`
    : child.signalCode !== null ? `signal ${child.signalCode}` : 'still running';
  const logged = await Promise.resolve(readPrivateFile(logPath, 16 * 1024)).catch(() => undefined);
  const tail = logged?.toString('utf8').trim().slice(-800);
  return ` (log: ${logPath}, child: ${state}${tail === undefined || tail === '' ? '' : `, log tail: ${tail}`})`;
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
