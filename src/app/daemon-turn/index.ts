import '../environment.js';
import { createTurnProcessRuntime } from '../../features/daemonTurn/processRuntime.js';
import { createTurnBusiness } from '../../features/daemonTurn/turnBusiness.js';
import { TURN_SHUTDOWN_GRACE_MS } from '../../core/daemon/processProtocol.js';
import { openDaemonStorageDiagnostics } from '../../infra/daemon/diagnostics.js';

if (process.send === undefined) throw new Error('Turn process requires Node IPC');
let failing = false;
const fatal = (error: unknown): void => {
  if (failing) return;
  failing = true;
  process.stderr.write(`Turn process failed: ${error instanceof Error ? error.name : 'Error'}\n`);
  process.exitCode = 1;
  void runtime.disconnect().finally(() => { if (process.connected) process.disconnect(); }).catch(() => { process.exitCode = 1; });
};
let closeDiagnostics: (() => Promise<void>) | undefined;
const runtime = createTurnProcessRuntime({
  createBusiness(configDirectory, assignment) {
    closeDiagnostics = openDaemonStorageDiagnostics(configDirectory);
    return createTurnBusiness(configDirectory, assignment);
  },
  async closeDiagnostics() { await closeDiagnostics?.(); },
  onFatal: fatal,
  transport: { send: (message) => new Promise<void>((resolve, reject) => {
    if (!process.connected || process.send === undefined) { reject(new Error('Turn IPC disconnected')); return; }
    process.send(message, (error: Error | null) => { if (error !== null) reject(error); else resolve(); });
  }) },
});
process.on('message', (message: unknown) => {
  void runtime.receive(message).then(() => {
    if (typeof message === 'object' && message !== null && 'kind' in message && message.kind === 'shutdown'
      && process.connected && process.platform !== 'win32') process.disconnect();
  }).catch(fatal);
});
const CHILD_REAP_GRACE_MS = 1_000;
let stoppingPosix = false;
const exitAfter = (cleanup: Promise<void>): void => {
  const completed = cleanup.catch(fatal);
  if (process.platform === 'win32') {
    // The host owns tree termination on Windows. An interrupted turn must not exit successfully.
    process.exitCode = 1;
    return;
  }
  if (stoppingPosix) return;
  stoppingPosix = true;
  let groupSignaled = false;
  const stopGroup = (): void => {
    if (groupSignaled) return;
    groupSignaled = true;
    if (process.listenerCount('SIGTERM') === 0) process.on('SIGTERM', () => {});
    try { process.kill(-process.pid, 'SIGTERM'); } catch { /* not a leader */ }
    // 自然終了を待つ間に Node が子を回収する。閉じ忘れたハンドルが残る場合は打ち切る。
    setTimeout(() => process.exit(), CHILD_REAP_GRACE_MS).unref();
  };
  const deadline = setTimeout(() => {
    process.stderr.write('Turn process cleanup timed out\n');
    process.exitCode = 1;
    stopGroup();
  }, TURN_SHUTDOWN_GRACE_MS);
  void completed.finally(() => {
    clearTimeout(deadline);
    stopGroup();
  });
};
process.on('disconnect', () => { exitAfter(runtime.transportClosed()); });
process.on('SIGTERM', () => { exitAfter(runtime.disconnect().finally(() => { if (process.connected) process.disconnect(); })); });
