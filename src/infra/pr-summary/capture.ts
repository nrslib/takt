import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { PrSummaryCommand, PrSummaryConfig } from '../../core/models/config-types.js';
import { spawnManagedProcess, type ManagedProcess } from '../../shared/utils/spawn.js';
import { readPrivateFile } from '../daemon/privateFile.js';
import { goalGitText } from '../goals/git-command.js';
import { buildSummaryGitEnvironment, requireSummaryCommit } from './git.js';
import { isSummaryPng, normalizeSummaryRecording, RECORDING_KINDS, RECORDING_LIMIT, type SummaryMedia } from './media.js';

import { browserUnavailable, launchCaptureBrowser, playwrightUnavailable, takeScreenshots, type ScreenshotSettings } from './capture-browser.js';
import { checkApplicationReady, createCaptureProxy, UnverifiedCaptureConnection } from './capture-network.js';

interface BrowserSession {
  capture(pages: ScreenshotSettings['pages'], signal: AbortSignal): Promise<string[]>;
  close(): Promise<void>;
}

const SCREENSHOT_TIMEOUT = 20_000;
const RECORDING_TIMEOUT = 15_000;
let captureShutdownStarted = false;
const activeCaptures = new Map<AbortController, Promise<SummaryMedia>>();

function interruptSummaryCaptures(): void {
  for (const controller of activeCaptures.keys()) controller.abort();
}

export async function stopSummaryCaptures(): Promise<void> {
  captureShutdownStarted = true;
  interruptSummaryCaptures();
  await Promise.allSettled(activeCaptures.values());
}

interface CaptureSource {
  readonly project: string;
  readonly directory: string;
  readonly commit?: string;
}

interface CaptureRequest extends CaptureSource {
  readonly settings: PrSummaryConfig | undefined;
  readonly signal?: AbortSignal;
}

interface ActiveCapture extends CaptureSource {
  readonly signal: AbortSignal;
}

function captureEnv(home: string): NodeJS.ProcessEnv {
  const { PATH, Path, SystemRoot, TMPDIR, TEMP, TMP, LANG } = process.env;
  return { PATH, Path, SystemRoot, TMPDIR, TEMP, TMP, LANG: LANG ?? 'en_US.UTF-8',
    HOME: home, USERPROFILE: home, TERM: 'xterm-256color' };
}

function projectBrowserCache(): string | undefined {
  const env = process.env;
  const configured = env.PLAYWRIGHT_BROWSERS_PATH ?? env.npm_config_playwright_browsers_path ?? env.npm_package_config_playwright_browsers_path;
  if (configured === '0') return configured;
  if (configured) return resolve(env.INIT_CWD || process.cwd(), configured);
  switch (process.platform) {
    case 'darwin': return join(homedir(), 'Library', 'Caches', 'ms-playwright');
    case 'linux': return resolve(env.INIT_CWD || process.cwd(), env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ms-playwright');
    case 'win32': return resolve(env.INIT_CWD || process.cwd(), env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ms-playwright');
    default: return undefined;
  }
}

function missingExecutable(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function waitForReady(url: URL, group: number, signal: AbortSignal): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const ready = await checkApplicationReady(url, group, AbortSignal.any([signal, AbortSignal.timeout(1_000)]))
      .catch((error: unknown) => {
        if (error instanceof UnverifiedCaptureConnection) throw error;
        return false;
      });
    if (ready) return;
    await sleep(100, undefined, { signal });
  }
}

async function workerMessage(worker: ManagedProcess, signal: AbortSignal): Promise<{ kind?: string; screenshots?: unknown }> {
  const { child } = worker;
  const listening = new AbortController();
  try {
    return await Promise.race([
      once(child, 'message', { signal: AbortSignal.any([signal, listening.signal]) })
        .then(([message]) => typeof message === 'object' && message !== null ? message : {}),
      worker.waitForExit().then(() => ({})),
    ]);
  } finally {
    listening.abort();
  }
}

async function openProjectBrowser(project: string, proxy: string, env: NodeJS.ProcessEnv, lifetime: AbortSignal): Promise<BrowserSession> {
  const script = fileURLToPath(new URL('./capture-browser-worker.js', import.meta.url));
  lifetime.throwIfAborted();
  const worker = spawnManagedProcess(process.execPath, [script, project, proxy], {
    env: { ...env, PLAYWRIGHT_BROWSERS_PATH: projectBrowserCache() }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  }, undefined);
  const close = async () => {
    if (worker.child.connected) worker.child.disconnect();
    const deadline = new AbortController();
    const exited = await Promise.race([worker.waitForExit().then(() => true, () => true),
      sleep(2_000, false, { signal: deadline.signal }).catch(() => false)]).finally(() => deadline.abort());
    if (!exited && worker.child.pid !== undefined) await worker.terminate();
  };
  try {
    const { kind } = await workerMessage(worker, AbortSignal.any([lifetime, AbortSignal.timeout(7_000)]));
    if (kind !== 'ready') throw new Error(kind === 'browser-unavailable' ? browserUnavailable : playwrightUnavailable);
  } catch (error) {
    await close();
    throw error;
  }
  return {
    async capture(pages, signal) {
      const pending = workerMessage(worker, signal);
      worker.child.send(pages, () => {});
      const response = await pending;
      if (response.kind !== 'screenshots' || !Array.isArray(response.screenshots)
        || response.screenshots.length !== pages.length || !response.screenshots.every((value: unknown) =>
          typeof value === 'string' && value.length <= 2_796_204 && isSummaryPng(Buffer.from(value, 'base64')))) {
        throw new Error('Invalid project browser result');
      }
      return response.screenshots as string[];
    },
    close,
  };
}

async function openBrowser(project: string, proxy: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<BrowserSession> {
  const playwright = await import('playwright').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND') return undefined;
    throw new Error(playwrightUnavailable);
  });
  signal.throwIfAborted();
  if (playwright === undefined) return openProjectBrowser(project, proxy, env, signal);
  const browser = await launchCaptureBrowser(playwright.chromium, proxy, env).catch(() => { throw new Error(browserUnavailable); });
  return { capture: (pages, active) => takeScreenshots(browser, pages, active), close: () => browser.close() };
}

