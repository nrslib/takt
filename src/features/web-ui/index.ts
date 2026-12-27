import type { Server } from 'node:http';
import { getGlobalConfigDir } from '../../infra/config/paths.js';
import {
  executeCentralTaskActionWithNodeSpawn,
  launchWithNodeSpawn,
  requeueWithNodeSpawn,
  startCentralTaskActionConversation,
} from './launcher.js';
import { createWebUiServer, listenWebUiServer } from './server.js';
import { createWebChatService } from './chat.js';
import { createWebUiExitLogger, type WebUiExitEvent } from './exit-log.js';
import {
  acquireWebUiInstanceLock,
  stopWebUiInstance,
  WebUiAlreadyRunningError,
  WebUiStartupInterruptedError,
  type StopWebUiResult,
  type WebUiInstance,
} from './instance-lock.js';

export interface StartWebUiOptions {
  readonly port: number;
}

export interface StartedWebUi {
  readonly origin: string;
  readonly server: Server;
}

export type OpenedWebUi =
  | { readonly disposition: 'started'; readonly origin: string; readonly server: Server }
  | { readonly disposition: 'existing'; readonly instance: WebUiInstance };

function closeWebUiServer(server: Server | undefined): Promise<void> {
  if (server === undefined || !server.listening) return Promise.resolve();
  return new Promise((resolvePromise, rejectPromise) => {
    server.close((error) => {
      if (error) {
        rejectPromise(error);
        return;
      }
      resolvePromise();
    });
    // EventSource keeps HTTP connections open indefinitely. Stop accepting new
    // connections first, then close active UI streams so restart can complete.
    server.closeAllConnections();
  });
}

export async function startWebUi(options: StartWebUiOptions): Promise<StartedWebUi> {
  const globalConfigDirectory = getGlobalConfigDir();
  const lock = await acquireWebUiInstanceLock(globalConfigDirectory, options.port);
  let server: Server | undefined;
  let lockRelease: Promise<void> | undefined;
  let stopRequested = false;
  const chat = createWebChatService();
  const recordExit = createWebUiExitLogger(globalConfigDirectory);
  const releaseLock = () => {
    lockRelease ??= lock.release().finally(() => {
      // A stop caller waits for the lock to disappear, even if the log is slow.
      if (stopRequested) recordExit({ reason: 'stop-request' });
    });
    return lockRelease;
  };
  const close = (event: WebUiExitEvent) => {
    if (!server?.listening) return;
    if (event.reason === 'stop-request') {
      stopRequested = true;
    } else {
      recordExit(event);
    }
    void closeWebUiServer(server).catch(() => undefined);
  };
  const onSigint = () => close({ reason: 'signal', signal: 'SIGINT' });
  const onSigterm = () => close({ reason: 'signal', signal: 'SIGTERM' });
  const onSighup = () => {
    recordExit({ reason: 'signal', signal: 'SIGHUP' });
    // Restore the Unix default only when there is no other handler for this signal.
    if (process.platform !== 'win32' && process.listenerCount('SIGHUP') === 1) {
      process.off('SIGHUP', onSighup);
      process.kill(process.pid, 'SIGHUP');
    }
  };
  const onUncaughtException: NodeJS.UncaughtExceptionListener = (error, origin) => {
    if (process.listenerCount('uncaughtException') > 0 || process.hasUncaughtExceptionCaptureCallback()) return;
    recordExit({ reason: origin, error });
  };
  const removeExitListeners = () => {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.off('SIGHUP', onSighup);
    process.off('uncaughtExceptionMonitor', onUncaughtException);
  };
  try {
    server = await createWebUiServer({
      globalConfigDirectory,
      launch: (projectDirectory, request, registeredProject) => launchWithNodeSpawn({
        projectDirectory,
        globalConfigDirectory,
        ...(registeredProject === undefined ? {} : { registeredProject }),
        request,
      }),
      requeue: (projectDirectory, taskId, registeredProject) => requeueWithNodeSpawn({
        projectDirectory,
        globalConfigDirectory,
        ...(registeredProject === undefined ? {} : { registeredProject }),
        taskId,
      }),
      taskAction: (projectDirectory, taskId, action, input, conversationId, registeredProject, taskActionClaim) =>
        executeCentralTaskActionWithNodeSpawn({
          projectDirectory,
          globalConfigDirectory,
          ...(registeredProject === undefined ? {} : { registeredProject }),
          taskId,
          action,
          ...(input === undefined ? {} : { input }),
          ...(conversationId === undefined ? {} : { conversationId }),
          ...(taskActionClaim === undefined ? {} : { taskActionClaim }),
        }),
      taskActionConversation: (projectDirectory, taskId, action, registeredProject) =>
        startCentralTaskActionConversation({
          projectDirectory,
          globalConfigDirectory,
          ...(registeredProject === undefined ? {} : { registeredProject }),
          taskId,
          action,
          chat,
        }),
      chat,
      control: {
        token: lock.controlToken,
        onStopRequested: () => close({ reason: 'stop-request' }),
      },
    });
    server.once('close', () => {
      removeExitListeners();
      void releaseLock().catch(() => undefined);
    });
    const origin = await listenWebUiServer(server, options.port);
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    process.prependListener('SIGHUP', onSighup);
    process.on('uncaughtExceptionMonitor', onUncaughtException);

    await lock.publishOrigin(origin);
    if (!server.listening) throw new WebUiStartupInterruptedError();
    return { origin, server };
  } catch (error) {
    removeExitListeners();
    // Cleanup failures must not replace the error that prevented startup.
    await closeWebUiServer(server).catch(() => undefined);
    await releaseLock().catch(() => undefined);
    throw error;
  }
}

export async function openWebUi(options: StartWebUiOptions): Promise<OpenedWebUi> {
  try {
    const started = await startWebUi(options);
    return { disposition: 'started', ...started };
  } catch (error) {
    if (!(error instanceof WebUiAlreadyRunningError)) throw error;
    return { disposition: 'existing', instance: error.instance };
  }
}

export async function stopWebUi(): Promise<StopWebUiResult> {
  return stopWebUiInstance(getGlobalConfigDir());
}

export async function restartWebUi(options: StartWebUiOptions): Promise<StartedWebUi> {
  await stopWebUi();
  return startWebUi(options);
}