const unverifiedApplication = 'Screenshots skipped: the application connection could not be verified.';

async function captureScreenshots(
  project: string, directory: string, settings: ScreenshotSettings, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<{ screenshots: string[]; skipped?: string }> {
  const controller = new AbortController();
  const lifetime = AbortSignal.any([controller.signal, signal]);
  lifetime.throwIfAborted();
  let app: ManagedProcess | undefined;
  const proxy = await createCaptureProxy(() => app?.child.pid, settings.pages.map(({ url }) => new URL(url)), lifetime);
  let browser: BrowserSession | undefined;
  let close: Promise<void> | undefined;
  let active: AbortSignal | undefined;
  const closeBrowser = () => { if (browser !== undefined) close ??= browser.close().catch(() => undefined); };
  async function capture() {
    try {
      browser = await openBrowser(project, proxy.server, env, lifetime);
    } catch (error) {
      return { screenshots: [], skipped: error instanceof Error && error.message === browserUnavailable
        ? browserUnavailable : playwrightUnavailable };
    }
    active = AbortSignal.any([lifetime, AbortSignal.timeout(SCREENSHOT_TIMEOUT)]);
    active.addEventListener('abort', closeBrowser, { once: true });
    active.throwIfAborted();
    app = spawnManagedProcess(settings.command.executable, settings.command.args ?? [],
      { cwd: directory, env, stdio: 'ignore' }, active);
    const exited = app.waitForExit().then(() => 'exit' as const, () => 'exit' as const);
    try {
      if (app.child.pid === undefined) throw new Error('Application did not start');
      const ready = await Promise.race([waitForReady(new URL(settings.ready_url), app.child.pid, active).then(() => 'ready' as const), exited]);
      if (ready === 'exit') throw new Error('Application exited before readiness');
    } catch (error) {
      return { screenshots: [], skipped: error instanceof UnverifiedCaptureConnection ? unverifiedApplication
        : signal.aborted ? 'Screenshots cancelled.' : 'Screenshots skipped: application did not start.' };
    }
    try {
      const screenshots = await Promise.race([browser.capture(settings.pages, active), exited]);
      proxy.assertVerified();
      if (screenshots === 'exit') return { screenshots: [], skipped: 'Screenshots skipped: application exited during capture.' };
      return { screenshots };
    } catch {
      try {
        proxy.assertVerified();
      } catch {
        return { screenshots: [], skipped: unverifiedApplication };
      }
      return { screenshots: [], skipped: active.aborted ? 'Screenshot capture cancelled or timed out.' : 'Screenshots skipped: page capture or masking failed.' };
    }
  }

  let result: Awaited<ReturnType<typeof capture>>;
  let cleanup: PromiseSettledResult<void | undefined>[];
  try {
    result = await capture();
  } finally {
    active?.removeEventListener('abort', closeBrowser);
    controller.abort();
    closeBrowser();
    cleanup = await Promise.allSettled([
      app?.child.pid === undefined ? undefined : app.terminate(),
      proxy.close(),
      close,
    ]);
  }
  const failure = cleanup.find((entry) => entry.status === 'rejected');
  if (failure !== undefined) throw failure.reason;
  return result;
}

// asciinema's -c invokes a shell. Quote each argv element independently.
function recordingCommand(command: PrSummaryCommand): string {
  return [command.executable, ...command.args ?? []].map((value) => "'" + value.replaceAll("'", "'\\''") + "'").join(' ');
}

async function captureRecording(
  directory: string, command: PrSummaryCommand, output: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<string> {
  const active = AbortSignal.any([signal, AbortSignal.timeout(RECORDING_TIMEOUT)]);
  active.throwIfAborted();
  const recorder = spawnManagedProcess('asciinema', [
    'rec', '--headless', '--return', '--output-format', 'asciicast-v2', '-c', recordingCommand(command), output,
  ],
    { cwd: directory, env: { ...env, SHELL: '/bin/sh' }, stdio: 'ignore' }, active);
  try {
    const result = await recorder.wait();
    if (result.code !== 0) throw new Error('Recorder exited unsuccessfully');
    const bytes = await readPrivateFile(output, RECORDING_LIMIT);
    if (bytes === undefined) throw new Error('Recorder did not produce a recording');
    return normalizeSummaryRecording(bytes.toString('utf8'));
  } finally {
    if (recorder.child.pid !== undefined) await recorder.terminate();
  }
}

async function captureInDirectory(
  input: ActiveCapture, directory: string, temporary: string, settings: PrSummaryConfig,
): Promise<SummaryMedia> {
  const skipped: string[] = [];
  const recordings: Partial<Record<typeof RECORDING_KINDS[number], string>> = {};
  const env = captureEnv(temporary);
  const screen = settings.screenshot === undefined ? { screenshots: [] }
    : await captureScreenshots(input.project, directory, settings.screenshot, env, input.signal);
  if (screen.skipped !== undefined) skipped.push(screen.skipped);
  for (const kind of RECORDING_KINDS) {
    const command = settings.recording?.[kind];
    if (command === undefined) continue;
    try {
      recordings[kind] = await captureRecording(directory, command, join(temporary, kind + '.cast'), env, input.signal);
    } catch (error) {
      const reason = missingExecutable(error) ? 'asciinema is unavailable' : 'recording failed or was cancelled';
      skipped.push(kind.toUpperCase() + ' recording skipped: ' + reason + '.');
    }
  }
  return { screenshots: screen.screenshots, recordings, skipped };
}

async function collect(input: ActiveCapture, settings: PrSummaryConfig): Promise<SummaryMedia> {
  const temporary = await mkdtemp(join(tmpdir(), 'takt-summary-capture-'));
  try {
    input.signal.throwIfAborted();
    if (input.commit === undefined) return await captureInDirectory(input, input.directory, temporary, settings);
    const worktree = join(temporary, 'checkout');
    const env = await buildSummaryGitEnvironment(input.directory, input.signal);
    let added = false;
    try {
      await goalGitText(input.directory, ['worktree', 'add', '--detach', '--quiet', worktree, requireSummaryCommit(input.commit)], input.signal, env);
      added = true;
      return await captureInDirectory(input, worktree, temporary, settings);
    } finally {
      const cleanup = AbortSignal.timeout(5_000);
      const registered = added || (await goalGitText(input.directory, ['worktree', 'list', '--porcelain', '-z'],
        cleanup, env)).split('\0').includes('worktree ' + worktree);
      if (registered) await goalGitText(input.directory, ['worktree', 'remove', '--force', worktree], cleanup, env);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function captureSummaryMedia(input: CaptureRequest): Promise<SummaryMedia | undefined> {
  if (captureShutdownStarted || input.signal?.aborted) return undefined;
  const settings = input.settings;
  if (settings === undefined || (settings.screenshot === undefined
    && settings.recording?.cli === undefined && settings.recording?.tui === undefined)) return undefined;
  if (settings.custom_scripts !== true) {
    return { screenshots: [], recordings: {}, skipped: ['Evidence capture skipped: custom scripts are not allowed in the project settings.'] };
  }
  const controller = new AbortController();
  if (activeCaptures.size === 0) process.on('SIGINT', interruptSummaryCaptures);
  const deadline = AbortSignal.timeout(60_000);
  const active = AbortSignal.any(input.signal === undefined ? [controller.signal, deadline] : [input.signal, controller.signal, deadline]);
  const capture = collect({ ...input, signal: active }, settings).catch((): SummaryMedia => ({
    screenshots: [], recordings: {}, skipped: ['Evidence capture failed or was cancelled.'],
  }));
  activeCaptures.set(controller, capture);
  try {
    return await capture;
  } finally {
    activeCaptures.delete(controller);
    if (activeCaptures.size === 0) process.removeListener('SIGINT', interruptSummaryCaptures);
  }
}
