import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeIsolatedStructuredInternalAgent } from '../agents/agent-usecases.js';
import { executePipeline } from '../features/pipeline/execute.js';
import { postExecutionFlow } from '../features/tasks/execute/postExecution.js';
import { executeDirectWorkflowWithSummary } from '../features/tasks/execute/directRunSummary.js';
import { executeTaskAndCompleteWithDetails } from '../features/tasks/execute/taskExecution.js';
import { runWorkflowExecution } from '../features/tasks/execute/workflowExecutionApi.js';
import { BuiltinProjectRuntime } from '../features/workerPool/builtinProjectRuntime.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { DirectorManagerStateStore } from '../infra/director/managerState.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { invalidateAllResolvedConfigCache, invalidateGlobalConfigCache } from '../infra/config/index.js';
import { conversationId } from '../infra/conversations/identity.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
import * as privateFiles from '../infra/daemon/privateFile.js';
import { initGitProvider } from '../infra/git/index.js';
import { withGoalAgreementLock } from '../infra/goals/agreement-lock.js';
import { checkGoalCompletion, completeGoal } from '../infra/goals/integration.js';
import { goalAgreement } from '../infra/goals/revision.js';
import { GoalStore } from '../infra/goals/store.js';
import { runPrCommand } from '../infra/github/pr-command.js';
import { resetScenario, setMockScenario } from '../infra/mock/index.js';
import { beginRunSummary, createWorkflowPrSummary, saveCompletedArtifactRunSummary, saveCompletedRunSummary, saveIntegratedGoalSummary, savePublishedPrSummary } from '../infra/pr-summary/service.js';
import { buildSummaryGitEnvironment, readIntegratedGoalSummaryBase, readSummaryDiff } from '../infra/pr-summary/git.js';
import { readSummaryPresentation } from '../infra/pr-summary/media.js';
import { captureSummaryMedia } from '../infra/pr-summary/capture.js';
import { RED_PIXEL_PNG, GREEN_PIXEL_PNG } from './helpers/summary-media-fixture.js';
import { listSummaryPages, readSummaryMetadata, readSummaryPage, summaryKey } from '../infra/pr-summary/store.js';
import { inspectSummaryPr, replacePublicSummary, summaryPrTarget, updatePublicSummary, verifySummaryPrTarget,
  type RunPublicationAttempt } from '../infra/pr-summary/target.js';
import { createGitEnvironment } from '../infra/task/git-environment-settings.js';
import * as slackWebhook from '../shared/utils/slackWebhook.js';
import { TaskRunner } from '../infra/task/runner.js';
import * as conflictResolver from '../infra/service/runSyncConflictResolver.js';
import * as syncGit from '../infra/workflow/system/system-effect-git-helpers.js';
import { initDebugLogger, resetDebugLogger } from '../shared/utils/debug.js';
import { deferred } from './helpers/daemon-turn.js';
import { syncWithRootEffect } from '../infra/workflow/system/system-sync-effects.js';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';
import { observeSummaryGitTrace } from './helpers/summary-git-trace.js';
import { observeSummaryChild } from './helpers/summary-child.js';
import { captureWithProjectBrowser, projectBrowserUnavailable } from './helpers/summary-project-browser.js';
import * as captureModule from '../infra/pr-summary/capture.js';

vi.mock('../agents/agent-usecases.js', async (original) => ({
  ...await original<typeof import('../agents/agent-usecases.js')>(),
  executeIsolatedStructuredInternalAgent: vi.fn(),
}));
vi.mock('../infra/github/pr-command.js', () => ({ runPrCommand: vi.fn() }));
vi.mock('node:crypto', async (original) => ({ ...await original<typeof import('node:crypto')>() }));

const connectionTools = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await vi.importActual<typeof import('node:util')>('node:util');
  const run = promisify(actual.execFile);
  const execFile = (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args);
  return { ...actual, execFile: Object.assign(execFile, {
    [promisify.custom]: (file: string, args: string[], options: import('node:child_process').ExecFileOptions) =>
      connectionTools.getMockImplementation() !== undefined && (file === 'ps' || file === 'lsof') && options?.env?.LANG === 'C'
        ? connectionTools(file, args, options)
        : run(file, args, options),
  }) };
});

const browserLaunch = vi.hoisted(() => vi.fn());
vi.mock('playwright', () => ({ chromium: { launch: browserLaunch } }));

const url = 'https://github.com/example/summary-fixture/pull/3';
const runPublicationAttempt: RunPublicationAttempt = (attempt) => attempt();
const start = '<!-- takt:pr-summary:start -->';
const original = 'Preserve the original PR body.';
const chromiumExecutable = process.env.TAKT_TEST_CHROMIUM_EXECUTABLE;
const systemToolPath = '/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin';
const realCaptureAvailable = chromiumExecutable !== undefined && process.platform !== 'win32'
  && ['ps', 'lsof'].every((tool) => {
    try {
      execFileSync('which', [tool], { env: { PATH: systemToolPath }, stdio: 'ignore' });
      return true;
    } catch { return false; }
  });
const cacheFixtureSupported = process.platform === 'darwin' || process.platform === 'linux';
const recordFixtureSockets = 'server.on("connection", (socket) => fs.appendFileSync(marker + ".sockets",'
  + ' "n" + socket.localAddress + ":" + socket.localPort + "->" + socket.remoteAddress + ":" + socket.remotePort + "\\n"));';
const captureApp = [
  'const { createServer } = require("node:http"), fs = require("node:fs");',
  'const [port, marker, first, release, mode] = process.argv.slice(1);',
  'const sha = require("node:child_process").execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();',
  'const background = sha === first ? "blue" : "lime";',
  'const html = "<style>body{margin:0;background:" + background + "}"',
  '  + "#private{position:absolute;left:10px;top:10px;width:20px;height:20px;overflow:visible}"',
  '  + "#private span{display:block;width:50px;height:20px;background:red}</style><div id=private><span></span></div>";',
  'const server = createServer((req, res) => {',
  '  if (req.url === "/ready") { res.writeHead(mode === "interrupt" ? 503 : 200).end(); return; }',
  '  const finish = () => { if (fs.existsSync(release)) res.writeHead(200, {"Content-Type":"text/html"}).end(html); else setTimeout(finish, 10); };',
  '  finish();',
  '});',
  recordFixtureSockets,
  'function notify(){fs.writeFileSync(marker,JSON.stringify({pid:process.pid,port:server.address().port,cwd:process.cwd()}));}',
  'server.on("error", error => { if (error.code === "EADDRINUSE") server.listen(0, "127.0.0.1", notify); else throw error; });',
  'server.listen(Number(port), "127.0.0.1", notify);',
  'if (mode === "interrupt") process.on("SIGTERM", () => setTimeout(() => process.exit(0), 750));',
].join('\n');

function fakeConnectionTools(marker: string, failure?: 'missing' | 'page') {
  let lsofCalls = 0;
  connectionTools.mockImplementation(async (file: string, args: string[], options: import('node:child_process').ExecFileOptions) => {
    expect(options.env?.PATH).toBe(systemToolPath);
    const { pid } = JSON.parse(await readFile(marker, 'utf8')) as { pid: number };
    if (file === 'ps') {
      expect(args).toEqual(['-axo', 'pid=,pgid=']);
      return { stdout: ` ${pid} ${pid}\n`, stderr: '' };
    }
    expect(args).toEqual(['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:ESTABLISHED', '-Fn']);
    lsofCalls++;
    if (failure === 'missing') throw Object.assign(new Error('Fixture lsof is missing'), { code: 'ENOENT' });
    if (failure === 'page' && lsofCalls > 1) return { stdout: '', stderr: '' };
    // The server logs only connections accepted by the managed fixture, not the occupying process.
    await vi.waitFor(async () => {
      const lines = (await readFile(marker + '.sockets', 'utf8')).trim().split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(lsofCalls);
    }, { timeout: 500, interval: 10 });
    return { stdout: await readFile(marker + '.sockets', 'utf8'), stderr: '' };
  });
}

async function reserveFixturePort(): Promise<number> {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('Missing fixture port');
  return address.port;
}

async function screenshotPixels(page: import('playwright').Page, png: string, points: Array<[number, number]>) {
  return page.evaluate(async ({ base64, samples }) => {
    const png = new Blob([Uint8Array.from(atob(base64), (letter) => letter.charCodeAt(0))], { type: 'image/png' });
    const browserApis = globalThis as unknown as {
      createImageBitmap(blob: Blob): Promise<unknown>;
      OffscreenCanvas: new(width: number, height: number) => { getContext(kind: '2d'): {
        drawImage(bitmap: unknown, x: number, y: number): void;
        getImageData(x: number, y: number, width: number, height: number): { data: Uint8ClampedArray };
      } };
    };
    const bitmap = await browserApis.createImageBitmap(png);
    const canvas = new browserApis.OffscreenCanvas(128, 128);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    return samples.map(([x, y]) => [...context.getImageData(x, y, 1, 1).data]);
  }, { base64: png, samples: points });
}

const modelResult = {
  persona: 'pr-summary', status: 'done' as const, timestamp: new Date(), content: '',
  structuredOutput: { review: 'Check the recorded verification result.' },
};

async function stopFixtureApp(marker: string): Promise<void> {
  const state = await readFile(marker, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (state === undefined) return;
  const { pid } = JSON.parse(state) as { pid: number };
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid fixture PID');
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw error;
  }
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u));
}

describe('publication of a non-goal PR result summary', () => {
  let cwd: string;
  let base: string;
  let first: string;
  let second: string;

  async function cleanupCaptureFixture(marker: string): Promise<void> {
    try {
      await stopFixtureApp(marker);
    } finally {
      const state = await readFile(marker, 'utf8').then((content) => JSON.parse(content) as { cwd: string }, (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (state !== undefined && git(['worktree', 'list', '--porcelain']).includes(state.cwd)) {
        git(['worktree', 'remove', '--force', state.cwd]);
      }
    }
  }
  let remoteHead: string;
  let body: string;
  let rejectEdit: boolean;

  function git(args: string[], input?: string): string {
    const env = createGitEnvironment(false);
    for (const key of Object.keys(env)) {
      if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
        'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_SHALLOW_FILE',
        'GIT_NAMESPACE'].includes(key.toUpperCase())) delete env[key];
    }
    return execFileSync('git', args, {
      cwd, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' },
    }).trim();
  }

  async function publish(head: string, previousHead?: string) {
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head, previousHead, headBranch: 'feature',
      baseBranch: 'main', run: { task: 'Verify the updated files' } });
  }

  async function savedPage() {
    const { pages } = await listSummaryPages(cwd);
    expect(pages).toHaveLength(1);
    const key = pages[0]!.key;
    const page = await readSummaryPage(cwd, key);
    if (page === undefined) throw new Error('Missing saved summary');
    return { key, html: page.toString('utf8') };
  }

  it('keeps fixture Git initialization and writes in the selected temporary directory', async () => {
    const directory = join(cwd, 'another-fixture');
    const outside = join(cwd, 'unused-override');
    await mkdir(directory);
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_SHALLOW_FILE']) vi.stubEnv(key, outside);
    git(['-C', directory, 'init', '-q', '-b', 'main']);
    git(['-C', directory, 'hash-object', '-w', '--stdin'], 'fixture data');
    expect(git(['-C', directory, 'rev-parse', '--show-toplevel'])).toBe(await realpath(directory));
    await expect(lstat(outside)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('excludes staged work undone in the working tree and retains untracked files', async () => {
    const path = join(cwd, 'staged-then-undone.txt');
    await writeFile(path, 'base\n');
    git(['add', 'staged-then-undone.txt']);
    git(['commit', '-m', 'Track base content']);
    const head = git(['rev-parse', 'HEAD']);
    await writeFile(path, 'staged\n');
    git(['add', 'staged-then-undone.txt']);
    await writeFile(path, 'base\n');
    await writeFile(join(cwd, 'new-evidence.txt'), 'untracked\n');

    const diff = await readSummaryDiff(cwd, head, undefined, new AbortController().signal);
    expect(diff.files).not.toContain('staged-then-undone.txt');
    expect(diff.files).toContain('new-evidence.txt');
    expect(diff.untracked).toContain('new-evidence.txt');
    expect(diff.excerpt).toContain('untracked');
  });

  it('rejects credential-bearing HTTP without invoking the transport', async () => {
    const signal = new AbortController().signal;
    const env = await buildSummaryGitEnvironment(cwd, signal);
    env.GIT_ALLOW_PROTOCOL = '';
    git(['remote', 'set-url', 'origin', 'http://placeholder@summary.invalid/example/fixture.git']);

    await expect(readIntegratedGoalSummaryBase(cwd, 'main', signal, env))
      .rejects.toThrow('Use HTTPS for summary remotes containing credentials');
  });

  it.runIf(process.platform !== 'win32').each(['SYSTEM', 'GLOBAL'] as const)(
    'suppresses %s Git tracing while reading a local base and saving the summary', async (scope) => {
      const observed = observeSummaryGitTrace(cwd, cwd, scope);

      await publish(first);

      expect((await savedPage()).html).toContain(first);
      expect(body).toContain(start);
      const operations = observed();
      expect(operations).toEqual(expect.arrayContaining(['config', 'cat-file', 'merge-base', 'diff', 'ls-files', 'check-ignore']));
      expect(operations).not.toContain('fetch');
    },
  );

  it.runIf(process.platform !== 'win32')('suppresses Git tracing when saving a run without a PR', async () => {
    await writeFile(join(cwd, 'run-result.txt'), 'Run result\n');
    const observed = observeSummaryGitTrace(join(cwd, '.git'), cwd, 'GLOBAL');
    const runBase = await beginRunSummary(cwd, cwd);
    expect(runBase).toEqual({ kind: 'commit', sha: base });

    await saveCompletedRunSummary({ cwd, executionDirectory: cwd, base: runBase!, runId: 'local-run', task: 'Verify the run result' });

    expect((await savedPage()).html).toContain('run-result.txt');
    expect(runPrCommand).not.toHaveBeenCalled();
    expect(observed()).toEqual(expect.arrayContaining(['rev-parse', 'diff', 'ls-files', 'check-ignore']));
  });

  beforeEach(async () => {
    cwd = await realpath(await mkdtemp(join(tmpdir(), 'takt-summary-publication-')));
    await mkdir(join(cwd, '.takt'));
    await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\n');
    vi.stubEnv('TAKT_CONFIG_DIR', join(cwd, '.takt', 'user'));
    vi.stubEnv('TAKT_PROVIDER', 'mock');
    invalidateAllResolvedConfigCache();
    invalidateGlobalConfigCache();

    git(['init', '-q', '-b', 'main']);
    git(['remote', 'add', 'origin', 'https://github.com/example/summary-fixture.git']);
    const empty = git(['mktree'], '');
    base = git(['commit-tree', empty, '-m', 'Base']);
    const firstBlob = git(['hash-object', '-w', '--stdin'], 'earlier result\n');
    const secondBlob = git(['hash-object', '-w', '--stdin'], 'later result\n');
    const firstTree = git(['mktree'], `100644 blob ${firstBlob}\tearlier.txt\n`);
    const secondTree = git(['mktree'], `100644 blob ${firstBlob}\tearlier.txt\n100644 blob ${secondBlob}\tlater.txt\n`);
    first = git(['commit-tree', firstTree, '-p', base, '-m', 'First change']);
    second = git(['commit-tree', secondTree, '-p', first, '-m', 'Second change']);
    git(['update-ref', 'refs/heads/main', base]);
    git(['update-ref', 'refs/heads/feature', second]);

    remoteHead = first;
    body = original;
    rejectEdit = false;
    vi.mocked(executeIsolatedStructuredInternalAgent).mockResolvedValue(modelResult);
    vi.mocked(runPrCommand).mockImplementation(async (args) => {
      expect(args[2]).toBe(url);
      if (args[1] === 'edit') {
        if (rejectEdit) throw new Error(`Host rejected the new description: ${args[4]}`);
        body = args[4]!;
        return '';
      }
      if (args[4] === 'body') return JSON.stringify({ body });
      return JSON.stringify({ url, headRefOid: remoteHead, headRefName: 'feature', baseRefOid: base, baseRefName: 'main', state: 'OPEN' });
    });
  });

  afterEach(async () => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    invalidateAllResolvedConfigCache();
    invalidateGlobalConfigCache();
    await rm(cwd, { recursive: true, force: true });
  });

  it.runIf(process.platform !== 'win32').each(['playwright missing', 'success', 'body read failed', 'body read and reattachment failed', 'denied', 'global permission', 'browser missing', 'start failed', 'ready timeout', 'port occupied', 'tools missing', 'page unverified', 'mask failed', 'cancelled'] as const)(
    'captures only authorized evidence from the verified PR head and cleans up (%s)', async (condition) => {
      const marker = join(cwd, '.takt', 'capture-started.json');
      const controller = new AbortController();
      const gateway = createServer((_request, response) => response.end('Another application'));
      await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
      try {
        const address = gateway.address();
        if (typeof address !== 'object' || address === null) throw new Error('Missing fixture address');
        const origin = 'http://127.0.0.1:' + address.port;
        if (condition !== 'port occupied') await new Promise<void>((resolve) => gateway.close(() => resolve()));
        const app = [
          'const { createServer } = require("node:http");',
          'const fs = require("node:fs");',
          'const { execFileSync } = require("node:child_process");',
          'const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();',
          'const server = createServer((_, response) => response.writeHead(Number(process.argv[3])).end(sha));',
          'const marker = process.argv[1];',
          recordFixtureSockets,
          'server.on("error", error => { if (error.code === "EADDRINUSE") server.listen(0, "127.0.0.1", notify); else throw error; });',
          'function notify() { fs.writeFileSync(process.argv[1], JSON.stringify({',
          'sha, pid: process.pid, port: server.address().port, inheritedSecret: process.env.OPENAI_API_KEY !== undefined',
          '})); }',
          'server.listen(Number(process.argv[2]), "127.0.0.1", notify);',
        ].join(' ');
        fakeConnectionTools(marker, condition === 'tools missing' ? 'missing' : condition === 'page unverified' ? 'page' : undefined);
        const screenshot = {
          command: { executable: process.execPath, args: ['-e', condition === 'start failed' ? 'process.exit(1)' : app,
            marker, String(address.port), condition === 'ready timeout' ? '503' : '200'] },
          ready_url: origin + '/ready',
          pages: [{ url: origin + '/capture', mask: ['[data-private]'] }],
        };
        const config = { provider: 'mock', pr_summary: {
          custom_scripts: condition !== 'denied', publish: 'text_diagram_and_images', screenshot,
        } };
        if (condition === 'global permission') {
          const globalDirectory = join(cwd, '.takt', 'user');
          await mkdir(globalDirectory);
          await writeFile(join(globalDirectory, 'config.yaml'), JSON.stringify(config));
        } else await writeFile(join(cwd, '.takt', 'config.yaml'), JSON.stringify(config));
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        if (condition === 'ready timeout') vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === 20_000 ? 2_500 : ms));
        vi.stubEnv('OPENAI_API_KEY', 'synthetic-screenshot-secret');
        invalidateAllResolvedConfigCache();
        let browserProxy: string;
        const mask = { first: () => ({ waitFor: async () => {
          if (condition === 'mask failed') throw new Error('Fixture selector unavailable');
        } }), evaluateAll: async () => true };
        const close = vi.fn(async () => {});
        const screenshotCall = vi.fn(async () => {
          const state = JSON.parse(await readFile(marker, 'utf8')) as { sha: string };
          return Buffer.from(state.sha === first ? RED_PIXEL_PNG : GREEN_PIXEL_PNG, 'base64');
        });
        const browser = {
          newContext: async () => ({
            route: async () => {},
            newPage: async () => ({
              goto: async (url: string) => {
                expect(url).toBe(origin + '/capture');
                const code = await new Promise<number>((resolve, reject) => {
                  httpRequest(browserProxy, { path: url }, (response) => {
                    response.resume();
                    resolve(response.statusCode ?? 0);
                  }).once('error', reject).end();
                });
                if (condition === 'cancelled') controller.abort();
                return { ok: () => code === 200 };
              },
              url: () => origin + '/capture',
              locator: (selector: string) => {
                expect(selector).toBe('[data-private]');
                return mask;
              },
              screenshot: screenshotCall,
            }),
          }),
          close,
        };
        if (condition === 'playwright missing') {
          vi.doMock('playwright', () => { throw Object.assign(new Error('Fixture missing package'), { code: 'ERR_MODULE_NOT_FOUND' }); });
        }
        if (condition === 'browser missing') browserLaunch.mockRejectedValue(new Error('Fixture missing browser'));
        else browserLaunch.mockImplementation(async ({ proxy }: { proxy: { server: string } }) => {
          browserProxy = proxy.server;
          return browser;
        });
        const receivedImages: string[] = [];
        const initialReadFails = condition === 'body read failed' || condition === 'body read and reattachment failed';
        const workflowPublication = condition === 'success' || initialReadFails;
        let rejectAttachment = false;
        let failNextBodyRead = false;
        let failedBodyReads = 0;
        let rejectedAttachments = 0;
        let recoveredBody: string | undefined;
        vi.mocked(runPrCommand).mockImplementation(async (args) => {
          expect(args[2]).toBe(url);
          if (args[1] === 'view') {
            if (args[4] === 'body' && failNextBodyRead) {
              failNextBodyRead = false;
              failedBodyReads++;
              throw new Error('Fixture could not retrieve the newly written body');
            }
            if (args[4] === 'body') {
              if (failedBodyReads > 0) recoveredBody ??= body;
              return JSON.stringify({ body });
            }
            return JSON.stringify({ url, headRefOid: remoteHead, headRefName: 'feature', baseRefOid: base, baseRefName: 'main' });
          }
          if (args[3] === '--body-file') {
            expect(args[5]).toBe('--attach');
            const image = (await readFile(args[6]!)).toString('base64');
            receivedImages.push(image);
            if (rejectAttachment) {
              rejectedAttachments++;
              throw new Error('Fixture attachment unavailable');
            }
            const fileText = await readFile(args[4]!, 'utf8');
            body = fileText.replace('./' + basename(args[6]!), 'https://github.com/user-attachments/assets/' + remoteHead);
            failNextBodyRead = initialReadFails && receivedImages.length === 1;
          } else body = args[4]!;
          return '';
        });

        const runDirectory = join(cwd, '.takt', 'runs', 'capture-fixture');
        const reportDirectory = join(runDirectory, 'reports');
        const report = join(reportDirectory, 'summary.md');
        const run = { task: 'Capture verified result', runDirectory, reportDirectory };
        const summary = createWorkflowPrSummary(run, true);
        if (workflowPublication) {
          await mkdir(reportDirectory, { recursive: true });
          await writeFile(report, 'Initial report\n');
          await summary.publish({ cwd, executionDirectory: cwd, url, head: first, captureDiff: true,
            retainedExecutionDirectory: join(cwd, 'released-clone'), signal: controller.signal });
        } else {
          await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: first, signal: controller.signal, run });
        }

        if (workflowPublication || ['mask failed', 'cancelled', 'ready timeout', 'tools missing', 'page unverified'].includes(condition)) {
          const state = JSON.parse(await readFile(marker, 'utf8')) as { sha: string; port: number; pid: number; inheritedSecret: boolean };
          expect(state).toMatchObject({ sha: first, inheritedSecret: false });
          expect(() => process.kill(state.pid, 0)).toThrow(/ESRCH/u);
          await expect(fetch('http://127.0.0.1:' + state.port + '/capture')).rejects.toThrow();
          expect(git(['worktree', 'list', '--porcelain']).match(/^worktree /gmu)).toHaveLength(1);
        } else if (condition !== 'port occupied') await expect(lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' });

        if (condition === 'cancelled') {
          expect(await listSummaryPages(cwd)).toEqual({ pages: [], next: null });
          expect(body).toBe(original);
          return;
        }
        const initial = await savedPage();
        expect(initial.html).toContain('Capture verified result');
        if (!workflowPublication) {
          const reason = {
            'playwright missing': 'Playwright is unavailable',
            denied: 'custom scripts are not allowed',
            'global permission': 'custom scripts are not allowed',
            'ready timeout': 'application did not start',
            'port occupied': 'application connection could not be verified',
            'tools missing': 'application connection could not be verified',
            'page unverified': 'application connection could not be verified',
            'browser missing': 'Chromium is unavailable',
            'start failed': 'application did not start',
            'mask failed': 'page capture or masking failed',
          }[condition];
          expect(initial.html).toContain(reason);
          expect(receivedImages).toEqual([]);
          expect(body).toContain('TAKT Result Summary');
          return;
        }
        expect(screenshotCall).toHaveBeenCalledWith(expect.objectContaining({ mask: [mask], maskColor: '#000000' }));
        expect(close).toHaveBeenCalledOnce();
        expect(receivedImages).toEqual([RED_PIXEL_PNG]);
        expect(readSummaryPresentation(Buffer.from(initial.html)).media?.screenshots).toEqual([RED_PIXEL_PNG]);
        const pages = (await readdir(join(cwd, '.takt', 'summaries')))
          .filter(name => name.startsWith(`${initial.key}.`) && name.endsWith('.html'));
        expect(pages).toHaveLength(1);
        const pagePath = `.takt/summaries/${pages[0]}`;
        expect(git(['ls-files', '--others', '--ignored', '--exclude-standard', '--', pagePath])).toBe(pagePath);
        expect(await readFile(report, 'utf8')).toBe('Initial report\n');
        expect(body).toContain('assets/' + first);
        const initialBody = body;
        const finalReport = '## Requirement Fulfillment\n- Verify the diff — Fulfilled — Final evidence\n';
        await writeFile(report, finalReport);
        expect(failedBodyReads).toBe(initialReadFails ? 1 : 0);
        rejectAttachment = condition === 'success' || condition === 'body read and reattachment failed';
        const expectedRejectedAttachments = rejectAttachment ? 1 : 0;
        await summary.finish(controller.signal);
        expect(rejectedAttachments).toBe(expectedRejectedAttachments);
        expect(failedBodyReads).toBe(initialReadFails ? 1 : 0);
        expect(recoveredBody).toBe(initialReadFails ? initialBody : undefined);
        rejectAttachment = false;
        const finalized = await savedPage();
        expect(finalized.key).toBe(initial.key);
        expect(finalized.html).toContain('Final evidence');
        expect(readSummaryPresentation(Buffer.from(finalized.html)).media?.screenshots).toEqual([RED_PIXEL_PNG]);
        expect(screenshotCall).toHaveBeenCalledOnce();
        expect(await readFile(report, 'utf8')).toBe(finalReport);
        expect(body).toContain('Final evidence');
        expect(body).toContain('assets/' + first);

        remoteHead = second;
        await publish(second, first);
        const later = await savedPage();
        expect(later.key).toBe(initial.key);
        expect(readSummaryPresentation(Buffer.from(later.html)).media?.screenshots).toEqual([GREEN_PIXEL_PNG]);
        expect(receivedImages).toEqual([RED_PIXEL_PNG, RED_PIXEL_PNG, GREEN_PIXEL_PNG]);
        expect(body).toContain('assets/' + second);
        expect(body).not.toContain('assets/' + first);
        expect(body).toContain(original);
        for (const mode of ['text', 'text_and_diagram', 'none']) {
          await writeFile(join(cwd, '.takt', 'config.yaml'), JSON.stringify({
            provider: 'mock', pr_summary: { custom_scripts: true, publish: mode, screenshot },
          }));
          invalidateAllResolvedConfigCache();
          await publish(second);
          expect(receivedImages).toHaveLength(3);
          expect(body.includes('assets/')).toBe(false);
          expect(body.includes('mermaid')).toBe(mode === 'text_and_diagram');
          expect(body.includes(start)).toBe(mode !== 'none');
          expect(body).toContain(original);
        }
      } finally {
        try {
          await stopFixtureApp(marker);
        } finally {
          if (condition === 'playwright missing') {
            vi.doMock('playwright', () => ({ chromium: { launch: browserLaunch } }));
          }
          gateway.closeAllConnections();
          if (gateway.listening) await new Promise<void>((resolve, reject) => gateway.close((error) => error ? reject(error) : resolve()));
        }
      }
    },
  );

  it.runIf(process.platform !== 'win32')('stops the owned fixture even if its stop assertion fails', async () => {
    const marker = join(cwd, '.takt', 'failed-stop-assertion');
    const child = spawn(process.execPath, ['-e', captureApp, '0', marker, first, marker, 'capture'],
      { cwd, detached: true, stdio: 'ignore' });
    const exit = once(child, 'exit');
    try {
      await vi.waitFor(() => readFile(marker));
      const { pid, port } = JSON.parse(await readFile(marker, 'utf8')) as { pid: number; port: number };
      const response = await fetch('http://127.0.0.1:' + port + '/ready');
      await response.body?.cancel();
      expect(response.ok).toBe(true);
      await expect((async () => {
        try {
          expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
        } finally {
          await stopFixtureApp(marker);
        }
      })()).rejects.toThrow();
      await exit;
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
      await expect(fetch('http://127.0.0.1:' + port + '/ready')).rejects.toThrow();
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        await exit;
      }
    }
  });

  it.runIf(realCaptureAvailable)(
    'captures only the owning checkout during overlapping real Chromium captures and conceals overflow', async () => {
      const { chromium } = await vi.importActual<typeof import('playwright')>('playwright');
      browserLaunch.mockImplementation((options: Parameters<typeof chromium.launch>[0]) =>
        chromium.launch({ ...options, executablePath: chromiumExecutable }));
      const port = await reserveFixturePort();
      const release = join(cwd, '.takt', 'release-capture');
      const markerA = join(cwd, '.takt', 'capture-a');
      const markerB = join(cwd, '.takt', 'capture-b');
      const active = new AbortController();
      const capture = (commit: string, marker: string, pagePort: number) => captureSummaryMedia({
        project: cwd, directory: cwd, commit, signal: active.signal,
        settings: { custom_scripts: true, screenshot: {
          command: { executable: process.execPath, args: ['-e', captureApp, String(port), marker, first, release, 'capture'] },
          ready_url: 'http://127.0.0.1:' + port + '/ready',
          pages: [{ url: 'http://127.0.0.1:' + pagePort + '/capture', mask: ['#private'] }],
        } },
      });
      const current = capture(first, markerA, port);
      try {
        await Promise.race([
          vi.waitFor(() => readFile(markerA), { timeout: 10_000 }),
          current.then((result) => { throw new Error('Fixture capture ended before startup: ' + result?.skipped.join(' ')); }),
        ]);
        const conflict = await capture(second, markerB, port);
        expect(conflict?.screenshots).toEqual([]);
        expect(conflict?.skipped).toEqual(['Screenshots skipped: the application connection could not be verified.']);
        await writeFile(release, '');
        const result = await current;
        expect(result?.skipped).toEqual([]);
        expect(result?.screenshots).toHaveLength(1);
        const browser = await chromium.launch({ executablePath: chromiumExecutable, handleSIGINT: false });
        try {
          const page = await browser.newPage();
          const pixels = await page.evaluate(async (base64) => {
            const png = new Blob([Uint8Array.from(atob(base64), (letter) => letter.charCodeAt(0))], { type: 'image/png' });
            const browserApis = globalThis as unknown as {
              createImageBitmap(blob: Blob): Promise<unknown>;
              OffscreenCanvas: new(width: number, height: number) => { getContext(kind: '2d'): {
                drawImage(bitmap: unknown, x: number, y: number): void;
                getImageData(x: number, y: number, width: number, height: number): { data: Uint8ClampedArray };
              } };
            };
            const bitmap = await browserApis.createImageBitmap(png);
            const canvas = new browserApis.OffscreenCanvas(100, 100);
            const context = canvas.getContext('2d');
            context.drawImage(bitmap, 0, 0);
            return [15, 45, 70].map((x) => [...context.getImageData(x, 15, 1, 1).data]);
          }, result!.screenshots[0]!);
          expect(pixels).toEqual([[0, 0, 0, 255], [0, 0, 255, 255], [0, 0, 255, 255]]);
        } finally {
          await browser.close();
        }
        const foreign = createServer((_req, res) => res.end('Wrong screenshot origin'));
        foreign.listen(0, '127.0.0.1');
        await once(foreign, 'listening');
        try {
          const address = foreign.address();
          if (address === null || typeof address === 'string') throw new Error('Missing fixture port');
          const wrongPage = await capture(first, markerA, address.port);
          expect(wrongPage?.screenshots).toEqual([]);
          expect(wrongPage?.skipped).toEqual(['Screenshots skipped: the application connection could not be verified.']);
        } finally {
          foreign.closeAllConnections();
          await new Promise<void>((resolve) => foreign.close(() => resolve()));
        }
      } finally {
        active.abort();
        await current;
        await Promise.all([stopFixtureApp(markerA), stopFixtureApp(markerB)]);
      }
    },
  );

  it.runIf(chromiumExecutable !== undefined)('conceals a selected modal and backdrop while preserving an unrelated modal', async () => {
    const { chromium } = await vi.importActual<typeof import('playwright')>('playwright');
    const { takeScreenshots } = await import('../infra/pr-summary/capture-browser.js');
    const server = createServer((request, response) => {
      const mode = request.url?.slice(1);
      const dialog = '<dialog></dialog>';
      response.end(
        '<style>body{background:blue;margin:0}section{position:absolute;left:10px;top:10px;width:25px;height:25px}'
        + 'dialog{position:fixed;inset:20px auto auto 60px;margin:0;background:red;width:30px;height:30px;border:0;padding:0}'
        + 'dialog::backdrop{background:yellow}</style>'
        + '<section id="private">' + (mode === 'outside' ? '' : dialog) + '</section>'
        + (mode === 'outside' ? dialog : '') + '<script>document.querySelector("dialog").'
        + (mode === 'inline' ? 'show' : 'showModal') + '()</script>',
      );
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('Missing fixture port');
      const browser = await chromium.launch({ executablePath: chromiumExecutable, handleSIGINT: false });
      try {
        const screenshots = await takeScreenshots(browser, ['inline', 'inside', 'outside'].map((mode) => ({
          url: 'http://127.0.0.1:' + address.port + '/' + mode, mask: ['#private'],
        })));
        const page = await browser.newPage();
        const points: Array<[number, number]> = [[15, 15], [65, 25], [100, 100]];
        const [inline, inside, outside] = await Promise.all(screenshots.map((png) => screenshotPixels(page, png, points)));
        const black = [0, 0, 0, 255];
        const blue = [0, 0, 255, 255];
        expect(inline).toEqual([black, blue, blue]);
        expect(inside).toEqual([black, blue, blue]);
        expect(outside).toEqual([black, [255, 0, 0, 255], [255, 255, 0, 255]]);
      } finally {
        await browser.close();
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it.runIf(realCaptureAvailable && cacheFixtureSupported).each(['default', 'default missing', '0', 'path ending in 0'] as const)(
    'uses the project Playwright browser registry with %s', async (placement) => {
      const marker = join(cwd, '.takt', 'registry-app.json');
      const app = join(cwd, '.takt', 'registry-app.cjs');
      const evaluation = join(cwd, '.takt', 'registry-evaluation.json');
      const userHome = join(cwd, 'fixture-home');
      const browserCache = process.platform === 'darwin'
        ? join(userHome, 'Library', 'Caches', 'ms-playwright') : join(userHome, '.cache', 'ms-playwright');
      const modules = join(cwd, 'node_modules');
      const core = join(modules, 'playwright-core');
      const moduleDirectory = join(modules, 'playwright');
      const require = createRequire(import.meta.url);
      await cp(dirname(require.resolve('playwright-core/package.json')), core, {
        recursive: true, filter: (source) => !source.endsWith('/.local-browsers'),
      });
      await mkdir(moduleDirectory, { recursive: true });
      await writeFile(join(moduleDirectory, 'index.js'), [
        'const fs = require("node:fs");',
        'fs.writeFileSync(' + JSON.stringify(evaluation) + ', JSON.stringify({ pid: process.pid, home: process.env.HOME, inherited: "TAKT_FIXTURE_PARENT_ONLY" in process.env }));',
        'module.exports = require("playwright-core");',
      ].join('\n'));
      const { browsers } = JSON.parse(await readFile(join(core, 'browsers.json'), 'utf8')) as {
        browsers: Array<{ name: string; revision: string }>;
      };
      const revision = browsers.find(({ name }) => name === 'chromium-headless-shell')!.revision;
      const shell = process.platform === 'darwin' ? ['chrome-headless-shell-mac-' + process.arch, 'chrome-headless-shell']
        : process.arch === 'arm64' ? ['chrome-linux', 'headless_shell'] : ['chrome-headless-shell-linux64', 'chrome-headless-shell'];
      if (placement !== 'default missing') {
        const cache = placement === 'default' ? browserCache : join(core, '.local-browsers');
        const executable = join(cache, 'chromium_headless_shell-' + revision, ...shell);
        await mkdir(dirname(executable), { recursive: true });
        // Chrome uses its executable name at startup. Preserve it when running through the fixture registry.
        const chrome = "'" + resolve(chromiumExecutable!).replaceAll("'", "'\\''") + "'";
        await writeFile(executable, '#!/bin/sh\nexec ' + chrome + ' "$@"\n', { mode: 0o700 });
      }
      const explicit = placement === '0' ? '0' : placement === 'path ending in 0' ? join(cwd, 'fixture-cache', '0') : undefined;
      if (placement === 'path ending in 0') await mkdir(explicit!, { recursive: true });
      const port = await reserveFixturePort();
      const appUrl = 'http://127.0.0.1:' + port;
      await writeFile(app, captureApp.replace('process.argv.slice(1)', 'process.argv.slice(2)'));
      await writeFile(join(cwd, '.takt', 'config.yaml'), JSON.stringify({ provider: 'mock', pr_summary: {
        custom_scripts: true,
        screenshot: { command: { executable: process.execPath, args: [app, String(port), marker, first, evaluation, 'capture'] },
          ready_url: appUrl + '/ready', pages: [{ url: appUrl + '/capture' }] },
      } }));
      const found = placement === 'default' || placement === '0';
      const capture = vi.spyOn(captureModule, 'captureSummaryMedia').mockImplementation(captureWithProjectBrowser(
        found ? 'ready' : 'browser-unavailable', { PATH: process.env.PATH, HOME: userHome,
          PLAYWRIGHT_BROWSERS_PATH: explicit, TAKT_FIXTURE_PARENT_ONLY: 'synthetic-marker' },
      ));
      try {
        await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: first, signal: new AbortController().signal,
          run: { task: 'Capture with normal Playwright browser discovery' } });
        expect(capture).toHaveBeenCalledOnce();
        const media = await capture.mock.results[0]?.value;
        if (found) expect(media?.skipped).toEqual([]);
        const { html } = await savedPage();
        const screenshots = readSummaryPresentation(Buffer.from(html)).media?.screenshots ?? [];
        expect(screenshots).toHaveLength(found ? 1 : 0);
        if (!found) expect(html).toContain('Chromium is unavailable');
        const state = JSON.parse(await readFile(evaluation, 'utf8')) as { home: string; inherited: boolean; pid: number };
        expect(state.home).not.toBe(userHome);
        expect(state.inherited).toBe(false);
        expect(() => process.kill(state.pid, 0)).toThrow(/ESRCH/u);
      } finally {
        capture.mockRestore();
        await cleanupCaptureFixture(marker);
      }
    },
  );

  it.runIf(realCaptureAvailable)(
    'loads project Playwright in a different PID without the parent environment marker', async () => {
      const resolve = createRequire(import.meta.url).resolve;
      const moduleDirectory = join(cwd, 'node_modules', 'playwright');
      const evaluation = join(cwd, '.takt', 'playwright-evaluation');
      const marker = join(cwd, '.takt', 'project-browser-app');
      const port = await reserveFixturePort();
      const captureModule = pathToFileURL(join(process.cwd(), 'dist/infra/pr-summary/capture.js')).href;
      await mkdir(moduleDirectory, { recursive: true });
      await writeFile(join(moduleDirectory, 'index.js'), [
        'const fs = require("node:fs");',
        'fs.writeFileSync(' + JSON.stringify(evaluation) + ', JSON.stringify({ pid: process.pid, inherited: "TAKT_FIXTURE_PARENT_ONLY" in process.env }));',
        'const { chromium } = require(' + JSON.stringify(resolve('playwright')) + ');',
        'const launch = chromium.launch.bind(chromium);',
        'module.exports = { chromium: { launch: (options) => launch({ ...options, executablePath: ' + JSON.stringify(chromiumExecutable) + ' }) } };',
      ].join('\n'));
      const parent = [
        'import { registerHooks } from "node:module";',
        'const [cwd, application, port, marker, evaluation, commit] = process.argv.slice(1);',
        'const hook = registerHooks({ resolve(specifier, context, next) {',
        '  if (specifier === "playwright") throw Object.assign(new Error("TAKT Playwright missing"), { code: "ERR_MODULE_NOT_FOUND" });',
        '  return next(specifier, context);',
        '} });',
        'const { captureSummaryMedia } = await import(' + JSON.stringify(captureModule) + ');',
        'const url = "http://127.0.0.1:" + port;',
        'const media = await captureSummaryMedia({ project: cwd, directory: cwd, commit, settings: {',
        '  custom_scripts: true, screenshot: { ready_url: url + "/ready", pages: [{ url }],',
        '    command: { executable: process.execPath, args: ["-e", application, port, marker, commit, evaluation, "capture"] },',
        '  },',
        '} });',
        'hook.deregister(); process.send({ screenshots: media.screenshots.length, skipped: media.skipped }); process.disconnect();',
      ].join('\n');
      const child = spawn(process.execPath, ['--input-type=module', '-e', parent, cwd, captureApp,
        String(port), marker, evaluation, first], {
        env: { PATH: process.env.PATH, HOME: cwd, TAKT_FIXTURE_PARENT_ONLY: 'fixture-marker' },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      const observed = observeSummaryChild(child);
      try {
        const message = await observed.message(25_000);
        expect(message).toEqual({ screenshots: 1, skipped: [] });
        expect(await observed.exit()).toEqual({ code: 0, signal: null });
        const { pid, inherited } = JSON.parse(await readFile(evaluation, 'utf8')) as { pid: number; inherited: boolean };
        expect(pid).not.toBe(child.pid);
        expect(inherited).toBe(false);
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
      } finally {
        try {
          await observed.stop();
        } finally {
          await cleanupCaptureFixture(marker);
        }
      }
    },
  );

  it.runIf(process.platform !== 'win32').each(['early exit', 'missing message', 'missing exit'] as const)(
    'reports a fixture %s and releases its resources', async (condition) => {
      const checkout = join(cwd, 'waiting-fixture');
      const marker = join(cwd, '.takt', 'waiting-fixture.json');
      git(['worktree', 'add', '--detach', checkout, first]);
      const app = spawn(process.execPath, ['-e', captureApp, '0', marker, first, marker, 'capture'],
        { cwd: checkout, detached: true, stdio: 'ignore' });
      const observedApp = observeSummaryChild(app);
      const script = {
        'early exit': 'process.exit(2)',
        'missing message': 'setInterval(() => {}, 1000)',
        'missing exit': 'process.send("ready"); setInterval(() => {}, 1000)',
      }[condition];
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      const observed = observeSummaryChild(child);
      let state: { pid: number; port: number };
      try {
        state = await vi.waitFor(async () => JSON.parse(await readFile(marker, 'utf8')) as { pid: number; port: number });
        if (condition === 'missing exit') {
          expect(await observed.message()).toBe('ready');
          await expect(observed.exit(100)).rejects.toThrow('Timed out waiting for fixture exit');
        } else {
          await expect(observed.message(condition === 'early exit' ? 5_000 : 100)).rejects.toThrow(
            condition === 'early exit' ? 'Fixture stopped before sending' : 'Timed out waiting for fixture message',
          );
        }
      } finally {
        try {
          await observed.stop();
        } finally {
          try {
            await cleanupCaptureFixture(marker);
          } finally {
            if (app.exitCode === null && app.signalCode === null && app.pid !== undefined) process.kill(-app.pid, 'SIGKILL');
            await observedApp.stop();
            if (git(['worktree', 'list', '--porcelain']).includes(checkout)) git(['worktree', 'remove', '--force', checkout]);
          }
        }
      }
      expect(() => process.kill(child.pid!, 0)).toThrow(/ESRCH/u);
      expect(() => process.kill(state.pid, 0)).toThrow(/ESRCH/u);
      await expect(fetch('http://127.0.0.1:' + state.port + '/ready')).rejects.toThrow();
      await expect(lstat(checkout)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it.runIf(realCaptureAvailable).each([1, 2])(
    'releases the real app, listener, and checkout before parent exit after %i SIGINT event(s)', async (signals) => {
      const port = await reserveFixturePort();
      const marker = join(cwd, '.takt', 'interrupt-capture');
      const build = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), 'dist', file)).href);
      const parent = [
        'import { chromium } from "playwright";',
        'import { captureSummaryMedia } from ' + build('infra/pr-summary/capture.js') + ';',
        'import { ShutdownManager } from ' + build('features/tasks/execute/shutdownManager.js') + ';',
        'import { forceExitAfterOpenCodeCleanup } from ' + build('features/tasks/execute/forceShutdown.js') + ';',
        'const [cwd, commit, port, app, marker, executable, count] = process.argv.slice(1);',
        'const realLaunch = chromium.launch.bind(chromium);',
        'chromium.launch = (options) => realLaunch({ ...options, executablePath: executable });',
        'const controller = new AbortController();',
        'const manager = new ShutdownManager({ callbacks: {',
        '  onGraceful() { controller.abort(); process.send("graceful"); },',
        '  onForceKill() { process.send("forced"); void forceExitAfterOpenCodeCleanup(); },',
        '} });',
        'if (count === "2") manager.install();',
        'const url = "http://127.0.0.1:" + port;',
        'await captureSummaryMedia({ project: cwd, directory: cwd, commit, signal: controller.signal, settings: {',
        '  custom_scripts: true, screenshot: { ready_url: url + "/ready", pages: [{ url }],',
        '    command: { executable: process.execPath, args: ["-e", app, port, marker, commit, marker, "interrupt"] },',
        '  },',
        '} });',
        'manager.cleanup(); process.exitCode = 130; if (process.connected) process.disconnect();',
      ].join('\n');
      const child = spawn(process.execPath, ['--input-type=module', '-e', parent, cwd, first, String(port),
        captureApp, marker, chromiumExecutable!, String(signals)],
      { env: { PATH: process.env.PATH, HOME: cwd }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      const observed = observeSummaryChild(child);
      try {
        await vi.waitFor(() => readFile(marker), { timeout: 10_000 });
        const { pid, cwd: checkout } = JSON.parse(await readFile(marker, 'utf8')) as { pid: number; cwd: string };
        expect(git(['worktree', 'list', '--porcelain'])).toContain(checkout);
        if (signals === 2) {
          child.kill('SIGINT');
          expect(await observed.message()).toBe('graceful');
          child.kill('SIGINT');
          expect(await observed.message()).toBe('forced');
        } else child.kill('SIGINT');
        expect(await observed.exit()).toEqual({ code: 130, signal: null });
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
        expect(git(['worktree', 'list', '--porcelain'])).not.toContain(checkout);
        await expect(fetch('http://127.0.0.1:' + port + '/ready')).rejects.toThrow();
      } finally {
        try {
          await observed.stop();
        } finally {
          await cleanupCaptureFixture(marker);
        }
      }
    },
  );

  it.runIf(process.platform !== 'win32')('keeps the HTML summary and names the missing recording tool', async () => {
    await writeFile(join(cwd, '.takt', 'config.yaml'), JSON.stringify({
      provider: 'mock', pr_summary: { custom_scripts: true, recording: { cli: { executable: '/usr/bin/true' } } },
    }));
    invalidateAllResolvedConfigCache();
    const bin = join(cwd, '.takt', 'git-only');
    const gitExecutable = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    await mkdir(bin);
    await symlink(gitExecutable, join(bin, 'git'));
    vi.stubEnv('PATH', bin);
    await publish(first);
    const page = await savedPage();
    expect(page.html).toContain('CLI recording skipped: asciinema is unavailable.');
    expect(body).toContain('TAKT Result Summary');
  });

  it.runIf(process.platform !== 'win32')('saves timed CLI and TUI output without recorder metadata or keystrokes', async () => {
    const bin = join(cwd, '.takt', 'fake-tools');
    await mkdir(bin);
    const commands = { cli: { executable: 'fixture-cli', args: ['CLI demo'] },
      tui: { executable: 'fixture-tui', args: ['TUI demo'] } };
    const header = '{"version":2,"width":80,"height":24}';
    const inputHeader = '{"version":2,"width":80,"height":24,"command":"private-fixture-command","env":{"TOKEN":"private-fixture-value"}}';
    const cliEvents = ['[0.1,"o","Start CLI"]', '[0.4,"o","Finish CLI"]'];
    const tuiEvents = ['[0.2,"o","Start TUI"]', '[0.6,"o","Finish TUI"]'];
    const tool = '#!' + process.execPath + '\n'
      + 'const fs = require("node:fs"); const args = process.argv.slice(2);'
      + 'if (args[0] !== "rec" || !args.includes("--headless") || !args.includes("--return")) process.exit(2);'
      + 'const command = args[args.indexOf("-c") + 1];'
      + 'const cli = command === ' + JSON.stringify("'fixture-cli' 'CLI demo'") + ';'
      + 'if (!cli && command !== ' + JSON.stringify("'fixture-tui' 'TUI demo'") + ') process.exit(3);'
      + 'const events = cli ? ' + JSON.stringify(cliEvents) + ' : ' + JSON.stringify(tuiEvents) + ';'
      + 'events.splice(1, 0, ' + JSON.stringify('[0.3,"i","private-fixture-input"]') + ');'
      + 'fs.writeFileSync(args.at(-1), [' + JSON.stringify(inputHeader) + ',...events].join("\\n"));\n';
    await writeFile(join(bin, 'asciinema'), tool, { mode: 0o700 });
    vi.stubEnv('PATH', bin + delimiter + process.env.PATH);
    await writeFile(join(cwd, '.takt', 'config.yaml'), JSON.stringify({
      provider: 'mock', pr_summary: { custom_scripts: true, recording: commands },
    }));
    invalidateAllResolvedConfigCache();
    await publish(first);
    const { html } = await savedPage();
    const savedRecordings = Array.from(html.matchAll(/download="(cli|tui)\.cast" href="data:application\/x-asciicast;base64,([^"\s]+)"/gu),
      ([, kind, bytes]) => [kind, Buffer.from(bytes!, 'base64').toString('utf8')]);
    expect(savedRecordings).toEqual([
      ['cli', [header, ...cliEvents, ''].join('\n')],
      ['tui', [header, ...tuiEvents, ''].join('\n')],
    ]);
    const reviewCalls = vi.mocked(executeIsolatedStructuredInternalAgent).mock.calls;
    expect(reviewCalls).toHaveLength(1);
    const [instruction, input] = reviewCalls[0]!;
    expect(instruction).toContain('Never include secrets, credentials or personal information.');
    expect(Object.keys(JSON.parse(input)).sort()).toEqual([
      'criteria', 'diff', 'diffTruncated', 'files', 'objective', 'omittedFiles', 'tests',
    ]);
    expect(body).not.toContain('.cast');
  });

  it.each([false, true])('keeps a successful direct workflow result and its summary with Playwright installed=%s', async (installed) => {
    const runDirectory = join(cwd, '.takt', 'runs', 'capture-unavailable');
    await mkdir(runDirectory, { recursive: true });
    await writeFile(join(cwd, '.takt', 'config.yaml'), JSON.stringify({ provider: 'mock', pr_summary: {
      custom_scripts: true,
      screenshot: { command: { executable: 'fixture-app' }, ready_url: 'http://127.0.0.1:4173/ready',
        pages: [{ url: 'http://127.0.0.1:4173/' }] },
    } }));
    invalidateAllResolvedConfigCache();
    const capture = vi.spyOn(captureModule, 'captureSummaryMedia').mockImplementation(projectBrowserUnavailable(cwd, installed));
    try {
      const result = { success: true, runDirectory };
      await expect(executeDirectWorkflowWithSummary({ task: 'Capture successful run', cwd, projectCwd: cwd, workflowIdentifier: 'default' },
        async () => result)).resolves.toBe(result);
      const { html } = await savedPage();
      expect(html).toContain('Capture successful run');
      expect(html).toContain(installed ? 'Chromium is unavailable' : 'Playwright is unavailable.');
      expect(capture).toHaveBeenCalledOnce();
    } finally {
      capture.mockRestore();
    }
  });

  it.each(['unborn', 'first commit', 'disabled', 'broken HEAD', 'failed', 'stopped'] as const)(
    'preserves the local queued task outcome and saves the eligible run summary (%s)', async (state) => {
      const project = join(cwd, 'standalone');
      const projectGit = (args: string[], input?: string) => git(['-C', project, ...args], input);
      await mkdir(join(project, '.takt'), { recursive: true });
      projectGit(['init', '-q', '-b', 'main']);
      await writeFile(join(project, '.takt', '.gitignore'), '*\n');
      await writeFile(join(project, '.takt', 'config.yaml'), 'provider: mock\n'
        + (state === 'disabled' ? 'pr_summary:\n  enabled: false\n' : ''));
      await writeFile(join(project, '.gitignore'), 'ignored.txt\n');
      if (state === 'broken HEAD') await writeFile(join(project, '.git', 'refs', 'heads', 'main'), `${'9'.repeat(40)}\n`);
      const runner = new TaskRunner(project);
      const task = runner.addTask('Save the local result', { workflow: 'default', worktree: false, auto_pr: false });
      const claim = runner.claimTask(task.name, 'builtin');
      if (claim.kind !== 'claimed') throw new Error('Expected a claimed task');
      const logFile = join(project, '.takt', 'summary-debug.log');
      const workflowFailureReason = 'Workflow failed after writing the report';
      let head: string | undefined;
      resetDebugLogger();
      initDebugLogger({ enabled: true, logFile });
      const result = await executeTaskAndCompleteWithDetails(claim.task, runner, project, async (request) => {
        expect(request.cwd).toBe(project);
        const runDirectory = join(project, '.takt', 'runs', request.reportDirName!);
        const reportDirectory = join(runDirectory, 'reports');
        const staged = 'Staged proof for the initial run';
        await writeFile(join(project, 'report.txt'), `${staged}\nUnstaged continuation\n`);
        const blob = projectGit(['hash-object', '-w', '--stdin'], `${staged}\n`);
        projectGit(['update-index', '--add', '--cacheinfo', '100644', blob, 'report.txt']);
        if (state === 'first commit') {
          head = projectGit(['commit-tree', projectGit(['write-tree']), '-m', 'First result']);
          projectGit(['update-ref', 'refs/heads/main', head]);
        }
        await writeFile(join(project, 'notes.txt'), 'Untracked proof\n');
        await writeFile(join(project, 'ignored.txt'), 'Ignored proof\n');
        await mkdir(reportDirectory, { recursive: true });
        await writeFile(join(reportDirectory, 'summary.md'), '## 要件充足\n- Save the local result：充足。\n');
        if (state === 'failed') return { success: false, reason: workflowFailureReason, runDirectory, reportDirectory };
        if (state === 'stopped') runner.requestTaskStop(undefined, claim.task.name, claim.task.executionId!);
        return { success: true, runDirectory, reportDirectory };
      }, undefined, { outputMode: 'silent' }).finally(resetDebugLogger);

      const saved = runner.listTaskStateItems().find(({ name }) => name === task.name);
      if (saved?.runSlug === undefined) throw new Error('Expected the saved task to identify its run');
      const key = summaryKey('run', saved.runSlug);
      if (state === 'failed' || state === 'stopped') {
        const expectedReason = state === 'failed' ? workflowFailureReason : expect.stringContaining('stopped by manager');
        expect(result).toMatchObject({ success: false, failureReason: expectedReason });
        expect(saved).toMatchObject({ status: 'failed', failure: { error: result.failureReason } });
        if (state === 'stopped') {
          expect(result).toMatchObject({ runSlug: saved.runSlug,
            completion: { success: false, interrupted: true, workflowResult: 'aborted', failureReason: result.failureReason } });
          expect(saved.completion).toEqual(result.completion);
        }
        await expect(lstat(join(project, '.takt', 'summaries', `${key}.html`))).rejects.toMatchObject({ code: 'ENOENT' });
        return;
      }

      expect(result.success).toBe(true);
      expect(saved.status).toBe('completed');
      const { pages } = await listSummaryPages(project);
      if (state === 'disabled' || state === 'broken HEAD') {
        expect(pages).toEqual([]);
        if (state === 'broken HEAD') expect(await readFile(logFile, 'utf8')).toContain('resolve-run-base');
      } else {
        expect(pages.map((page) => page.key)).toEqual([key]);
        const html = (await readSummaryPage(project, key))?.toString('utf8');
        for (const text of ['report.txt', 'Staged proof for the initial run', 'Unstaged continuation', 'Untracked proof',
          head ?? 'Commit unavailable']) expect(html).toContain(text);
        expect(html).not.toContain('Ignored proof');
      }
    },
  );

  async function publishArtifact(artifactName: string): Promise<string> {
    const runPath = `.takt/make/${artifactName}/.takt/runs/run-1`;
    const artifactRoot = join(cwd, '.takt', 'make', artifactName);
    const runDirectory = join(cwd, runPath);
    const reportDirectory = join(runDirectory, 'reports');
    await mkdir(join(artifactRoot, 'workflows'), { recursive: true });
    await mkdir(reportDirectory, { recursive: true });
    await writeFile(join(artifactRoot, 'workflows', 'review.yaml'), `name: ${artifactName}\n`);
    await writeFile(join(artifactRoot, 'workflows', 'unchanged.yaml'), 'name: unchanged\n');
    await writeFile(join(artifactRoot, 'workflows', 'added.yaml'), 'name: added\n');
    await writeFile(join(runDirectory, 'internal-only.yaml'), 'name: internal-only\n');
    await writeFile(join(reportDirectory, 'workflow-maker-doctor.md'), '## Validation\n\n- Result: PASS\n');
    await writeFile(join(reportDirectory, 'workflow-maker-review.md'), '## 判定\n\napproved\n');
    await symlink(join(runDirectory, 'internal-only.yaml'), join(artifactRoot, 'workflows', 'linked.yaml'));
    await saveCompletedArtifactRunSummary({ cwd, artifactRoot, runDirectory, reportDirectory, task: 'Review an artifact',
      baseline: [
        { relativePath: join('workflows', 'review.yaml'), content: 'name: previous\n' },
        { relativePath: join('workflows', 'unchanged.yaml'), content: 'name: unchanged\n' },
        { relativePath: join('workflows', 'removed.yaml'), content: 'name: removed\n' },
      ] });
    return summaryKey('run', runPath);
  }

  it('keeps each artifact run with the same run name and includes only changed regular files', async () => {
    const firstKey = await publishArtifact('artifact-a');
    const firstPath = join(cwd, '.takt', 'summaries', `${firstKey}.html`);
    const firstHtml = await readFile(firstPath, 'utf8');
    for (const text of [base, 'workflows/review.yaml', '+name: artifact-a', 'workflows/added.yaml', '+name: added',
      'workflows/removed.yaml', '-name: removed', 'workflow-maker-doctor.md — PASS', 'workflow-maker-review.md — approved']) {
      expect(firstHtml).toContain(text);
    }
    for (const text of ['internal-only', 'workflows/unchanged.yaml', 'workflows/linked.yaml']) expect(firstHtml).not.toContain(text);
    git(['symbolic-ref', 'HEAD', 'refs/heads/unborn']);
    const secondKey = await publishArtifact('artifact-b');
    expect(secondKey).not.toBe(firstKey);
    const [earlier, later] = [firstKey, secondKey].sort();
    const firstList = await listSummaryPages(cwd, { limit: 1 });
    expect(firstList).toMatchObject({ pages: [{ key: earlier }], next: earlier });
    expect(await listSummaryPages(cwd, { after: firstList.next!, limit: 1 }))
      .toMatchObject({ pages: [{ key: later }], next: null });
    await expect(listSummaryPages(cwd, { limit: 0 })).rejects.toThrow('Invalid summary page range');
    await expect(listSummaryPages(cwd, { limit: 51 })).rejects.toThrow('Invalid summary page range');
    expect(await readSummaryMetadata(cwd, secondKey)).toEqual({ title: 'Review an artifact' });
    const secondHtml = (await readSummaryPage(cwd, secondKey))?.toString('utf8');
    expect(secondHtml).toContain('Commit unavailable');
    expect(secondHtml).toContain('+name: artifact-b');
    expect(secondHtml).not.toContain('+name: artifact-a');
    expect(await readFile(firstPath, 'utf8')).toBe(firstHtml);
  });

  it.each(['disabled', 'blocked'])('isolates %s artifact summary storage from execution', async (mode) => {
    const storage = join(cwd, '.takt', 'summaries');
    if (mode === 'disabled') {
      await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\npr_summary:\n  enabled: false\n');
      invalidateAllResolvedConfigCache();
      expect(await beginRunSummary(cwd, cwd)).toBeUndefined();
    } else {
      await writeFile(storage, 'blocked');
    }
    const key = await publishArtifact('artifact-a');
    await expect(readFile(join(storage, `${key}.html`), 'utf8')).rejects.toMatchObject({ code: mode === 'disabled' ? 'ENOENT' : 'ENOTDIR' });
    if (mode === 'blocked') expect(await readFile(storage, 'utf8')).toBe('blocked');
  });

  it('skips the artifact summary when its report directory resolves to another run', async () => {
    const artifactRoot = join(cwd, '.takt', 'make', 'artifact-a');
    const runDirectory = join(artifactRoot, '.takt', 'runs', 'run-1');
    const otherReports = join(cwd, '.takt', 'runs', 'another-run', 'reports');
    await mkdir(runDirectory, { recursive: true });
    await mkdir(otherReports, { recursive: true });
    const reportDirectory = join(runDirectory, 'reports');
    await symlink(otherReports, reportDirectory, 'dir');

    await saveCompletedArtifactRunSummary({ cwd, artifactRoot, runDirectory, reportDirectory,
      baseline: [], task: 'Review the current artifact' });

    expect(await listSummaryPages(cwd)).toEqual({ pages: [], next: null });
    expect(executeIsolatedStructuredInternalAgent).not.toHaveBeenCalled();
  });

  it.each(['includes pending head', 'excludes pending head'] as const)(
    'clears only the local goal summary covered by a publication that %s', async (history) => {
      git(['remote', 'set-url', 'origin', cwd]);
      const goal = await new GoalStore(cwd).create({
        id: 'a47dbc7d-2e9d-47c8-b825-725ffca8811d', objective: 'Review the local goal result',
        acceptanceCriteria: ['Check the goal requirement'], outOfScope: [], constraints: [], workLog: [],
        creationOrigin: 'manager', questionRoute: 'human', mode: 'local', status: 'created', executionStatus: 'active',
        acceptanceCriteriaVersion: 1, branch: 'feature', startBranch: 'main', integrationBranch: 'main',
        pullRequest: { number: 3, url },
      });
      const pending = history === 'includes pending head'
        ? first : git(['commit-tree', `${second}^{tree}`, '-p', base, '-m', 'Unpublished branch']);
      git(['update-ref', 'refs/heads/feature', pending]);
      const observed = process.platform === 'win32' ? undefined : observeSummaryGitTrace(cwd, cwd, 'SYSTEM');
      await saveIntegratedGoalSummary(cwd, goal, base, pending);
      const goalKey = summaryKey('goal', goal.id);
      const pendingPage = await readSummaryPage(cwd, goalKey);
      expect(pendingPage?.toString()).toContain(pending);
      remoteHead = second;
      await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second,
        selection: { repo: 'github.com/example/summary-fixture' } });
      expect((await readSummaryPage(cwd, summaryKey('pr', url)))?.toString()).toContain(second);
      expect(await readSummaryPage(cwd, goalKey)).toEqual(history === 'includes pending head' ? undefined : pendingPage);
      expect(await readSummaryMetadata(cwd, goalKey)).toEqual(history === 'includes pending head'
        ? undefined : expect.objectContaining({ head: pending }));
      if (observed !== undefined) expect(observed()).toEqual(expect.arrayContaining(['remote', 'ls-remote', 'fetch', 'rev-parse', 'merge-base']));
    },
  );

  it('keeps the full diff and the original PR body when publishing is turned off after an advance', async () => {
    await publish(first);
    expect(body).toContain(start);
    const before = await savedPage();
    expect(before.html).toContain('earlier.txt');

    await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\npr_summary:\n  publish: none\n');
    invalidateAllResolvedConfigCache();
    remoteHead = second;
    await publish(second, first);

    const after = await savedPage();
    expect(after.key).toBe(before.key);
    expect(after.html).toContain(second);
    expect(after.html).toContain('earlier.txt');
    expect(after.html).toContain('later.txt');
    expect(body.trim()).toBe(original);
  });

  it.each(['different pr', 'different branch', 'different head', 'local update', 'deadline'] as const)(
    'keeps the published summary when the previous head cannot be retried: %s',
    async (condition) => {
      await publish(first);
      const before = await savedPage();
      const beforeBody = body;
      const deadline = new AbortController();
      const expire = vi.spyOn(AbortSignal, 'timeout');
      if (condition === 'deadline') expire.mockReturnValueOnce(deadline.signal);
      const observations: number[] = [];
      vi.mocked(runPrCommand).mockImplementation(async (args) => {
        expect(args[1]).toBe('view');
        expect(args[2]).toBe(url);
        observations.push(performance.now());
        if (condition === 'deadline' && observations.length === 2) deadline.abort(new DOMException('Test deadline', 'TimeoutError'));
        return JSON.stringify({ url: condition === 'different pr' ? url.replace(/3$/, '4') : url,
          headRefOid: condition === 'different head' ? base : first,
          headRefName: condition === 'different branch' ? 'other' : 'feature', baseRefOid: base, baseRefName: 'main' });
      });
      try {
        await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second, previousHead: first,
          headBranch: 'feature', baseBranch: 'main',
          ...(condition === 'local update' ? {} : { waitForPreviousHead: true }) });
      } finally {
        expire.mockRestore();
      }
      expect(observations).toHaveLength(condition === 'deadline' ? 2 : 1);
      if (condition === 'deadline') expect(observations[1]! - observations[0]!).toBeGreaterThanOrEqual(200);
      expect(await savedPage()).toEqual(before);
      expect(body).toBe(beforeBody);
    },
  );

  it.each(['changed report', 'identical report', 'head advanced', 'other run', 'aborted', 'local only', 'goal PR',
    'goal PR with preferred run', 'tracking disabled', 'retained diff', 'base advanced without head'] as const)(
    'refreshes the workflow summary only when it still owns the published head: %s',
    async (condition) => {
      if (condition === 'local only') {
        await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\npr_summary:\n  publish: none\n');
      }
      const goalPr = condition === 'goal PR' || condition === 'goal PR with preferred run';
      if (goalPr) {
        await new GoalStore(cwd).create({
          id: 'a47dbc7d-2e9d-47c8-b825-725ffca8811d', objective: 'Review the goal agreement',
          acceptanceCriteria: ['Check the goal requirement'], outOfScope: [], constraints: [], workLog: [],
          creationOrigin: 'manager', questionRoute: 'human', mode: 'local', status: 'created', executionStatus: 'active',
          acceptanceCriteriaVersion: 1, branch: 'feature', startBranch: 'main', integrationBranch: 'main',
          pullRequest: { number: 3, url },
        });
      }
      const runDirectory = join(cwd, '.takt', 'runs', 'workflow-review');
      const reportDirectory = join(runDirectory, 'reports');
      await mkdir(reportDirectory, { recursive: true });
      const reportPath = join(reportDirectory, 'summary.md');
      const originalReport = '## 要件充足\n- Review the workflow change：未確認。Initial observation';
      await writeFile(reportPath, originalReport);
      const summary = createWorkflowPrSummary({ task: 'Review the current workflow', runDirectory, reportDirectory },
        condition !== 'tracking disabled');
      remoteHead = second;
      const useSnapshot = condition === 'retained diff' || condition === 'base advanced without head';
      const retainedExecutionDirectory = join(cwd, '.takt', 'parent.git');
      if (useSnapshot) git(['init', '--bare', retainedExecutionDirectory]);
      const publication = { cwd, executionDirectory: cwd, url, head: second, previousHead: first };
      if (condition === 'goal PR with preferred run') {
        await savePublishedPrSummary({ ...publication,
          preferredRun: { task: 'Review the current workflow', runDirectory, reportDirectory } });
      } else {
        await summary.publish({ ...publication,
          ...(useSnapshot ? { retainedExecutionDirectory, captureDiff: true as const } : {}) });
      }
      const atPush = await savedPage();
      expect(atPush.html).toContain(second);
      if (goalPr) {
        expect(atPush.html).toContain('Review the goal agreement');
        expect(atPush.html).toContain('Check the goal requirement');
        expect(atPush.html).not.toContain('Review the current workflow');
        expect(atPush.html).not.toContain('Initial observation');
      } else {
        expect(atPush.html).toContain('Review the current workflow');
        expect(atPush.html).toContain('Initial observation');
      }
      if (condition === 'other run') {
        await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second,
          run: { task: 'Result of another run' } });
        expect((await savedPage()).html).toContain('Result of another run');
      }
      const before = await savedPage();
      const beforeBody = body;
      if (condition === 'base advanced without head') base = first;
      vi.mocked(runPrCommand).mockClear();
      const abort = new AbortController();
      if (condition === 'aborted' || condition === 'head advanced') {
        vi.mocked(executeIsolatedStructuredInternalAgent).mockImplementationOnce(async () => {
          if (condition === 'aborted') abort.abort();
          else remoteHead = base;
          return modelResult;
        });
      }
      const evidence = 'Evidence from the completed workflow';
      await writeFile(reportPath, condition === 'identical report' ? originalReport
        : `## 要件充足\n- Review the workflow change：充足。${evidence}`);
      await summary.finish(abort.signal);

      const edits = vi.mocked(runPrCommand).mock.calls.filter(([args]) => args[1] === 'edit');
      if (condition === 'changed report' || condition === 'local only' || condition === 'retained diff') {
        const after = await savedPage();
        expect(after.key).toBe(before.key);
        expect(after.html).toContain(second);
        expect(after.html).toContain(`充足 · ${evidence}`);
        expect(after.html).toContain('later.txt');
        expect(body).toContain(original);
        if (condition === 'local only') {
          expect(body).toBe(original);
          expect(edits).toHaveLength(0);
        } else {
          expect(body).toContain(`充足 · ${evidence}`);
          expect(edits).toHaveLength(1);
        }
      } else {
        expect(await savedPage()).toEqual(before);
        expect(body).toBe(beforeBody);
        expect(edits).toHaveLength(0);
        if (condition === 'head advanced') expect(remoteHead).toBe(base);
        if (condition === 'aborted') expect(abort.signal.aborted).toBe(true);
        if (condition === 'identical report' || goalPr || condition === 'tracking disabled') {
          expect(runPrCommand).not.toHaveBeenCalled();
        }
      }
    },
  );

  it('uses the saved task instruction and the latest requirements report in a non-goal summary', async () => {
    const runDirectory = join(cwd, '.takt', 'runs', 'verification');
    const reportDirectory = join(runDirectory, 'reports');
    const taskDirectory = join(runDirectory, 'context', 'task');
    await mkdir(taskDirectory, { recursive: true });
    await writeFile(join(taskDirectory, 'order.md'), 'Verify the two changed files');
    for (const [iteration, evidence] of [
      ['iteration-1', 'Superseded requirement evidence'],
      ['iteration-2', 'Current requirement evidence'],
    ] as const) {
      const directory = join(reportDirectory, iteration);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'summary.md'), [
        '## 要件充足', '',
        `- Check the changed files：充足。${evidence}`,
        '## レビュー履歴', '- Other requirement：充足。Review history alone',
        ...(iteration === 'iteration-2' ? [
          '## 品質ゲート', '| 種別 | 結果 | 証拠 |', '| --- | --- | --- |',
          '| 単体 | いずれも終了コード0。単体12件成功 | `npm test` |',
        ] : []),
      ].join('\n'));
    }

    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: first,
      run: { task: 'Fallback task', runDirectory, reportDirectory } });

    const { html } = await savedPage();
    expect(html).toContain('Verify the two changed files');
    expect(html).toContain('充足 · Current requirement evidence · iteration-2/summary.md');
    expect(html).toContain('Check the recorded verification result.');
    expect(html).not.toContain('Superseded requirement evidence');
    expect(body).toContain('充足 · Current requirement evidence · iteration-2/summary.md');
    expect(html).toContain('iteration-2/summary.md: `npm test` — いずれも終了コード0。単体12件成功');
    expect(html).not.toContain('No test result evidence recorded');

    remoteHead = second;
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second, previousHead: first });
    expect((await savedPage()).html).toContain('Current requirement evidence');

    const nextRun = join(cwd, '.takt', 'runs', 'next-verification');
    await mkdir(join(nextRun, 'reports'), { recursive: true });
    await writeFile(join(nextRun, 'reports', 'summary.md'), '## Requirement Fulfillment\n- Verify the diff — Failed — New run evidence');
    await writeFile(join(nextRun, 'reports', 'plan.md'), '## 検証計画\n| 作業 | 期待結果 |\n| --- | --- |\n| npm test | 終了コード0。単体12件成功 |');
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second,
      run: { task: 'Updated task', runDirectory: nextRun, reportDirectory: join(nextRun, 'reports') } });
    expect((await savedPage()).html).toContain('New run evidence');
    expect((await savedPage()).html).not.toContain('Current requirement evidence');
    expect((await savedPage()).html).toContain('No test result evidence recorded');
    expect(body).toContain('New run evidence');
  });

  it.each(['uploaded', 'partial', 'unsupported'] as const)('preserves the PR body when image publication is %s', async (outcome) => {
    const url = 'https://github.com/example/project/pull/12';
    const target = summaryPrTarget(url);
    const head = first;
    const observed = { head, base, headBranch: 'task', baseBranch: 'main' };
    const remote = JSON.stringify({ url, headRefOid: head, baseRefOid: base, headRefName: 'task', baseRefName: 'main' });
    const firstLink = '![Screenshot 1](https://github.com/user-attachments/assets/first-image)';
    const secondLink = '![Screenshot 2](https://github.com/user-attachments/assets/second-image)';
    let body = 'Preserved note';
    vi.mocked(runPrCommand).mockImplementation(async (args) => {
      if (args[1] === 'view') return args[4] === 'body' ? JSON.stringify({ body }) : remote;
      expect(args.slice(0, 3)).toEqual(['pr', 'edit', url]);
      if (args[3] === '--body') {
        body = args[4]!;
        return '';
      }
      expect(args[3]).toBe('--body-file');
      expect(args.slice(5).filter((_, index) => index % 2 === 0)).toEqual(['--attach', '--attach']);
      expect(await Promise.all([args[6]!, args[8]!].map(async (file) => (await readFile(file)).toString('base64'))))
        .toEqual([RED_PIXEL_PNG, GREEN_PIXEL_PNG]);
      const draft = await readFile(args[4]!, 'utf8');
      const firstDraftLink = `![Screenshot 1](./${basename(args[6]!)})`;
      const secondDraftLink = `![Screenshot 2](./${basename(args[8]!)})`;
      expect(draft).toContain(firstDraftLink);
      expect(draft).toContain(secondDraftLink);
      if (outcome === 'unsupported') throw new Error('unknown flag: --attach');
      body = draft.replace(firstDraftLink, firstLink);
      if (outcome === 'partial') throw new Error('Second upload failed');
      body = body.replace(secondDraftLink, secondLink);
      return url;
    });

    await updatePublicSummary(cwd, target, observed, 'Current verification', new AbortController().signal,
      runPublicationAttempt, [RED_PIXEL_PNG, GREEN_PIXEL_PNG]);

    const references = outcome === 'uploaded' ? [firstLink, secondLink] : outcome === 'partial' ? [firstLink] : [];
    expect(body).toBe(replacePublicSummary('Preserved note', ['Current verification', ...references].join('\n\n')));
  });

  it.each(['same', 'fenced', 'changed head', 'changed image'] as const)(
    'limits retained image references to the current managed summary (%s)', async (condition) => {
      const target = summaryPrTarget(url);
      const observed = { head: first, base, headBranch: 'feature', baseBranch: 'main' };
      const reference = '![Screenshot 1](https://github.com/user-attachments/assets/fixture-a)';
      let retry = false;
      vi.mocked(runPrCommand).mockImplementation(async (args) => {
        if (args[1] === 'view') {
          return args[4] === 'body' ? JSON.stringify({ body }) : JSON.stringify({ url,
            headRefOid: remoteHead, baseRefOid: base, headRefName: 'feature', baseRefName: 'main' });
        }
        if (args[3] === '--body') body = args[4]!;
        else {
          if (retry) throw new Error('Fixture upload rejected');
          const draft = await readFile(args[4]!, 'utf8');
          body = draft.replace('![Screenshot 1](./' + basename(args[6]!) + ')', reference);
        }
        return '';
      });
      const signal = new AbortController().signal;
      const retained = await updatePublicSummary(cwd, target, observed, 'Initial verification', signal, runPublicationAttempt, [RED_PIXEL_PNG]);
      expect(retained).toMatchObject({ state: 'confirmed', images: [{ reference }] });
      let surrounding = original;
      if (condition === 'fenced') {
        const fence = String.fromCharCode(96).repeat(3);
        surrounding = [original, '', fence + 'markdown', start, reference, '<!-- takt:pr-summary:end -->', fence].join('\n');
        body = surrounding;
      }
      if (condition === 'changed head') remoteHead = second;
      const image = condition === 'changed image' ? GREEN_PIXEL_PNG : RED_PIXEL_PNG;
      retry = true;
      await updatePublicSummary(cwd, target, { ...observed, head: remoteHead }, 'Final verification', signal,
        runPublicationAttempt, [image], retained);
      expect(body).toBe(replacePublicSummary(surrounding, condition === 'same' ? 'Final verification\n\n' + reference : 'Final verification'));
    },
  );

  it.each(['same', 'fenced', 'changed text', 'changed head', 'changed image', 'partial', 'uploaded'] as const)(
    'reconciles image references after the first GitHub body read fails (%s)', async (condition) => {
      const target = summaryPrTarget(url);
      const observed = { head: first, base, headBranch: 'feature', baseBranch: 'main' };
      const images = [RED_PIXEL_PNG, GREEN_PIXEL_PNG];
      const firstLinks = [1, 2].map((index) => `![Screenshot ${index}](https://github.com/user-attachments/assets/initial-${index})`);
      const finalLinks = [1, 2].map((index) => `![Screenshot ${index}](https://github.com/user-attachments/assets/final-${index})`);
      let writes = 0;
      let readFailed = false;
      vi.mocked(runPrCommand).mockImplementation(async (args) => {
        if (args[1] === 'view') {
          if (args[4] !== 'body') return JSON.stringify({
            url, headRefOid: remoteHead, baseRefOid: base, headRefName: 'feature', baseRefName: 'main',
          });
          if (writes === 1 && !readFailed) {
            readFailed = true;
            throw new Error('Fixture body read failed');
          }
          return JSON.stringify({ body });
        }
        if (args[3] === '--body') {
          body = args[4]!;
          return '';
        }
        writes++;
        const draft = await readFile(args[4]!, 'utf8');
        const replaceLink = (text: string, index: number, reference: string) =>
          text.replace('![Screenshot ' + index + '](./' + basename(args[4 + index * 2]!) + ')', reference);
        if (writes === 1) {
          body = replaceLink(replaceLink(draft, 1, firstLinks[0]!), 2, firstLinks[1]!);
        } else if (condition === 'uploaded' || condition === 'partial') {
          body = replaceLink(draft, 1, finalLinks[0]!);
          if (condition === 'partial') throw new Error('Fixture second upload failed');
          body = replaceLink(body, 2, finalLinks[1]!);
        } else throw new Error('Fixture upload rejected');
        return '';
      });

      const signal = new AbortController().signal;
      const retained = await updatePublicSummary(cwd, target, observed, 'Initial verification', signal, runPublicationAttempt, images);
      expect(readFailed).toBe(true);
      expect(body).toBe(replacePublicSummary(original, ['Initial verification', ...firstLinks].join('\n\n')));
      let surrounding = original;
      if (condition === 'fenced') {
        const fence = String.fromCharCode(96).repeat(3);
        surrounding = [original, '', fence + 'markdown', body.slice(body.indexOf(start)), fence].join('\n');
        body = surrounding;
      }
      if (condition === 'changed text') body = body.replace('Initial verification', 'Initial verification\n\nEdited in GitHub');
      if (condition === 'changed head') remoteHead = second;
      const finalImages = condition === 'changed image' ? [GREEN_PIXEL_PNG, GREEN_PIXEL_PNG] : images;

      await updatePublicSummary(cwd, target, { ...observed, head: remoteHead }, 'Final verification', signal,
        runPublicationAttempt, finalImages, retained);

      expect(writes).toBe(2);
      const references = {
        same: firstLinks,
        fenced: [],
        'changed text': [],
        'changed head': [],
        'changed image': [firstLinks[1]!],
        partial: [finalLinks[0]!, firstLinks[1]!],
        uploaded: finalLinks,
      }[condition];
      expect(body).toBe(replacePublicSummary(surrounding, ['Final verification', ...references].join('\n\n')));
    },
  );

  type GitHubAttachmentAttempt = {
    readonly assets: readonly (string | null)[];
    readonly readFailure?: 'once' | 'unavailable';
    readonly responseUrl?: string;
  };

  async function fakeGitHubAttachments(
    attempts: readonly GitHubAttachmentAttempt[], initialBody: string, onFailedBodyRead?: () => void,
    targets = [url],
  ) {
    const fixture = join(cwd, '.takt');
    const paths = Object.fromEntries(targets.map((target) => {
      const directory = join(fixture, 'pr-' + summaryPrTarget(target).number);
      return [target, {
        directory,
        bodyPath: join(directory, 'body'),
        requestsPath: join(directory, 'attachment-attempts'),
        readFailurePath: join(directory, 'body-read-failure'),
        failedReadsPath: join(directory, 'failed-body-reads'),
        headPath: join(directory, 'head'),
      }] as const;
    }));
    const head = { headRefOid: first, headRefName: 'feature', baseRefOid: base, baseRefName: 'main' };
    await writeFile(join(fixture, 'gh'), [
      '#!' + process.execPath,
      'const fs = require("node:fs"), path = require("node:path");',
      'const attempts = ' + JSON.stringify(attempts) + ';',
      'const [command, action, target, flag, value, ...attachments] = process.argv.slice(2);',
      'const paths = ' + JSON.stringify(paths) + ';',
      'if (command !== "pr" || !Object.hasOwn(paths, target)) process.exit(2);',
      'const { bodyPath, requestsPath: attemptsPath, readFailurePath, failedReadsPath, headPath } = paths[target];',
      'if (action === "view" && flag === "--json") {',
      '  if (value !== "body") { console.log(fs.readFileSync(headPath, "utf8")); return; }',
      '  if (fs.existsSync(readFailurePath)) {',
      '    if (fs.readFileSync(readFailurePath, "utf8") === "once") fs.unlinkSync(readFailurePath);',
      '    fs.appendFileSync(failedReadsPath, "failed\\n"); process.exit(1);',
      '  }',
      '  console.log(JSON.stringify({ body: fs.readFileSync(bodyPath, "utf8") })); return;',
      '}',
      'if (action !== "edit") process.exit(2);',
      'if (flag === "--body") { fs.writeFileSync(bodyPath, value); return; }',
      'if (flag !== "--body-file" || attachments.length !== 4 || attachments[0] !== "--attach" || attachments[2] !== "--attach") process.exit(2);',
      'const attempt = fs.existsSync(attemptsPath) ? fs.readFileSync(attemptsPath, "utf8").trimEnd().split("\\n").length : 0;',
      'fs.appendFileSync(attemptsPath, JSON.stringify([attachments[1], attachments[3]].map(file => fs.readFileSync(file).toString("base64"))) + "\\n");',
      'const result = attempts[attempt];',
      'if (result === undefined) process.exit(1);',
      'let draft = fs.readFileSync(value, "utf8");',
      'for (const [index, asset] of result.assets.entries()) {',
      '  if (asset === null) continue;',
      '  const attached = attachments[index * 2 + 1];',
      '  let replacements = 0;',
      '  draft = draft.replace(/(\\]\\()([^()\\n]+)(\\))/g, (reference, open, destination, close) => {',
      '    const spellings = [destination];',
      '    try { spellings.push(decodeURIComponent(destination)); } catch {}',
      '    if (!spellings.some(name => path.resolve(path.dirname(value), name) === attached || path.resolve(name) === attached)) return reference;',
      '    replacements++;',
      '    return open + "https://github.com/user-attachments/assets/" + asset + close;',
      '  });',
      '  if (replacements === 0) process.exit(2);',
      '}',
      'fs.writeFileSync(bodyPath, draft);',
      'fs.writeFileSync(bodyPath + "-upload-" + attempt, draft);',
      'if (result.readFailure !== undefined) fs.writeFileSync(readFailurePath, result.readFailure);',
      'console.log(result.responseUrl ?? target);',
      'if (result.assets.includes(null)) { console.error("Attachment failed"); process.exitCode = 1; }',
      '',
    ].join('\n'), { mode: 0o700 });
    for (const [target, { directory, bodyPath, headPath }] of Object.entries(paths)) {
      await mkdir(directory);
      await writeFile(bodyPath, initialBody);
      await writeFile(headPath, JSON.stringify({ url: target, ...head }));
    }
    await writeFile(join(fixture, 'config.yaml'), 'provider: mock\npr_summary:\n  publish: text_diagram_and_images\n');
    invalidateAllResolvedConfigCache();
    vi.stubEnv('PATH', fixture + delimiter + process.env.PATH);
    const actual = await vi.importActual<typeof import('../infra/github/pr-command.js')>('../infra/github/pr-command.js');
    vi.mocked(runPrCommand).mockImplementation(async (...args) => {
      try {
        return await actual.runPrCommand(...args);
      } catch (error) {
        if (args[0][1] === 'view' && args[0][4] === 'body') onFailedBodyRead?.();
        throw error;
      }
    });
    return { fixture, ...paths[url]!, paths,
      async advanceHead() { await writeFile(paths[url]!.headPath, JSON.stringify({ url, ...head, headRefOid: second })); } };
  }

  it.runIf(process.platform !== 'win32').each([
    ['same image', false, false],
    ['changed image', true, false],
    ['new URL after nonzero exit', true, true],
  ] as const)('reconciles a failed GitHub attachment after an outside body update (%s)', async (_name, changed, uploaded) => {
    const surrounding = 'Verification v1\n\n[比較画像](./before.png)';
    const latest = surrounding.replace('v1', 'v2');
    const attempts: GitHubAttachmentAttempt[] = [{ assets: ['red', 'green'] }];
    if (uploaded) attempts.push({ assets: ['new-green', null], responseUrl: '' });
    const fixture = await fakeGitHubAttachments(attempts, surrounding);
    const initialImages = [RED_PIXEL_PNG, GREEN_PIXEL_PNG];
    const images = [...initialImages];
    const capture = vi.spyOn(captureModule, 'captureSummaryMedia')
      .mockResolvedValue({ screenshots: images, recordings: {}, skipped: [] });
    const runDirectory = join(fixture.fixture, 'runs', 'failed-attachment');
    const reportDirectory = join(runDirectory, 'reports');
    const report = join(reportDirectory, 'summary.md');
    const evidence = '## Requirement Fulfillment\n- Verify the diff — Fulfilled — Fixture evidence\n';
    const workflow = createWorkflowPrSummary({ task: 'Verify the diff', runDirectory, reportDirectory }, true);
    await mkdir(reportDirectory, { recursive: true });
    await writeFile(report, evidence);
    const run = vi.mocked(runPrCommand).getMockImplementation()!;
    const fallbackWrites: string[] = [];
    let attemptsSent = 0;
    let firstDraft: string | undefined;
    vi.mocked(runPrCommand).mockImplementation(async (...args) => {
      const [command] = args;
      if (command[1] === 'edit' && command[3] === '--body') fallbackWrites.push(command[4]!);
      if (command[1] !== 'edit' || command[3] !== '--body-file') return run(...args);
      const draft = await readFile(command[4]!, 'utf8');
      if (++attemptsSent === 1) {
        firstDraft = draft;
        return run(...args);
      }
      const withoutAttachments = (value: string) => value.replace(/^!\[Screenshot [^\n]+\n*/gmu, '');
      expect(withoutAttachments(draft)).toBe(withoutAttachments(firstDraft!));
      try {
        return await run(...args);
      } finally {
        const after = await readFile(fixture.bodyPath, 'utf8');
        await writeFile(fixture.bodyPath, after.replace(surrounding, latest));
      }
    });
    try {
      await workflow.publish({ cwd, executionDirectory: cwd, url, head: first, captureDiff: true });
      if (changed) images[0] = GREEN_PIXEL_PNG;
      await writeFile(report, evidence + '\n');
      await workflow.finish();
      const saved = await savedPage();
      expect(readSummaryPresentation(Buffer.from(saved.html)).media?.screenshots).toEqual(images);
      expect((await readFile(fixture.requestsPath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line)))
        .toEqual([initialImages, images]);
      const body = await readFile(fixture.bodyPath, 'utf8');
      expect(body.startsWith(latest + '\n\n' + start)).toBe(true);
      const references = ['![Screenshot 2](https://github.com/user-attachments/assets/green)'];
      if (uploaded) references.unshift('![Screenshot 1](https://github.com/user-attachments/assets/new-green)');
      else if (!changed) references.unshift('![Screenshot 1](https://github.com/user-attachments/assets/red)');
      expect(body.match(/!\[Screenshot [^\n]+/gu)).toEqual(references);
      expect(fallbackWrites).toEqual(changed ? [body] : []);
    } finally {
      capture.mockRestore();
    }
  });

  it.runIf(process.platform !== 'win32').each(['./takt-screenshot-1.png', './unrelated.png'])(
    'keeps a surrounding Markdown link when GitHub rewrites attachment references (%s)', async (destination) => {
      const link = `[比較画像](${destination})`;
      const surrounding = original + '\n\n' + link;
      const images = [RED_PIXEL_PNG, GREEN_PIXEL_PNG];
      const { bodyPath } = await fakeGitHubAttachments([{ assets: ['first-image', 'second-image'] }], surrounding);
      const capture = vi.spyOn(captureModule, 'captureSummaryMedia')
        .mockResolvedValue({ screenshots: images, recordings: {}, skipped: [] });
      try {
        await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: first });
        const uploadedBody = await readFile(bodyPath + '-upload-0', 'utf8');
        expect(uploadedBody).toContain(link);
        expect(uploadedBody).toContain('![Screenshot 1](https://github.com/user-attachments/assets/first-image)');
        expect(await readFile(bodyPath, 'utf8')).toBe(uploadedBody);
      } finally {
        capture.mockRestore();
      }
    },
  );

  it.runIf(process.platform !== 'win32').each([false, true])(
    'chooses an attachment path after resolving an encoded Markdown destination (collision=%s)', async (collision) => {
      const id = 'abababab-abab-4bab-abab-abababababab';
      const candidate = 'takt-' + id + '-1';
      const destination = collision ? './subdirectory/../%74' + candidate.slice(1) + '.png' : './other/' + candidate + '.png';
      const link = '[比較画像](' + destination + ')';
      const { bodyPath } = await fakeGitHubAttachments([{ assets: ['first-image', null] }], original + '\n\n' + link);
      const capture = vi.spyOn(captureModule, 'captureSummaryMedia')
        .mockResolvedValue({ screenshots: [RED_PIXEL_PNG, GREEN_PIXEL_PNG], recordings: {}, skipped: [] });
      const uuid = vi.spyOn(crypto, 'randomUUID').mockReturnValue(id);
      try {
        await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: first });
        const attachedBody = await readFile(bodyPath + '-upload-0', 'utf8');
        expect(attachedBody).toContain(link);
        expect(attachedBody).toContain('![Screenshot 1](https://github.com/user-attachments/assets/first-image)');
        const args = vi.mocked(runPrCommand).mock.calls.find(([args]) => args.includes('--attach'))?.[0];
        expect(basename(args![6]!)).toBe(candidate + (collision ? '-2' : '') + '.png');
        const final = await readFile(bodyPath, 'utf8');
        expect(final).toContain(link);
        expect(final).toContain('![Screenshot 1](https://github.com/user-attachments/assets/first-image)');
        expect(final).not.toContain('![Screenshot 2]');
      } finally {
        uuid.mockRestore();
        capture.mockRestore();
      }
    },
  );

  it.runIf(process.platform !== 'win32').each(['matching PR', 'fenced', 'different PR'] as const)(
    'refreshes the workflow summary after partial GitHub attachment and body read failure (%s)', async (condition) => {
      const images = [RED_PIXEL_PNG, GREEN_PIXEL_PNG];
      const successfulReference = '![Screenshot 1](https://github.com/user-attachments/assets/first-image)';
      const { fixture, bodyPath, requestsPath, failedReadsPath } = await fakeGitHubAttachments([{
        assets: ['first-image', null], readFailure: 'once',
        responseUrl: condition === 'different PR' ? url.replace(/3$/u, '4') : url,
      }], original);
      const capture = vi.spyOn(captureModule, 'captureSummaryMedia')
        .mockResolvedValue({ screenshots: images, recordings: {}, skipped: [] });

      const runDirectory = join(fixture, 'runs', 'partial-attachment');
      const reportDirectory = join(runDirectory, 'reports');
      const report = join(reportDirectory, 'summary.md');
      const summary = createWorkflowPrSummary({ task: 'Verify the diff', runDirectory, reportDirectory }, true);
      await mkdir(reportDirectory, { recursive: true });
      await writeFile(report, '## Requirement Fulfillment\n- Verify the diff — Fulfilled — Initial evidence\n');
      await summary.publish({ cwd, executionDirectory: cwd, url, head: first, captureDiff: true });

      const initial = await savedPage();
      const initialBody = await readFile(bodyPath, 'utf8');
      expect(initial.html).toContain('Initial evidence');
      expect(initialBody).toContain('Initial evidence');
      expect(initialBody).toContain(successfulReference);
      expect(initialBody.includes('![Screenshot 2](./')).toBe(condition === 'different PR');
      expect(await readFile(failedReadsPath, 'utf8')).toBe('failed\n');

      let surrounding = original;
      if (condition === 'fenced') {
        surrounding = [original, '', '~~~markdown', initialBody.slice(initialBody.indexOf(start)), '~~~'].join('\n');
        await writeFile(bodyPath, surrounding);
      }
      await writeFile(report, '## Requirement Fulfillment\n- Verify the diff — Fulfilled — Final evidence\n');
      await summary.finish();

      const final = await savedPage();
      const finalBody = await readFile(bodyPath, 'utf8');
      const attempts = (await readFile(requestsPath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
      expect(final.key).toBe(initial.key);
      expect(capture).toHaveBeenCalledOnce();
      capture.mockRestore();
      if (condition === 'different PR') {
        expect(attempts).toEqual([images]);
        expect(final.html).toBe(initial.html);
        expect(finalBody).toBe(initialBody);
        return;
      }
      expect(attempts).toEqual([images, images]);
      expect(final.html).toContain('Final evidence');
      expect(readSummaryPresentation(Buffer.from(final.html)).media?.screenshots).toEqual(images);
      expect(finalBody.startsWith(surrounding + '\n\n' + start)).toBe(true);
      const managed = finalBody.slice(surrounding.length);
      expect(managed).toContain('Final evidence');
      expect(managed.match(/!\[Screenshot [^\n]+/gu) ?? []).toEqual(condition === 'fenced' ? [] : [successfulReference]);
      expect(managed).not.toContain('![Screenshot 2](./');
    },
  );

  it.runIf(process.platform !== 'win32').each([
    'standalone', 'same report', 'advanced head', 'cancelled', 'goal PR', 'revised goal', 'goal revised during read', 'other run',
    'goal unchanged during head lookup', 'goal revised during head lookup', 'goal revised during body edit',
    'goal replaced summary', 'goal body read retry', 'goal read deadline', 'goal lock failure', 'goal edit failure',
  ] as const)(
    'finalizes a partial GitHub attachment without regenerating the summary (%s)', async (mode) => {
      const images = [RED_PIXEL_PNG, GREEN_PIXEL_PNG];
      const successfulReference = '![Screenshot 1](https://github.com/user-attachments/assets/initial-1)';
      const initialSurrounding = [original, '', '~~~markdown', '![Screenshot 2](./takt-screenshot-2.png)', '~~~'].join('\n');
      const retryLink = '[比較画像](./before.png)';
      const surrounding = mode === 'goal body read retry' ? initialSurrounding + '\n\n' + retryLink : initialSurrounding;
      const caller = new AbortController();
      let initialPublication = true;
      let publicationDeadline: AbortController | undefined;
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        if (ms !== 90_000 || mode === 'standalone' || mode === 'cancelled') return realTimeout(ms);
        publicationDeadline = new AbortController();
        return publicationDeadline.signal;
      });
      const fixture = await fakeGitHubAttachments([{
        assets: ['initial-1', null], readFailure: mode === 'standalone' ? 'once' : 'unavailable',
      }], initialSurrounding, () => {
        if (mode === 'cancelled') caller.abort();
        if (initialPublication || mode === 'goal read deadline') {
          publicationDeadline?.abort(new DOMException('Fixture publication deadline', 'TimeoutError'));
        }
      });
      const capture = vi.spyOn(captureModule, 'captureSummaryMedia')
        .mockResolvedValue({ screenshots: images, recordings: {}, skipped: [] });
      const runDirectory = join(fixture.fixture, 'runs', 'unchanged-attachment');
      const reportDirectory = join(runDirectory, 'reports');
      const report = join(reportDirectory, 'summary.md');
      const run = { task: 'Verify the diff', runDirectory, reportDirectory };
      const input = { cwd, executionDirectory: cwd, url, head: first, signal: caller.signal };
      const workflow = createWorkflowPrSummary(run, true);
      await mkdir(reportDirectory, { recursive: true });
      await writeFile(report, '## Requirement Fulfillment\n- Verify the diff — Fulfilled — Initial evidence\n');
      const goalStore = new GoalStore(cwd);
      const goalId = 'a47dbc7d-2e9d-47c8-b825-725ffca8811d';
      const pausedCommand = mode === 'goal revised during read' ? 'body' : mode === 'goal revised during body edit' ? 'edit'
        : mode === 'goal unchanged during head lookup' || mode === 'goal revised during head lookup' ? 'head' : undefined;
      const goalPr = mode.startsWith('goal ') || mode === 'revised goal';
      if (goalPr) {
        await goalStore.create({
          id: goalId, objective: 'Verify the goal summary', acceptanceCriteria: ['Check the goal evidence'],
          outOfScope: [], constraints: [], workLog: [], creationOrigin: 'manager', questionRoute: 'human',
          mode: 'local', status: 'created', executionStatus: 'active', acceptanceCriteriaVersion: 1,
          branch: 'feature', startBranch: 'main', integrationBranch: 'main', pullRequest: { number: 3, url },
        });
      }
      const revise = async () => {
        const previous = goalAgreement(await goalStore.get(goalId));
        return new DaemonPersistedFiles(cwd).reviseGoal(cwd, {
          proposalId: crypto.randomUUID(), proposalRevision: 1,
          directorConversationId: conversationId({ kind: 'daemon' }),
          managerId: conversationId({ kind: 'repository', repositoryDirectory: cwd }),
          approvedAt: '2026-12-09T00:00:00.000Z',
          goalRevision: { goalId, baseVersion: 1, previous, reason: 'Review the updated agreement' },
          agreement: { ...previous, objective: 'Revised goal summary' },
        }, caller.signal);
      };
      const agreementLockPath = join(cwd, '.takt', 'goal-agreement-' + goalId + '.lock');
      try {
        if (mode === 'standalone' || mode === 'cancelled') await savePublishedPrSummary({ ...input, run });
        else await workflow.publish({ ...input, captureDiff: true });
        initialPublication = false;
        const initial = await savedPage();
        expect(initial.html).toContain(goalPr ? 'Verify the goal summary' : 'Initial evidence');
        expect(await readFile(fixture.failedReadsPath, 'utf8')).toBe('failed\n');
        const before = await readFile(fixture.bodyPath, 'utf8');
        if (mode !== 'standalone' && mode !== 'cancelled') {
          expect(before.slice(initialSurrounding.length)).toContain('![Screenshot 2](./');
          if (mode === 'goal body read retry') await writeFile(fixture.readFailurePath, 'once');
          else if (mode !== 'goal read deadline') await rm(fixture.readFailurePath);
          if (mode === 'advanced head') await fixture.advanceHead();
          if (mode === 'revised goal') await expect(revise()).resolves.toMatchObject({ acceptanceCriteriaVersion: 2 });
          if (mode === 'other run') {
            const path = join(cwd, '.takt', 'summaries', initial.key + '.json');
            const metadata = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
            await writeFile(path,
              JSON.stringify({ ...metadata, runDirectory: join(fixture.fixture, 'runs', 'another') }));
          }
          if (pausedCommand !== undefined) {
            const paused = deferred<void>();
            const resume = deferred<void>();
            const runCommand = vi.mocked(runPrCommand).getMockImplementation()!;
            const order: string[] = [];
            vi.mocked(runPrCommand).mockImplementation(async (...args) => {
              const [command] = args;
              const editingBody = command[1] === 'edit' && command[3] === '--body';
              const stage = command[1] === 'view' ? (command[4] === 'body' ? 'body' : 'head')
                : editingBody ? 'edit' : undefined;
              if (stage === pausedCommand) {
                paused.resolve();
                await resume.promise;
              }
              const result = await runCommand(...args);
              if (editingBody) order.push('body updated');
              return result;
            });
            const finishing = workflow.finish();
            let revision: ReturnType<typeof revise> | undefined;
            try {
              await Promise.race([paused.promise, finishing.then(() => { throw new Error('Expected publication command did not start'); })]);
              expect(await readFile(fixture.bodyPath, 'utf8')).toBe(before);
              if (mode !== 'goal unchanged during head lookup') {
                expect((await lstat(agreementLockPath)).isFile()).toBe(true);
                const waiting = deferred<void>();
                const acquire = FileAsyncLock.prototype.acquire;
                const lock = vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function (this: FileAsyncLock, path, options) {
                  if (path === agreementLockPath) waiting.resolve();
                  return acquire.call(this, path, options);
                });
                try {
                  revision = revise().then((goal) => { order.push('revision saved'); return goal; });
                  await Promise.race([waiting.promise, revision]);
                  expect((await goalStore.get(goalId)).acceptanceCriteriaVersion).toBe(1);
                  expect(await readFile(fixture.bodyPath, 'utf8')).toBe(before);
                } finally {
                  lock.mockRestore();
                }
              }
            } finally {
              resume.resolve();
              await Promise.all([finishing, revision]);
            }
            if (revision !== undefined) {
              expect(order).toEqual(['body updated', 'revision saved']);
              expect((await goalStore.get(goalId)).acceptanceCriteriaVersion).toBe(2);
            }
          } else if (mode === 'goal body read retry') {
            const runCommand = vi.mocked(runPrCommand).getMockImplementation()!;
            let competingWrite: Promise<void> | undefined;
            vi.mocked(runPrCommand).mockImplementation(async (...args) => {
              try {
                return await runCommand(...args);
              } catch (error) {
                if (args[0][1] === 'view' && args[0][4] === 'body') {
                  // Queue a competing writer before the failed read returns to the finalization attempt.
                  competingWrite = new FileAsyncLock().exclusiveWithAcquisitionTimeout(agreementLockPath, async () => {
                    await writeFile(fixture.bodyPath, surrounding + before.slice(initialSurrounding.length));
                  }, { signal: caller.signal, timeoutMs: 1000 });
                }
                throw error;
              }
            });
            await workflow.finish();
            await expect(competingWrite).resolves.toBeUndefined();
            expect(await readFile(fixture.failedReadsPath, 'utf8')).toBe('failed\nfailed\n');
          } else if (mode === 'goal replaced summary') {
            const replacement = replacePublicSummary(before, 'New publication');
            await writeFile(fixture.bodyPath, replacement);
            await workflow.finish();
            expect(await readFile(fixture.bodyPath, 'utf8')).toBe(replacement);
          } else if (mode === 'goal lock failure') {
            const acquire = FileAsyncLock.prototype.acquire;
            const lock = vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function (this: FileAsyncLock, path, options) {
              if (path === agreementLockPath) return Promise.reject(new Error('Fixture agreement lock failure'));
              return acquire.call(this, path, options);
            });
            vi.mocked(runPrCommand).mockClear();
            try {
              await workflow.finish();
              expect(runPrCommand).not.toHaveBeenCalled();
            } finally {
              lock.mockRestore();
            }
          } else if (mode === 'goal edit failure') {
            const runCommand = vi.mocked(runPrCommand).getMockImplementation()!;
            vi.mocked(runPrCommand).mockClear().mockImplementation(async (...args) => {
              if (args[0][1] === 'edit') throw new Error('Fixture body edit failure');
              return runCommand(...args);
            });
            await workflow.finish();
            expect(vi.mocked(runPrCommand).mock.calls.map(([args]) => args[1])).toEqual(['view', 'view', 'edit']);
          } else {
            await workflow.finish();
          }
        }
        expect(await savedPage()).toEqual(initial);
        expect(readSummaryPresentation(Buffer.from(initial.html)).media?.screenshots).toEqual(images);
        const body = await readFile(fixture.bodyPath, 'utf8');
        expect(body.startsWith(surrounding + '\n\n' + start)).toBe(true);
        const references = body.slice(surrounding.length).match(/!\[Screenshot [^\n]+/gu);
        const stillPending = mode === 'advanced head' || mode === 'cancelled' || mode === 'other run'
          || mode === 'revised goal' || mode === 'goal read deadline' || mode === 'goal lock failure' || mode === 'goal edit failure';
        if (mode === 'goal replaced summary') {
          expect(references).toBeNull();
        } else if (stillPending) {
          expect(body).toBe(before);
          expect(references?.[0]).toBe(successfulReference);
          expect(references?.[1]).toMatch(/^!\[Screenshot 2\]\(\.\//u);
        } else {
          expect(references).toEqual([successfulReference]);
        }
        if (goalPr) {
          const edits = vi.mocked(runPrCommand).mock.calls.filter(([args]) => args[1] === 'edit' && args[3] === '--body');
          expect(edits).toHaveLength(mode === 'goal edit failure' ? 1 : stillPending || mode === 'goal replaced summary' ? 0 : 1);
          await expect(lstat(agreementLockPath)).rejects.toMatchObject({ code: 'ENOENT' });
        }
        expect((await readFile(fixture.requestsPath, 'utf8')).trimEnd()).toBe(JSON.stringify(images));
      } finally {
        capture.mockRestore();
        timeout.mockRestore();
      }
    },
  );

  it.runIf(process.platform !== 'win32').each([
    ['finish', 'advanced head'], ['finish', 'same head'], ['finish', 'finish first'],
    ['publish', 'advanced head'], ['publish', 'same head'], ['publish', 'finish first'], ['publish', 'slow finalization'],
    ['standalone', 'same head'],
  ] as const)(
    'serializes attachment finalization with goal completion (%s, %s)', async (entry, mode) => {
      const images = [RED_PIXEL_PNG, GREEN_PIXEL_PNG];
      const priorVerification = 'Verification v1';
      const priorChecks = 'Human checks v1';
      const verification = 'Verification v2';
      const checks = 'Human checks v2';
      const link = '[比較画像](./before.png)';
      const surrounding = ['<!-- takt:goal-pr:start -->', priorVerification, priorChecks,
        '<!-- takt:goal-pr:end -->', link].join('\n\n');
      const finishFirst = mode === 'finish first' || mode === 'slow finalization';
      const immediate = entry !== 'finish';
      const completionHead = mode === 'same head' ? first : second;
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      const initialDeadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
        ms === 90_000 && !immediate ? initialDeadline.signal : realTimeout(ms));
      const readFailure = entry === 'finish' ? 'unavailable' : undefined;
      const fixture = await fakeGitHubAttachments([{ assets: ['initial-1', null], readFailure }],
        surrounding, () => initialDeadline.abort(new DOMException('Fixture publication deadline', 'TimeoutError')));
      const regenerationStarted = deferred<void>();
      const resumeRegeneration = deferred<void>();
      const capture = vi.spyOn(captureModule, 'captureSummaryMedia')
        .mockResolvedValueOnce({ screenshots: images, recordings: {}, skipped: [] })
        .mockImplementation(async () => {
          regenerationStarted.resolve();
          await resumeRegeneration.promise;
          return { screenshots: [], recordings: {}, skipped: [] };
        });
      const remote = join(fixture.fixture, 'completion-remote.git');
      const repositoryUrl = 'https://github.com/example/summary-fixture.git';
      git(['init', '--bare', remote]);
      git(['push', remote, 'main:main', first + ':refs/heads/feature']);
      git(['config', 'url.' + remote + '.insteadOf', repositoryUrl]);
      git(['update-ref', 'refs/heads/feature', completionHead]);
      await writeFile(join(fixture.fixture, 'config.yaml'),
        'provider: mock\nvcs_provider: github\npr_summary:\n  publish: text_diagram_and_images\n');
      invalidateAllResolvedConfigCache();
      const goalId = 'a47dbc7d-2e9d-47c8-b825-725ffca8811d';
      const pullRequest = { number: 3, url };
      const goals = new GoalStore(cwd);
      await goals.create({
        id: goalId, objective: 'Verify the goal summary', acceptanceCriteria: ['Check the goal evidence'],
        outOfScope: [], constraints: [], workLog: [], creationOrigin: 'manager', questionRoute: 'human',
        mode: 'local', status: 'created', executionStatus: 'active', acceptanceCriteriaVersion: 1,
        branch: 'feature', startBranch: 'main', integrationBranch: 'main', pullRequest,
      });
      const workflow = createWorkflowPrSummary({ task: 'Verify the diff', runDirectory: join(fixture.fixture, 'run'),
        reportDirectory: join(fixture.fixture, 'run', 'reports') }, false);
      const findPr = vi.spyOn(GitHubProvider.prototype, 'findExistingPr').mockReturnValue(pullRequest);
      const pushedHead = () => git(['--git-dir', remote, 'rev-parse', 'refs/heads/feature']);
      const details = vi.spyOn(GitHubProvider.prototype, 'fetchPrDetails').mockImplementation(async () => {
        const headSha = pushedHead();
        if (headSha === second) await fixture.advanceHead();
        return { ...pullRequest, prUrl: url, headSha, headBranch: 'feature', baseBranch: 'main',
          sameRepository: true, headRepositoryUrl: repositoryUrl, headRepositoryPushUrls: [repositoryUrl] };
      });
      const operationPaused = deferred<void>();
      const resumeOperation = deferred<void>();
      const attachmentWritten = deferred<void>();
      const resumeAttachment = deferred<void>();
      const editBeforeCompletion = deferred<void>();
      const resumeEdit = deferred<void>();
      const completionRequestedLock = deferred<void>();
      const finalizationRequestedLock = deferred<void>();
      const agreementLockPath = join(cwd, '.takt', 'goal-agreement-' + goalId + '.lock');
      const writes: { kind: 'completion' | 'attachment' | 'regeneration'; body: string }[] = [];
      const complete = () => completeGoal(cwd, goalId, completionHead, verification, 'approve', undefined,
        { question: false, awaiting_merge: false, completed: false, progress: false, blocked: false, custom: false }, checks, 'en');
      const publication = { cwd, executionDirectory: cwd, url, head: first };
      const publish = () => entry === 'standalone' ? savePublishedPrSummary(publication)
        : workflow.publish({ ...publication, captureDiff: true });
      let finalizing: Promise<void> | undefined;
      let completing: ReturnType<typeof complete> | undefined;
      try {
        if (!immediate) {
          await publish();
          timeout.mockRestore();
          await rm(fixture.readFailurePath);
        }
        const runCommand = vi.mocked(runPrCommand).getMockImplementation()!;
        let watchOperations = !immediate;
        let completionCanWrite = false;
        let paused = false;
        let failStandaloneRead = entry === 'standalone';
        vi.mocked(runPrCommand).mockImplementation(async (...args) => {
          const [command] = args;
          const edit = command[1] === 'edit' && command[3] === '--body';
          const headRead = command[1] === 'view' && command[4] !== 'body';
          if (immediate && command[1] === 'edit' && command[3] === '--body-file') {
            try {
              return await runCommand(...args);
            } finally {
              attachmentWritten.resolve();
              await resumeAttachment.promise;
            }
          }
          if (watchOperations && !paused && (finishFirst ? edit : headRead)) {
            paused = true;
            operationPaused.resolve();
            await resumeOperation.promise;
          }
          if (immediate && !finishFirst && edit && !completionCanWrite) {
            // Keep an unlocked edit pending until completion has saved the new body.
            editBeforeCompletion.resolve();
            await resumeEdit.promise;
          }
          if (failStandaloneRead && command[1] === 'view' && command[4] === 'body' && writes[0]?.kind === 'completion') {
            failStandaloneRead = false;
            await writeFile(fixture.readFailurePath, 'once');
          }
          const previousBody = edit ? await readFile(fixture.bodyPath, 'utf8') : undefined;
          const result = await runCommand(...args);
          if (edit) {
            const updatedBody = await readFile(fixture.bodyPath, 'utf8');
            const kind = updatedBody.includes(verification) && !previousBody?.includes(verification) ? 'completion'
              : updatedBody.includes('![Screenshot 1](') ? 'attachment' : 'regeneration';
            writes.push({ kind, body: updatedBody });
          }
          return result;
        });
        if (immediate) {
          finalizing = publish();
          await Promise.race([attachmentWritten.promise, finalizing.then(() => {
            throw new Error('Expected the initial attachment to be written');
          })]);
          watchOperations = true;
        }
        const initial = await savedPage();
        const before = await readFile(fixture.bodyPath, 'utf8');
        expect(before).toContain('![Screenshot 2](./');
        const startFinalization = () => {
          resumeAttachment.resolve();
          return finalizing ??= workflow.finish();
        };
        const acquire = FileAsyncLock.prototype.acquire;
        const lock = vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function (this: FileAsyncLock, path, options) {
          if (path === agreementLockPath) {
            const requested = options.ownerPurpose === undefined ? completionRequestedLock : finalizationRequestedLock;
            requested.resolve();
          }
          return acquire.call(this, path, options);
        });
        try {
          const firstOperation = finishFirst ? startFinalization() : (completing = complete());
          if (immediate && !finishFirst) {
            // Queue completion behind the initial attachment and ahead of finalization.
            await Promise.race([completionRequestedLock.promise, firstOperation.then(() => {
              throw new Error('Expected goal completion to request the agreement lock');
            })]);
            resumeAttachment.resolve();
          }
          await Promise.race([operationPaused.promise, firstOperation.then(() => {
            throw new Error('Expected the first publication operation to pause');
          })]);
          expect((await lstat(agreementLockPath)).isFile()).toBe(true);
          const secondOperation = finishFirst ? (completing = complete()) : startFinalization();
          const secondRequest = finishFirst ? completionRequestedLock : finalizationRequestedLock;
          await Promise.race([secondRequest.promise, editBeforeCompletion.promise, secondOperation.then(() => {
            throw new Error('Expected the second publication operation to wait for the agreement lock');
          })]);
          if (mode === 'slow finalization') {
            await Promise.race([delay(6_000), secondOperation.then(() => {
              throw new Error('Goal completion advanced during attachment finalization');
            })]);
          }
          expect(pushedHead()).toBe(first);
          expect(await readFile(fixture.bodyPath, 'utf8')).toBe(before);
        } finally {
          lock.mockRestore();
          completionCanWrite = true;
          resumeOperation.resolve();
        }
        await Promise.race([regenerationStarted.promise, completing!.then(() => {
          throw new Error('Expected summary regeneration after goal completion');
        })]);
        resumeEdit.resolve();
        await finalizing;
        if (immediate && entry === 'publish') await workflow.finish();
        expect(pushedHead()).toBe(completionHead);
        expect(await goals.get(goalId)).toMatchObject({ acceptanceCriteriaVersion: 1, pullRequest,
          completion: { goalSha: completionHead, summary: verification, humanChecks: checks } });
        const expectedOrder = {
          'advanced head': ['completion'],
          'same head': ['completion', 'attachment'],
          'finish first': ['attachment', 'completion'],
          'slow finalization': ['attachment', 'completion'],
        }[mode];
        expect(writes.map(({ kind }) => kind)).toEqual(expectedOrder);
        const latest = await readFile(fixture.bodyPath, 'utf8');
        const completionBody = writes.find(({ kind }) => kind === 'completion')!.body;
        const outsideSummary = latest.slice(0, latest.indexOf(start));
        expect(outsideSummary).toBe(completionBody.slice(0, completionBody.indexOf(start)));
        expect(outsideSummary).toContain(link);
        expect(outsideSummary).toContain(verification);
        expect(outsideSummary).toContain(checks);
        expect(latest).not.toContain(priorVerification);
        expect(latest).not.toContain(priorChecks);
        const references = latest.slice(latest.indexOf(start)).match(/!\[Screenshot [^\n]+/gu);
        expect(references?.[0]).toBe('![Screenshot 1](https://github.com/user-attachments/assets/initial-1)');
        expect(references).toHaveLength(mode === 'advanced head' ? 2 : 1);
        expect(await savedPage()).toEqual(initial);
        expect(readSummaryPresentation(Buffer.from(initial.html)).media?.screenshots).toEqual(images);
        expect((await readFile(fixture.requestsPath, 'utf8')).trimEnd()).toBe(JSON.stringify(images));
        if (entry === 'standalone') expect(await readFile(fixture.failedReadsPath, 'utf8')).toBe('failed\n');
        const writesBeforeRegeneration = writes.length;
        resumeRegeneration.resolve();
        expect(await completing).toMatchObject({ status: 'awaiting_merge' });
        expect(writes.slice(writesBeforeRegeneration).map(({ kind }) => kind)).toEqual(['regeneration']);
        expect((await savedPage()).html).toContain(completionHead);
      } finally {
        resumeOperation.resolve();
        resumeAttachment.resolve();
        resumeEdit.resolve();
        resumeRegeneration.resolve();
        await Promise.allSettled([finalizing, completing]);
        findPr.mockRestore();
        details.mockRestore();
        capture.mockRestore();
        timeout.mockRestore();
      }
    },
  );

  it.runIf(process.platform !== 'win32').each([
    ['initial', 'advance'], ['initial', 'keep'], ['initial', 'publish first'],
    ['fallback', 'advance'], ['fallback', 'keep'], ['fallback', 'publish first'],
  ] as const)('serializes the %s publication edit and goal completion (%s)', async (stage, change) => {
    const firstEdit = stage === 'initial';
    const advanced = change === 'advance';
    const publishFirst = change === 'publish first';
    const completionHead = advanced || publishFirst ? second : first;
    const link = '[比較画像](./before.png)';
    const originalBody = `<!-- takt:goal-pr:start -->\n\nVerification v1\n\nHuman checks v1\n\n<!-- takt:goal-pr:end -->\n\n${link}`;
    const fixture = await fakeGitHubAttachments(firstEdit ? [{ assets: ['initial-1', 'initial-2'] }] : [], originalBody);
    const goalId = 'a47dbc7d-2e9d-47c8-b825-725ffca8811d';
    const pullRequest = { number: 3, url };
    const repositoryUrl = 'https://github.com/example/summary-fixture.git';
    const remote = join(fixture.fixture, 'publication-remote.git');
    git(['init', '--bare', remote]);
    git(['push', remote, 'main:main', first + ':refs/heads/feature']);
    git(['config', 'url.' + remote + '.insteadOf', repositoryUrl]);
    git(['update-ref', 'refs/heads/feature', completionHead]);
    await writeFile(join(fixture.fixture, 'config.yaml'), 'provider: mock\nvcs_provider: github\npr_summary:\n  publish: text_diagram_and_images\n');
    invalidateAllResolvedConfigCache();
    await new GoalStore(cwd).create({
      id: goalId, objective: 'Verify the goal summary', acceptanceCriteria: ['Check the goal evidence'],
      outOfScope: [], constraints: [], workLog: [], creationOrigin: 'manager', questionRoute: 'human',
      mode: 'local', status: 'created', executionStatus: 'active', acceptanceCriteriaVersion: 1,
      branch: 'feature', startBranch: 'main', integrationBranch: 'main', pullRequest,
    });
    const findPr = vi.spyOn(GitHubProvider.prototype, 'findExistingPr').mockReturnValue(pullRequest);
    const pushedHead = () => git(['--git-dir', remote, 'rev-parse', 'refs/heads/feature']);
    const details = vi.spyOn(GitHubProvider.prototype, 'fetchPrDetails').mockImplementation(async () => {
      const headSha = pushedHead();
      if (headSha === second) await fixture.advanceHead();
      return { ...pullRequest, prUrl: url, headSha, headBranch: 'feature', baseBranch: 'main',
        sameRepository: true, headRepositoryUrl: repositoryUrl, headRepositoryPushUrls: [repositoryUrl] };
    });
    const images = [RED_PIXEL_PNG, GREEN_PIXEL_PNG];
    const regeneration = deferred<void>();
    const resumeRegeneration = deferred<void>();
    const capture = vi.spyOn(captureModule, 'captureSummaryMedia').mockResolvedValueOnce({ screenshots: images, recordings: {}, skipped: [] })
      .mockImplementation(async () => {
        regeneration.resolve();
        await resumeRegeneration.promise;
        return { screenshots: [], recordings: {}, skipped: [] };
      });
    const flow = new AsyncLocalStorage<'publication' | 'completion'>();
    const completionPaused = deferred<void>();
    const resumeCompletion = deferred<void>();
    const attachmentFailed = deferred<void>();
    const resumeFailure = deferred<void>();
    const publicationReady = deferred<void>();
    const editing = deferred<void>();
    const resumeUnlockedEdit = deferred<void>();
    const completionQueued = deferred<void>();
    const acquire = FileAsyncLock.prototype.acquire;
    const path = join(cwd, '.takt', 'goal-agreement-' + goalId + '.lock');
    const lock = vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function (this: FileAsyncLock, lockPath, options) {
      if (lockPath === path) {
        if (flow.getStore() === 'publication' && (firstEdit || attemptedAttachment)) publicationReady.resolve();
        if (flow.getStore() === 'completion') completionQueued.resolve();
      }
      return acquire.call(this, lockPath, options);
    });
    let attemptedAttachment = false;
    let pausedCompletion = false;
    let completedBody: string | undefined;
    const publicationEdits: string[] = [];
    const writeOrder: string[] = [];
    const runCommand = vi.mocked(runPrCommand).getMockImplementation()!;
    vi.mocked(runPrCommand).mockImplementation(async (...args) => {
      const [command] = args;
      const edit = command[1] === 'edit';
      const isAttachment = edit && command[3] === '--body-file';
      if (flow.getStore() === 'completion') {
        if (command[1] === 'view' && command[4] !== 'body' && !pausedCompletion) {
          pausedCompletion = true;
          completionPaused.resolve();
          await resumeCompletion.promise;
        }
        const result = await runCommand(...args);
        if (edit) {
          completedBody = await readFile(fixture.bodyPath, 'utf8');
          writeOrder.push('completion');
        }
        return result;
      }
      if (!firstEdit && isAttachment) {
        try { return await runCommand(...args); }
        finally {
          attemptedAttachment = true;
          attachmentFailed.resolve();
          await resumeFailure.promise;
        }
      }
      if (edit) {
        const body = isAttachment ? await readFile(command[4]!, 'utf8') : command[4]!;
        publicationReady.resolve();
        editing.resolve();
        await resumeUnlockedEdit.promise;
        publicationEdits.push(body);
      }
      const result = await runCommand(...args);
      if (edit) writeOrder.push('publication');
      return result;
    });
    const publish = () => flow.run('publication', () => savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: first }));
    const complete = () => flow.run('completion', () => completeGoal(cwd, goalId, completionHead, 'Verification v2', 'approve', undefined,
      { question: false, awaiting_merge: false, completed: false, progress: false, blocked: false, custom: false }, 'Human checks v2', 'en'));
    let publishing: ReturnType<typeof publish> | undefined;
    let completing: ReturnType<typeof complete> | undefined;
    try {
      if (!firstEdit) {
        publishing = publish();
        await Promise.race([attachmentFailed.promise, publishing.then(() => { throw new Error('Expected attachment failure'); })]);
      }
      if (publishFirst) {
        resumeFailure.resolve();
        publishing ??= publish();
        await Promise.race([editing.promise, publishing.then(() => { throw new Error('Expected the publication to start editing'); })]);
        expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ purpose: 'summary-publication' });
        completing = complete();
        await Promise.race([completionQueued.promise, completing.then(() => { throw new Error('Expected the goal lock request'); })]);
        expect(pushedHead()).toBe(first);
        expect(writeOrder).toEqual([]);
        resumeUnlockedEdit.resolve();
      } else {
        completing = complete();
        if (!firstEdit) {
          await Promise.race([completionQueued.promise, completing.then(() => { throw new Error('Expected the goal lock request'); })]);
          resumeFailure.resolve();
        }
        await Promise.race([completionPaused.promise, completing.then(() => { throw new Error('Expected goal completion to pause'); })]);
        publishing ??= publish();
        await Promise.race([publicationReady.promise, publishing.then(() => { throw new Error('Expected the publication edit'); })]);
        expect(pushedHead()).toBe(first);
      }
      resumeCompletion.resolve();
      await Promise.race([regeneration.promise, completing.then(() => { throw new Error('Expected regeneration after completion'); })]);
      const bodyAfterCompletion = completedBody!;
      resumeUnlockedEdit.resolve();
      await publishing;
      expect(pushedHead()).toBe(completionHead);
      expect(publicationEdits).toHaveLength(advanced ? 0 : 1);
      expect(writeOrder).toEqual(publishFirst ? ['publication', 'completion'] : advanced ? ['completion'] : ['completion', 'publication']);
      const completedPrefix = bodyAfterCompletion.split(start)[0]!;
      const expectedPrefix = advanced || bodyAfterCompletion.includes(start) ? completedPrefix : completedPrefix + '\n\n';
      if (!advanced && !publishFirst) expect(publicationEdits[0]?.split(start)[0]).toBe(expectedPrefix);
      const body = await readFile(fixture.bodyPath, 'utf8');
      expect(body.split(start)[0]).toBe(expectedPrefix);
      expect(body).toContain('Verification v2');
      expect(body).toContain('Human checks v2');
      expect(body).toContain(link);
      expect(readSummaryPresentation(Buffer.from((await savedPage()).html)).media?.screenshots).toEqual(images);
      resumeRegeneration.resolve();
      expect(await completing).toMatchObject({ status: 'awaiting_merge' });
    } finally {
      resumeCompletion.resolve();
      resumeFailure.resolve();
      resumeRegeneration.resolve();
      resumeUnlockedEdit.resolve();
      await Promise.allSettled([publishing, completing]);
      lock.mockRestore();
      findPr.mockRestore();
      details.mockRestore();
      capture.mockRestore();
    }
  });

  it('keeps the ordinary goal completion timeout when another goal is publishing', async () => {
    const remote = join(cwd, '.takt', 'completion-origin.git');
    git(['init', '--bare', remote]);
    git(['remote', 'set-url', 'origin', remote]);
    git(['update-ref', 'refs/heads/feature', first]);
    git(['push', 'origin', 'main', 'feature']);
    const goalId = 'a47dbc7d-2e9d-47c8-b825-725ffca8811d';
    const publishingGoal = 'a47dbc7d-2e9d-47c8-b825-725ffca8811e';
    const goals = new GoalStore(cwd);
    await goals.create({
      id: goalId, objective: 'Verify the goal completion deadline', acceptanceCriteria: ['Check the goal evidence'],
      outOfScope: [], constraints: [], workLog: [], creationOrigin: 'manager', questionRoute: 'human',
      mode: 'local', status: 'created', executionStatus: 'active', acceptanceCriteriaVersion: 1,
      branch: 'feature', startBranch: 'main', integrationBranch: 'main', pullRequest: { number: 3, url },
    });
    const ordinaryEntered = deferred<void>();
    const publicationEntered = deferred<void>();
    const release = deferred<void>();
    const ordinary = withGoalAgreementLock(cwd, goalId, undefined, async () => {
      ordinaryEntered.resolve();
      await release.promise;
    });
    const publication = withGoalAgreementLock(cwd, publishingGoal, undefined, async () => {
      publicationEntered.resolve();
      await release.promise;
    }, 'summary-publication');
    const limit = AbortSignal.timeout(10_000);
    try {
      await Promise.race([Promise.all([ordinaryEntered.promise, publicationEntered.promise]), ordinary, publication]);
      await expect(completeGoal(cwd, goalId, first, 'Updated verification', 'approve', limit,
        { question: false, awaiting_merge: false, completed: false, progress: false, blocked: false, custom: false },
        'Updated checks', 'en')).rejects.toMatchObject({ name: 'TimeoutError', message: 'I/O deadline exceeded' });
      expect(await goals.get(goalId)).toMatchObject({ status: 'created' });
      expect(vi.mocked(runPrCommand).mock.calls.filter(([command]) => command[1] === 'edit')).toHaveLength(0);
      expect(body).toBe(original);
    } finally {
      release.resolve();
      await Promise.allSettled([ordinary, publication]);
    }
  });

  it.runIf(process.platform !== 'win32')('stops the publication gh before forced process exit and unlocks the other process', async () => {
    const fixture = join(cwd, '.takt');
    const editStarted = join(fixture, 'publication-edit-pid');
    await writeFile(join(fixture, 'gh'), [
      '#!' + process.execPath,
      'const fs = require("node:fs");',
      'const [, action, url, , field] = process.argv.slice(2);',
      'if (action === "view" && field === "body") console.log(JSON.stringify({ body: "Existing body" }));',
      'else if (action === "view") console.log(JSON.stringify({ url, headRefOid: ' + JSON.stringify(first)
        + ', baseRefOid: ' + JSON.stringify(base) + ', headRefName: "feature", baseRefName: "main" }));',
      'else if (action === "edit") {',
      '  fs.writeFileSync(' + JSON.stringify(editStarted) + ', String(process.pid));',
      '  setInterval(() => {}, 1000);',
      '} else process.exitCode = 2;',
    ].join('\n'), { mode: 0o700 });
    const goalId = 'a47dbc7d-2e9d-47c8-b825-725ffca8811d';
    await new GoalStore(cwd).create({
      id: goalId, objective: 'Verify forced publication shutdown', acceptanceCriteria: ['Check the goal evidence'],
      outOfScope: [], constraints: [], workLog: [], creationOrigin: 'manager', questionRoute: 'human',
      mode: 'local', status: 'created', executionStatus: 'active', acceptanceCriteriaVersion: 1,
      branch: 'feature', startBranch: 'main', integrationBranch: 'main', pullRequest: { number: 3, url },
    });
    const build = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), 'dist', file)).href);
    const parent = [
      'import { savePublishedPrSummary } from ' + build('infra/pr-summary/service.js') + ';',
      'import { forceExitAfterOpenCodeCleanup } from ' + build('features/tasks/execute/forceShutdown.js') + ';',
      'const [cwd, url, head] = process.argv.slice(1);',
      'process.once("SIGINT", () => void forceExitAfterOpenCodeCleanup());',
      'await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head });',
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '-e', parent, cwd, url, first], {
      env: { PATH: fixture + delimiter + process.env.PATH, HOME: cwd, TAKT_CONFIG_DIR: join(fixture, 'user'), TAKT_PROVIDER: 'mock' },
      stdio: 'ignore',
    });
    const observed = observeSummaryChild(child);
    const cancelWait = new AbortController();
    let waiting: Promise<void> | undefined;
    let ghPid: number | undefined;
    try {
      ghPid = Number(await vi.waitFor(() => readFile(editStarted, 'utf8'), { timeout: 15_000 }));
      const lockPath = join(fixture, 'goal-agreement-' + goalId + '.lock');
      expect(JSON.parse(await readFile(lockPath, 'utf8'))).toMatchObject({ pid: child.pid, purpose: 'summary-publication' });
      const entered = vi.fn(async () => {
        expect(() => process.kill(ghPid!, 0)).toThrow(/ESRCH/u);
      });
      waiting = withGoalAgreementLock(cwd, goalId, cancelWait.signal, entered);
      await Promise.race([delay(4_000), waiting.then(() => { throw new Error('Entered a lock held by a live gh'); })]);
      expect(entered).not.toHaveBeenCalled();
      await Promise.race([delay(2_000), waiting.then(() => { throw new Error('Entered a lock held by a live gh'); })]);
      expect(entered).not.toHaveBeenCalled();
      child.kill('SIGINT');
      expect(await observed.exit()).toEqual({ code: 130, signal: null });
      await waiting;
      expect(entered).toHaveBeenCalledOnce();
      await expect(lstat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      cancelWait.abort();
      if (ghPid !== undefined) {
        try { process.kill(ghPid, 'SIGKILL'); } catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error;
        }
      }
      await observed.stop();
      await Promise.allSettled([waiting]);
    }
  });

  it.runIf(process.platform !== 'win32')('lets another goal retry its publication while the first goal waits for an edit', async () => {
    const secondUrl = url.replace(/3$/u, '4');
    const goalIds = ['a47dbc7d-2e9d-47c8-b825-725ffca8811d', 'a47dbc7d-2e9d-47c8-b825-725ffca8811e'] as const;
    const targets = [url, secondUrl];
    const fixture = await fakeGitHubAttachments([{ assets: ['initial-1', null] }], original, undefined, targets);
    const goals = new GoalStore(cwd);
    for (const [index, id] of goalIds.entries()) {
      await goals.create({
        id, objective: 'Verify an independent goal publication', acceptanceCriteria: ['Check the goal evidence'],
        outOfScope: [], constraints: [], workLog: [], creationOrigin: 'manager', questionRoute: 'human',
        mode: 'local', status: 'created', executionStatus: 'active', acceptanceCriteriaVersion: 1,
        branch: 'feature', startBranch: 'main', integrationBranch: 'main', pullRequest: { number: index + 3, url: targets[index]! },
      });
    }
    const images = [RED_PIXEL_PNG, GREEN_PIXEL_PNG];
    const capture = vi.spyOn(captureModule, 'captureSummaryMedia').mockResolvedValue({ screenshots: images, recordings: {}, skipped: [] });
    const firstEditStarted = deferred<void>();
    const secondReadFailed = deferred<void>();
    const resumeFirstEdit = deferred<void>();
    const resumeSecondRetry = deferred<void>();
    const attachmentWrites = new Set<string>();
    const edits: string[] = [];
    let failSecondRead = true;
    const runCommand = vi.mocked(runPrCommand).getMockImplementation()!;
    vi.mocked(runPrCommand).mockImplementation(async (...args) => {
      const [command] = args;
      const target = command[2]!;
      if (command[1] === 'edit' && command[3] === '--body-file') {
        try { return await runCommand(...args); } finally { attachmentWrites.add(target); }
      }
      if (target === secondUrl && attachmentWrites.has(target) && command[1] === 'view' && command[4] === 'body' && failSecondRead) {
        failSecondRead = false;
        await writeFile(fixture.paths[target]!.readFailurePath, 'once');
        try { return await runCommand(...args); } finally {
          secondReadFailed.resolve();
          await resumeSecondRetry.promise;
        }
      }
      if (target === url && command[1] === 'edit' && command[3] === '--body') {
        firstEditStarted.resolve();
        await resumeFirstEdit.promise;
      }
      const result = await runCommand(...args);
      if (command[1] === 'edit' && command[3] === '--body') edits.push(target);
      return result;
    });
    const publish = (target: string) => savePublishedPrSummary({ cwd, executionDirectory: cwd, url: target, head: first });
    const firstPublication = publish(url);
    let secondPublication: Promise<void> | undefined;
    let completing: Promise<void> | undefined;
    try {
      await Promise.race([firstEditStarted.promise, firstPublication.then(() => { throw new Error('Expected the first edit'); })]);
      secondPublication = publish(secondUrl);
      await Promise.race([secondReadFailed.promise, secondPublication.then(() => { throw new Error('Expected the body read to fail'); })]);
      completing = withGoalAgreementLock(cwd, goalIds[0], undefined, async () => {
        const body = await readFile(fixture.bodyPath, 'utf8');
        expect(body).not.toContain('![Screenshot 2](./');
        await runPrCommand(['pr', 'edit', url, '--body', body + '\n\nGoal completion'], cwd);
      });
      resumeSecondRetry.resolve();
      await secondPublication;
      expect(edits).toEqual([secondUrl]);
      expect(await readFile(fixture.paths[secondUrl]!.bodyPath, 'utf8')).not.toContain('![Screenshot 2](./');
      expect(await readFile(fixture.bodyPath, 'utf8')).toContain('![Screenshot 2](./');
      resumeFirstEdit.resolve();
      await Promise.all([firstPublication, completing]);
      expect(edits).toEqual([secondUrl, url, url]);
      expect(await readFile(fixture.bodyPath, 'utf8')).toContain('Goal completion');
      expect([...attachmentWrites].sort()).toEqual([...targets].sort());
      for (const target of targets) {
        expect((await readFile(fixture.paths[target]!.requestsPath, 'utf8')).trim().split('\n')).toHaveLength(1);
      }
    } finally {
      resumeFirstEdit.resolve();
      resumeSecondRetry.resolve();
      await Promise.allSettled([firstPublication, secondPublication, completing]);
      capture.mockRestore();
    }
  });

  it.runIf(process.platform !== 'win32')('finalizes each pending PR when final reports are not tracked', async () => {
    const targets = [url, url.replace(/3$/u, '4')];
    const images = [RED_PIXEL_PNG, GREEN_PIXEL_PNG];
    const recording = '{"version":2,"width":80,"height":24}\n[0,"o","Captured fixture output"]\n';
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    let deadline: AbortController | undefined;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      if (ms !== 90_000) return realTimeout(ms);
      deadline = new AbortController();
      return deadline.signal;
    });
    const fixture = await fakeGitHubAttachments([{ assets: ['initial-1', null], readFailure: 'unavailable' }],
      original, () => deadline?.abort(new DOMException('Fixture publication deadline', 'TimeoutError')), targets);
    const capture = vi.spyOn(captureModule, 'captureSummaryMedia')
      .mockResolvedValue({ screenshots: images, recordings: { cli: recording }, skipped: [] });
    const runDirectory = join(fixture.fixture, 'runs', 'untracked-attachments');
    const workflow = createWorkflowPrSummary({ task: 'Review multiple PRs', runDirectory, reportDirectory: join(runDirectory, 'reports') }, false);
    const pages = new Map<string, { key: string; html: string }>();
    try {
      for (const target of targets) {
        await workflow.publish({ cwd, executionDirectory: cwd, url: target, head: first, captureDiff: true });
        const { bodyPath, readFailurePath, failedReadsPath } = fixture.paths[target]!;
        expect(await readFile(failedReadsPath, 'utf8')).toBe('failed\n');
        expect(await readFile(bodyPath, 'utf8')).toContain('![Screenshot 2](./');
        const key = summaryKey('pr', summaryPrTarget(target).key);
        const page = await readSummaryPage(cwd, key);
        if (page === undefined) throw new Error('Missing saved summary');
        expect(readSummaryPresentation(page).media).toEqual({ screenshots: images, recordings: { cli: recording } });
        pages.set(target, { key, html: page.toString('utf8') });
        await rm(readFailurePath);
      }
      await workflow.finish();
      for (const [target, { key, html }] of pages) {
        expect((await readSummaryPage(cwd, key))?.toString('utf8')).toBe(html);
        const { bodyPath, requestsPath } = fixture.paths[target]!;
        const updated = await readFile(bodyPath, 'utf8');
        expect(updated).toContain('![Screenshot 1](https://github.com/user-attachments/assets/initial-1)');
        expect(updated).not.toContain('![Screenshot 2]');
        expect((await readFile(requestsPath, 'utf8')).trimEnd()).toBe(JSON.stringify(images));
      }
    } finally {
      timeout.mockRestore();
      capture.mockRestore();
    }
  });

  it.runIf(process.platform !== 'win32').each([false, true])(
    'keeps the first attachment after a partial final upload and read failure only for the same image (%s)', async (changed) => {
      const images = [RED_PIXEL_PNG, GREEN_PIXEL_PNG];
      const link = '[比較画像](./takt-screenshot-1.png)';
      const surrounding = original + '\n\n' + link;
      const recording = '{"version":2,"width":80,"height":24}\n[0,"o","Captured fixture output"]\n';
      const fixture = await fakeGitHubAttachments([
        { assets: ['initial-1', 'initial-2'] },
        { assets: ['final-1', null], readFailure: 'once' },
      ], surrounding);
      const capture = vi.spyOn(captureModule, 'captureSummaryMedia')
        .mockResolvedValue({ screenshots: images, recordings: { cli: recording }, skipped: [] });
      const runDirectory = join(fixture.fixture, 'runs', 'final-attachment');
      const reportDirectory = join(runDirectory, 'reports');
      const report = join(reportDirectory, 'summary.md');
      const workflow = createWorkflowPrSummary({ task: 'Verify the diff', runDirectory, reportDirectory }, true);
      await mkdir(reportDirectory, { recursive: true });
      await writeFile(report, '## Requirement Fulfillment\n- Verify the diff — Fulfilled — Initial evidence\n');
      try {
        await workflow.publish({ cwd, executionDirectory: cwd, url, head: first, captureDiff: true });
        const initial = await savedPage();
        expect(await readFile(fixture.bodyPath, 'utf8')).toContain('assets/initial-2');
        if (changed) images[1] = RED_PIXEL_PNG;
        await writeFile(report, '## Requirement Fulfillment\n- Verify the diff — Fulfilled — Final evidence\n');
        await workflow.finish();
        const final = await savedPage();
        expect(final.key).toBe(initial.key);
        expect(final.html).toContain('Final evidence');
        expect(readSummaryPresentation(Buffer.from(final.html)).media).toEqual({ screenshots: images, recordings: { cli: recording } });
        expect(await readFile(fixture.bodyPath + '-upload-1', 'utf8')).toContain(link);
        const body = await readFile(fixture.bodyPath, 'utf8');
        expect(body.startsWith(surrounding + '\n\n' + start)).toBe(true);
        expect(body).toContain('Final evidence');
        const references = ['![Screenshot 1](https://github.com/user-attachments/assets/final-1)'];
        if (!changed) references.push('![Screenshot 2](https://github.com/user-attachments/assets/initial-2)');
        expect(body.match(/!\[Screenshot [^\n]+/gu)).toEqual(references);
        expect(await readFile(fixture.failedReadsPath, 'utf8')).toBe('failed\n');
        expect((await readFile(fixture.requestsPath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line)))
          .toEqual([[RED_PIXEL_PNG, GREEN_PIXEL_PNG], images]);
        expect(capture).toHaveBeenCalledOnce();
      } finally {
        capture.mockRestore();
      }
    },
  );

  it.runIf(process.platform !== 'win32').each(['public', 'authorized private', 'restricted private', 'partial', 'retry', 'unverified capture'] as const)(
    'uploads screenshots only within the verified GitLab project (%s)', async (mode) => {
      const mrUrl = 'https://gitlab.example.test/deployment/example/project/-/merge_requests/3';
      const target = summaryPrTarget(mrUrl);
      const token = 'fixture-token';
      const project = { path_with_namespace: 'example/project', visibility: mode === 'public' ? 'public' : 'private',
        enforce_auth_checks_on_uploads: ['authorized private', 'partial', 'retry', 'unverified capture'].includes(mode) };
      const mergeRequest = { web_url: mrUrl, iid: 3, source_branch: 'feature', target_branch: 'main',
        sha: first, diff_refs: { start_sha: base, head_sha: first }, description: original };
      const uploaded = '/uploads/' + 'a'.repeat(32) + '/takt-screenshot-1.png';
      const tool = [
        '#!' + process.execPath,
        'const fs = require("node:fs"); const args = process.argv.slice(2);',
        'if (args[0] === "config") { process.stdout.write("deployment"); process.exit(); }',
        'if (args[0] !== "api" || args[1] !== "--hostname" || args[2] !== "gitlab.example.test") process.exit(1);',
        'const [endpoint, , method, flag, payload] = args.slice(3);',
        'if (endpoint === "projects/example%2Fproject") { process.stdout.write(' + JSON.stringify(JSON.stringify(project)) + '); process.exit(); }',
        'if (endpoint === "projects/example%2Fproject/uploads" && method === "POST" && flag === "--form") {',
        '  if (fs.existsSync(".takt/fail-upload")) process.exit(2);',
        '  const file = payload.slice("file=@".length);',
        '  fs.appendFileSync(".takt/uploads", fs.readFileSync(file).toString("base64") + "\\n");',
        '  if (!file.endsWith("takt-screenshot-1.png")) process.exit(2);',
        '  process.stdout.write(' + JSON.stringify(JSON.stringify({ url: uploaded })) + '); process.exit(); }',
        'if (endpoint !== "projects/example%2Fproject/merge_requests/3") process.exit(1);',
        'if (method === "PUT") fs.writeFileSync(".takt/mr-body", payload);',
        'const mr = ' + JSON.stringify(mergeRequest) + ';',
        'if (fs.existsSync(".takt/mr-body")) mr.description = fs.readFileSync(".takt/mr-body", "utf8").slice("description=".length);',
        'process.stdout.write(JSON.stringify(mr));',
      ].join('\n') + '\n';
      await writeFile(join(cwd, 'glab'), tool, { mode: 0o700 });
      vi.stubEnv('PATH', cwd + delimiter + process.env.PATH);
      vi.stubEnv('GITLAB_TOKEN', token);
      vi.stubEnv('GITLAB_HOST', 'https://gitlab.example.test');

      const images = mode === 'partial' ? [RED_PIXEL_PNG, GREEN_PIXEL_PNG] : [RED_PIXEL_PNG];
      const observed = { head: first, base, headBranch: 'feature', baseBranch: 'main' };
      const signal = new AbortController().signal;
      if (mode === 'retry' || mode === 'unverified capture') {
        const port = await reserveFixturePort();
        const appUrl = 'http://127.0.0.1:' + port;
        const marker = join(cwd, '.takt', 'gitlab-capture');
        const release = join(cwd, '.takt', 'release-gitlab-capture');
        const app = join(cwd, '.takt', 'gitlab-capture.cjs');
        fakeConnectionTools(marker, mode === 'unverified capture' ? 'page' : undefined);
        const runDirectory = join(cwd, '.takt', 'runs', 'gitlab-summary');
        const reportDirectory = join(runDirectory, 'reports');
        const report = join(reportDirectory, 'summary.md');
        git(['remote', 'set-url', 'origin', target.repositoryUrl]);
        await writeFile(app, captureApp.replace('process.argv.slice(1)', 'process.argv.slice(2)'));
        await writeFile(join(cwd, '.takt', 'config.yaml'), JSON.stringify({
          provider: 'mock', vcs_provider: 'gitlab', pr_summary: { custom_scripts: true, publish: 'text_diagram_and_images',
            screenshot: { command: { executable: process.execPath, args: [app, String(port), marker, first, release, 'capture'] },
              ready_url: appUrl + '/ready', pages: [{ url: appUrl + '/capture' }] },
          },
        }));
        invalidateAllResolvedConfigCache();
        browserLaunch.mockImplementation(async ({ proxy }: { proxy: { server: string } }) => ({
          newContext: async () => ({ route: async () => {}, newPage: async () => ({
            goto: async (targetUrl: string) => new Promise<{ ok: () => boolean }>((resolve, reject) => {
              httpRequest(proxy.server, { path: targetUrl }, (response) => {
                response.resume();
                resolve({ ok: () => response.statusCode === 200 });
              }).once('error', reject).end();
            }),
            url: () => appUrl + '/capture', screenshot: async () => Buffer.from(RED_PIXEL_PNG, 'base64'),
          }) }), close: async () => {},
        }));
        const workflow = createWorkflowPrSummary({ task: 'Capture GitLab verification', runDirectory, reportDirectory }, true);
        await mkdir(reportDirectory, { recursive: true });
        await writeFile(report, '## Requirement Fulfillment\n- Verify the diff — Fulfilled — New verification\n');
        await writeFile(release, '');
        try {
          expect(verifySummaryPrTarget(cwd, mrUrl, {})).toEqual(target);
          expect(await inspectSummaryPr(cwd, target, signal)).toMatchObject(observed);
          await workflow.publish({ cwd, executionDirectory: cwd, url: mrUrl, head: first, captureDiff: true, signal });
          const before = await readFile(join(cwd, '.takt', 'mr-body'), 'utf8');
          expect(before).toContain('New verification');
          if (mode === 'retry') expect(before).toContain(uploaded);
          else {
            expect(before).not.toContain(uploaded);
            expect((await savedPage()).html).toContain('application connection could not be verified');
          }
          await writeFile(join(cwd, '.takt', 'fail-upload'), '');
          await writeFile(report, '## Requirement Fulfillment\n- Verify the diff — Fulfilled — Final verification\n');
          await workflow.finish(signal);
        } finally {
          await stopFixtureApp(marker);
        }
      } else await updatePublicSummary(cwd, target, observed, 'New verification', signal, runPublicationAttempt, images);

      const description = await readFile(join(cwd, '.takt', 'mr-body'), 'utf8');
      const uploads = readFile(join(cwd, '.takt', 'uploads'), 'utf8');
      expect(description).toContain(original);
      expect(description).toContain(mode === 'retry' || mode === 'unverified capture' ? 'Final verification' : 'New verification');
      if (mode === 'restricted private' || mode === 'unverified capture') {
        await expect(uploads).rejects.toMatchObject({ code: 'ENOENT' });
        expect(description).not.toContain('/uploads/');
      } else {
        expect((await uploads).trimEnd().split('\n')).toEqual(images);
        expect(description).toContain('![Screenshot 1](' + uploaded + ')');
        expect(description).not.toContain('![Screenshot 2]');
      }
    },
  );

  it('waits for GitLab diff references on the configured HTTP endpoint and preserves its description', async () => {
    const origin = 'http://gitlab.example.test:8080';
    const mrUrl = `${origin}/deployment/example/project/-/merge_requests/3`;
    git(['remote', 'set-url', 'origin', `${origin}/deployment/example/project.git`]);
    await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nvcs_provider: gitlab\n');
    const response = JSON.stringify({ web_url: mrUrl, iid: 3, source_branch: 'feature', target_branch: 'main',
      sha: first, diff_refs: { start_sha: base, head_sha: first }, description: original });
    const pending = JSON.stringify({ ...JSON.parse(response), diff_refs: {} });
    const wrongIid = JSON.stringify({ ...JSON.parse(pending), iid: 4 });
    const glab = join(cwd, 'glab');
    await writeFile(glab, [
      '#!/bin/sh',
      'if [ "$1" = config ]; then printf "%s" deployment; exit; fi',
      '[ "$1" = api ] && [ "$3" = gitlab.example.test:8080 ] && [ "$4" = projects/example%2Fproject/merge_requests/3 ] || exit 1',
      'printf "%s %s\\n" "${6:-GET}" "$4" >> .takt/mr-requests',
      `if [ "$TAKT_TEST_WRONG_IID" = yes ]; then printf '%s' '${wrongIid}'; exit; fi`,
      `if [ "$TAKT_TEST_PENDING_MR" = yes ]; then printf '%s' '${pending}'; exit; fi`,
      `if [ ! -f .takt/mr-requested ]; then touch .takt/mr-requested; printf '%s' '${pending}'; exit; fi`,
      'if [ "$6" = PUT ] && [ "$7" = --raw-field ]; then printf "%s" "$8" > .takt/mr-description; fi',
      'if [ -n "$TAKT_TEST_MR_RESPONSE" ]; then printf "%s" "$TAKT_TEST_MR_RESPONSE"; exit; fi',
      `printf '%s' '${response}'`,
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', `${cwd}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('GITLAB_TOKEN', 'fixture-token');
    vi.stubEnv('GITLAB_HOST', 'https://gitlab.example.test:8080');

    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url: mrUrl, head: first });
    expect(await listSummaryPages(cwd)).toEqual({ pages: [], next: null });
    await expect(readFile(join(cwd, '.takt', 'mr-requested'))).rejects.toMatchObject({ code: 'ENOENT' });

    vi.stubEnv('GITLAB_HOST', origin);
    vi.stubEnv('TAKT_TEST_WRONG_IID', 'yes');
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url: mrUrl, head: first,
      signal: AbortSignal.timeout(1500), selection: { number: 3 } });
    expect((await readFile(join(cwd, '.takt', 'mr-requests'), 'utf8')).trim().split('\n')).toHaveLength(1);
    expect(await listSummaryPages(cwd)).toEqual({ pages: [], next: null });
    vi.stubEnv('TAKT_TEST_WRONG_IID', undefined);
    vi.stubEnv('TAKT_TEST_PENDING_MR', 'yes');
    const controller = new AbortController();
    const pendingSummary = savePublishedPrSummary({ cwd, executionDirectory: cwd, url: mrUrl, head: first,
      signal: controller.signal, selection: { number: 3 } });
    try {
      await vi.waitFor(async () => {
        const requests = await readFile(join(cwd, '.takt', 'mr-requests'), 'utf8');
        expect(requests.trim().split('\n').length).toBeGreaterThanOrEqual(3);
      });
    } finally {
      controller.abort();
      await pendingSummary;
    }
    expect(await listSummaryPages(cwd)).toEqual({ pages: [], next: null });
    await expect(readFile(join(cwd, '.takt', 'mr-description'))).rejects.toMatchObject({ code: 'ENOENT' });
    vi.stubEnv('TAKT_TEST_PENDING_MR', undefined);
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url: mrUrl, head: first,
      run: { task: 'Review the merge request' } });

    const description = await readFile(join(cwd, '.takt', 'mr-description'), 'utf8');
    expect(description).toContain(`description=${original}`);
    expect(description).toContain(start);
    expect((await savedPage()).html).toContain('earlier.txt');
    expect(runPrCommand).not.toHaveBeenCalled();

    const target = summaryPrTarget(mrUrl);
    const signal = new AbortController().signal;
    const observed = await inspectSummaryPr(cwd, target, signal);
    const mrDescription = description.slice('description='.length);
    const publishedText = mrDescription.split(`${start}\n`)[1]!.split('\n<!-- takt:pr-summary:end -->')[0]!;
    const requests = join(cwd, '.takt', 'mr-requests');
    await writeFile(requests, '');
    vi.stubEnv('TAKT_TEST_MR_RESPONSE', JSON.stringify({ ...JSON.parse(response), description: mrDescription }));
    const before = await savedPage();

    await updatePublicSummary(cwd, target, observed, publishedText, signal, runPublicationAttempt);
    expect((await readFile(requests, 'utf8')).match(/^GET /gmu)).toHaveLength(1);

    vi.stubEnv('TAKT_TEST_MR_RESPONSE', JSON.stringify({ ...JSON.parse(response), description: mrDescription,
      sha: second, diff_refs: { start_sha: base, head_sha: second } }));
    await expect(updatePublicSummary(cwd, target, observed, 'Revised summary', signal, runPublicationAttempt)).rejects.toThrow();
    expect((await readFile(requests, 'utf8')).trim().split('\n').map((request) => request.split(' ')[0]))
      .toEqual(['GET', 'GET', 'GET']);
    expect(await readFile(join(cwd, '.takt', 'mr-description'), 'utf8')).toBe(description);
    expect(await savedPage()).toEqual(before);
  });

  it.each([
    'https://other.example.test/example/summary-fixture/pull/3',
    'https://github.com/example/other/pull/3',
    'https://github.com/example/summary-fixture/pull/4',
    'https://github.com/example/summary-fixture/-/merge_requests/3',
  ])('rejects a mismatched response URL before a summary lookup: %s', async (responseUrl) => {
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url: responseUrl, head: first, selection: { number: 3 } });
    expect(runPrCommand).not.toHaveBeenCalled();
    expect(await listSummaryPages(cwd)).toEqual({ pages: [], next: null });
  });

  it.each([true, false])('limits saved evidence to the authorized run (tracked metadata: %s)', async (tracked) => {
    await publish(first);
    const { key } = await savedPage();
    const metadata = `.takt/summaries/${key}.json`;
    const foreignRun = join(cwd, 'unrelated', 'run');
    const reportDirectory = join(foreignRun, 'reports');
    await mkdir(reportDirectory, { recursive: true });
    await writeFile(join(reportDirectory, 'summary.md'), '## Requirement Fulfillment\n- Fixture task — Fulfilled — Unrelated report');
    const saved = JSON.parse(await readFile(join(cwd, metadata), 'utf8')) as Record<string, unknown>;
    const recorded = { ...saved, title: 'Unrelated task', runDirectory: foreignRun, reportDirectory };
    await writeFile(join(cwd, metadata), JSON.stringify(recorded));
    if (tracked) {
      const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(recorded));
      git(['update-index', '--add', '--cacheinfo', `100644,${blob},${metadata}`]);
    }
    const observed = process.platform === 'win32' ? undefined : observeSummaryGitTrace(cwd, cwd, 'GLOBAL');
    const previousBody = body;
    vi.mocked(executeIsolatedStructuredInternalAgent).mockClear();
    remoteHead = second;
    await savePublishedPrSummary({ cwd, executionDirectory: cwd, url, head: second, previousHead: first });
    if (tracked) {
      expect(executeIsolatedStructuredInternalAgent).not.toHaveBeenCalled();
      expect(body).toBe(previousBody);
    } else expect(executeIsolatedStructuredInternalAgent).toHaveBeenCalledOnce();
    expect(body).not.toContain('Unrelated report');
    const { html } = await savedPage();
    expect(html).toContain(tracked ? first : second);
    expect(html).not.toContain('Unrelated report');
    if (observed !== undefined) expect(observed()).toContain('check-ignore');
  });

  it.each([false, true])('publishes an observed head only while the Manager remains assigned (fired: %s)', async (fired) => {
    const goal = await new GoalStore(cwd).create({
      ...goalRecord(), branch: 'feature', pullRequest: { number: 3, url },
    });
    await publish(first);
    const before = await savedPage();
    remoteHead = second;
    body = original;
    const managerId = conversationId({ kind: 'repository', repositoryDirectory: cwd });
    const managers = new DirectorManagerStateStore(getGlobalConfigDir());
    const run = vi.mocked(runPrCommand).getMockImplementation()!;
    let readBody = false;
    let verifiedAfterBody = false;
    vi.mocked(runPrCommand).mockImplementation(async (...args) => {
      const [command] = args;
      if (command[1] === 'view') {
        if (command[4] === 'body') readBody = true;
        else if (readBody && !verifiedAfterBody) {
          verifiedAfterBody = true;
          if (fired) await managers.setFired(managerId, true, new AbortController().signal);
        }
      }
      return run(...args);
    });
    const runtime = new BuiltinProjectRuntime(cwd, vi.fn(), vi.fn());
    vi.mocked(runPrCommand).mockClear();
    try {
      await runtime.refreshPrSummary({ managerId, goalId: goal.id, number: 3, url, head: second,
        headBranch: 'feature', baseBranch: 'main' }, Date.now() + 30_000);
      expect(verifiedAfterBody).toBe(true);
      const edits = vi.mocked(runPrCommand).mock.calls.filter(([command]) => command[1] === 'edit');
      expect(edits).toHaveLength(fired ? 0 : 1);
      if (fired) expect(body).toBe(original);
      else {
        expect(body).toContain(start);
        expect(await readSummaryMetadata(cwd, before.key)).toMatchObject({ head: second });
      }
    } finally { await runtime.close(); }
  });

  it.each([
    ['first', 'OPEN', true, 1], ['saved', 'OPEN', true, 0], ['first', 'OPEN', false, 0],
    ['first', 'CLOSED', true, 0], ['first', 'MERGED', true, 0], ['first', 'closes during summary', true, 1],
    ['first', 'loses assignment', true, 0],
  ] as const)('publishes a deferred %s PR with state %s and notifications=%s', async (publication, state, enabled, noticeCount) => {
    await writeFile(join(cwd, '.takt', 'config.yaml'), `provider: mock\nmanager:\n  notifications:\n    awaiting_merge: ${enabled}\n`);
    invalidateAllResolvedConfigCache();
    const pullRequest = { number: 3, url };
    const store = new GoalStore(cwd);
    const goal = await store.create({
      ...goalRecord(), branch: 'feature', status: 'awaiting_merge', ...(publication === 'saved' ? { pullRequest } : {}),
      completion: { goalBranch: 'feature', targetBranch: 'main', goalSha: second, summary: 'Reviewed goal evidence',
        humanChecks: 'Open the result', instructions: [], pendingPullRequestBody: pullRequest,
        changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } },
    });
    remoteHead = second;
    const managerId = conversationId({ kind: 'repository', repositoryDirectory: cwd });
    const observation = { managerId, goalId: goal.id, ...pullRequest, head: second, headBranch: 'feature', baseBranch: 'main' };
    vi.spyOn(slackWebhook, 'getSlackWebhookUrl').mockReturnValue('https://example.invalid/fixture-webhook');
    const send = vi.spyOn(slackWebhook, 'sendSlackNotification').mockResolvedValue(undefined);
    const run = vi.mocked(runPrCommand).getMockImplementation()!;
    vi.mocked(runPrCommand).mockImplementation(async (...args) => {
      if (args[0][4]?.includes('isCrossRepository')) {
        return JSON.stringify({ url, headRefName: 'feature', baseRefName: 'main', headRefOid: remoteHead,
          isCrossRepository: false, body, state: state === 'closes during summary' || state === 'loses assignment' ? 'OPEN' : state });
      }
      const output = await run(...args);
      if (state === 'loses assignment' && args[0][1] === 'edit') {
        await new DirectorManagerStateStore(getGlobalConfigDir()).setFired(managerId, true, new AbortController().signal);
      }
      return args[0][4]?.includes('baseRefOid') ? JSON.stringify({
        ...JSON.parse(output), state: state === 'closes during summary' ? 'CLOSED' : state,
      }) : output;
    });
    const runtime = new BuiltinProjectRuntime(cwd, vi.fn(), vi.fn());
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const refreshed = runtime.refreshPrSummary(observation, Date.now() + 30_000);
        if (state === 'loses assignment') await expect(refreshed).rejects.toThrow();
        else await refreshed;
      }
      const saved = await store.get(goal.id);
      expect(saved.notifications?.filter(({ source }) => source === 'goal_pr_published') ?? []).toHaveLength(noticeCount);
      expect(send).toHaveBeenCalledTimes(noticeCount);
      if (state === 'OPEN' || state === 'closes during summary') expect(saved.pullRequest).toEqual(pullRequest);
      const edits = vi.mocked(runPrCommand).mock.calls.filter(([command]) => command[1] === 'edit');
      if (noticeCount === 1) {
        const [webhook, message, signal] = send.mock.calls[0]!;
        expect(webhook).toBe('https://example.invalid/fixture-webhook');
        expect(message).toContain(url);
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal).toBe(edits[0]?.[2]?.signal);
      }
      if (state === 'closes during summary' || state === 'loses assignment') {
        expect(await readSummaryMetadata(cwd, summaryKey('pr', url))).toBeUndefined();
        expect(edits).toHaveLength(1);
        if (state === 'loses assignment') expect(saved.completion?.pendingPullRequestBody).toEqual(pullRequest);
      } else if (state !== 'OPEN') {
        expect(saved.completion?.pendingPullRequestBody).toEqual(pullRequest);
        expect(edits).toHaveLength(0);
      }
    } finally {
      send.mockRestore();
      vi.mocked(slackWebhook.getSlackWebhookUrl).mockRestore();
      await runtime.close();
    }
  });

  it.each(['MERGED', 'CLOSED'] as const)('checks a verified pending PR when it was already %s', async (state) => {
    git(['remote', 'remove', 'origin']);
    const pullRequest = { number: 3, url };
    const goal = await new GoalStore(cwd).create({
      ...goalRecord(), branch: 'feature', status: 'awaiting_merge',
      completion: { goalBranch: 'feature', targetBranch: 'main', goalSha: second, summary: 'Reviewed goal evidence',
        humanChecks: 'Open the result', instructions: [], pendingPullRequestBody: pullRequest,
        changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } },
    });
    // The reported merge commit has no ancestry relationship to the reviewed PR commit.
    vi.mocked(runPrCommand).mockResolvedValue(JSON.stringify({ ...pullRequest, headRefName: 'feature', baseRefName: 'main',
      headRefOid: first, baseRefOid: base, mergeCommit: state === 'MERGED' ? { oid: base } : null, state }));
    const notifications = { completed: false, awaiting_merge: false, progress: false, blocked: false, custom: false, question: false };
    await expect(checkGoalCompletion(cwd, goal.id, undefined, notifications)).resolves.toMatchObject({ included: false });
    expect(runPrCommand).toHaveBeenCalledOnce();
    vi.mocked(runPrCommand).mockResolvedValue(JSON.stringify({ ...pullRequest, headRefName: 'feature', baseRefName: 'main',
      headRefOid: second, baseRefOid: base, mergeCommit: state === 'MERGED' ? { oid: base } : null, state }));
    const result = await checkGoalCompletion(cwd, goal.id, undefined, notifications);
    expect(result).toMatchObject({ included: state === 'MERGED' });
    expect(vi.mocked(runPrCommand).mock.calls.some(([command]) => command[1] === 'edit')).toBe(false);
  });

  it.each(['observer', 'manual'] as const)('retries the first summary after a recovered PR body (%s)', async (entry) => {
    if (entry === 'manual') {
      const origin = join(cwd, '.takt', 'fixture-origin.git');
      git(['init', '--bare', origin]);
      git(['remote', 'set-url', 'origin', origin]);
      git(['push', 'origin', 'refs/heads/main', 'refs/heads/feature']);
    }
    const retryCompletion = () => completeGoal(cwd, goalRecord().id, second, 'Retry saved evidence', 'approve', undefined,
      { completed: false, awaiting_merge: false, progress: false, blocked: false, custom: false, question: false }, undefined, 'en');
    const pullRequest = { number: 3, url };
    const goal = await new GoalStore(cwd).create({
      ...goalRecord(), branch: 'feature', status: 'awaiting_merge', pullRequest,
      completion: { goalBranch: 'feature', targetBranch: 'main', goalSha: second, summary: 'Reviewed goal evidence',
        humanChecks: 'Open the result', instructions: [], pendingPullRequestBody: pullRequest,
        changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } },
    });
    remoteHead = second;
    const managerId = conversationId({ kind: 'repository', repositoryDirectory: cwd });
    const observation = { managerId, goalId: goal.id, ...pullRequest, head: second, headBranch: 'feature', baseBranch: 'main' };
    const key = summaryKey('pr', url);
    const run = vi.mocked(runPrCommand).getMockImplementation()!;
    vi.mocked(runPrCommand).mockImplementation(async (...args) => args[0][4]?.includes('isCrossRepository')
      ? JSON.stringify({ url, headRefName: 'feature', baseRefName: 'main', headRefOid: remoteHead, isCrossRepository: false, body, state: 'OPEN' })
      : run(...args));
    const write = privateFiles.writePrivateFile;
    let rejected = 0;
    const failedWrite = vi.spyOn(privateFiles, 'writePrivateFile').mockImplementation(async (...args) => {
      if (basename(args[0]) === `${key}.json` && rejected++ === 0) throw new Error('Fixture metadata write failure');
      await write(...args);
    });
    const edits = () => vi.mocked(runPrCommand).mock.calls.filter(([command]) => command[1] === 'edit');
    const firstWorker = new BuiltinProjectRuntime(cwd, vi.fn(), vi.fn());
    try {
      if (entry === 'manual') expect(await retryCompletion()).toMatchObject({ status: 'awaiting_merge' });
      else await firstWorker.refreshPrSummary(observation, Date.now() + 30_000);
      expect(rejected).toBe(1);
      expect(await readSummaryMetadata(cwd, key)).toBeUndefined();
      expect(body).toContain('Reviewed goal evidence');
      expect(edits()).toHaveLength(1);
    } finally {
      failedWrite.mockRestore();
      await firstWorker.close();
    }

    const nextWorker = new BuiltinProjectRuntime(cwd, vi.fn(), vi.fn());
    try {
      await nextWorker.refreshPrSummary({ ...observation, head: first }, Date.now() + 30_000);
      expect(edits()).toHaveLength(1);
      if (entry === 'manual') expect(await retryCompletion()).toMatchObject({ status: 'awaiting_merge' });
      else await nextWorker.refreshPrSummary(observation, Date.now() + 30_000);
      expect(await readSummaryMetadata(cwd, key)).toMatchObject({ head: second, published: true });
      expect(body).toContain(start);
      expect(edits()).toHaveLength(2);
      expect(vi.mocked(runPrCommand).mock.calls.filter(([command]) => command[4]?.includes('isCrossRepository'))).toHaveLength(1);
      await nextWorker.refreshPrSummary(observation, Date.now() + 30_000);
      expect(edits()).toHaveLength(2);
    } finally { await nextWorker.close(); }
  });

  it('leaves the previous metadata and PR body intact when HTML cannot be written and retries the same head', async () => {
    await publish(first);
    const key = summaryKey('pr', url);
    const before = await savedPage();
    const previousBody = body;
    const write = privateFiles.writePrivateFile;
    const failure = vi.spyOn(privateFiles, 'writePrivateFile').mockImplementation(async (...args) => {
      const path = args[0];
      if (basename(path).startsWith(`${key}.`) && path.endsWith('.html')) throw new Error('Fixture HTML write failure');
      await write(...args);
    });
    remoteHead = second;
    try { await publish(second, first); }
    finally { failure.mockRestore(); }
    expect(await readSummaryMetadata(cwd, key)).toMatchObject({ head: first, published: true });
    expect(await savedPage()).toEqual(before);
    expect(body).toBe(previousBody);

    body = original;
    await publish(second, first);
    expect((await savedPage()).html).toContain(second);
    expect(await readSummaryMetadata(cwd, key)).toMatchObject({ head: second, published: true });
    expect(body).toContain(start);
  });

  it('keeps the referenced HTML if the metadata write reports a failure after replacement', async () => {
    await publish(first);
    const { key } = await savedPage();
    const previousBody = body;
    const write = privateFiles.writePrivateFile;
    const failure = vi.spyOn(privateFiles, 'writePrivateFile').mockImplementation(async (...args) => {
      await write(...args);
      if (basename(args[0]) === `${key}.json`) throw new Error('Fixture sync failure after metadata replacement');
    });
    remoteHead = second;
    try { await publish(second, first); }
    finally { failure.mockRestore(); }
    expect(await readSummaryMetadata(cwd, key)).toMatchObject({ head: second, published: true });
    expect((await savedPage()).html).toContain(`Commit <code>${second}</code>`);
    expect(body).toBe(previousBody);
  });

  it('resolves the current HTML if the previous generation is removed during a read', async () => {
    await publish(first);
    const { key } = await savedPage();
    const read = privateFiles.readPrivateFile;
    let advanced = false;
    const replaceAfterRead = vi.spyOn(privateFiles, 'readPrivateFile').mockImplementation(async (...args) => {
      const result = await read(...args);
      if (!advanced && basename(args[0]) === `${key}.json`) {
        advanced = true;
        remoteHead = second;
        await publish(second, first);
      }
      return result;
    });
    try {
      expect((await readSummaryPage(cwd, key))?.toString('utf8')).toContain(`Commit <code>${second}</code>`);
      expect(advanced).toBe(true);
    } finally { replaceAfterRead.mockRestore(); }
  });

  it.each(['advanced', 'advanced without report', 'no conflict', 'conflict resolved', 'conflict unresolved', 'unchanged', 'rejected'] as const)('publishes only a successful sync which advances the remote: %s', async (outcome) => {
    const conflicted = outcome === 'conflict resolved' || outcome === 'conflict unresolved';
    const advanced = outcome === 'advanced' || outcome === 'advanced without report' || outcome === 'no conflict' || outcome === 'conflict resolved';
    const withReport = outcome === 'advanced' || outcome === 'conflict resolved';
    const remote = join(cwd, '.takt', 'origin.git');
    git(['init', '--bare', remote]);
    git(['remote', 'set-url', 'origin', remote]);
    vi.stubEnv('GH_REPO', 'github.com/example/summary-fixture');
    git(['update-ref', 'refs/heads/feature', first]);
    git(['push', 'origin', 'feature']);
    await publish(first);
    const oldPage = await savedPage();
    let syncedBase = second;
    if (conflicted) {
      git(['config', 'user.name', 'Fixture']);
      git(['config', 'user.email', 'fixture@example.test']);
      const blob = git(['hash-object', '-w', '--stdin'], 'base-side change\n');
      const tree = git(['mktree'], `100644 blob ${blob}\tearlier.txt\n`);
      syncedBase = git(['commit-tree', tree, '-p', base, '-m', 'Conflicting base']);
    }
    if (outcome !== 'unchanged') git(['update-ref', 'refs/heads/main', syncedBase]);
    git(['push', 'origin', 'main']);
    if (outcome === 'rejected') {
      const hooks = join(remote, 'hooks');
      await mkdir(hooks, { recursive: true });
      git(['--git-dir', remote, 'config', 'core.hooksPath', hooks]);
      await writeFile(join(hooks, 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    }
    const provider = new GitHubProvider();
    vi.spyOn(provider, 'checkCliStatus').mockReturnValue({ available: true });
    vi.spyOn(provider, 'fetchPrReviewComments').mockReturnValue({
      number: 3, title: 'Sync result', body: original, url, headRefName: 'feature', baseRefName: 'main',
      comments: [], reviews: [], files: [],
    });
    body = original;
    vi.mocked(runPrCommand).mockClear();
    let firstDetails = true;
    vi.mocked(runPrCommand).mockImplementation(async (args) => {
      if (args[1] === 'edit') { body = args[4]!; return ''; }
      if (args[4] === 'body') return JSON.stringify({ body });
      const observedHead = firstDetails ? first : git(['--git-dir', remote, 'rev-parse', 'feature']);
      firstDetails = false;
      return JSON.stringify({ url, headRefOid: observedHead,
        headRefName: 'feature', baseRefOid: git(['--git-dir', remote, 'rev-parse', 'main']), baseRefName: 'main' });
    });

    const task = 'Sync the PR for the current review';
    const evidence = 'Verified the synchronized branch after the push';
    const resolution = 'merged by the conflict resolver';
    const trace = process.platform === 'win32' ? undefined : observeSummaryGitTrace(join(cwd, '.git'), cwd,
      outcome === 'advanced' || outcome === 'conflict resolved' ? 'SYSTEM' : 'GLOBAL',
      ['rev-parse', '--verify', 'refs/remotes/origin/feature']);
    let result;
    if (advanced || conflicted) {
      const workflowIdentifier = join(cwd, '.takt', 'sync-review.yaml');
      const effect = conflicted || outcome === 'no conflict' ? 'resolve_conflicts_with_ai' : 'sync_with_root';
      await writeFile(workflowIdentifier, [
        'name: sync-review', 'max_steps: infinite', 'initial_step: sync', 'steps:', '  - name: sync', '    kind: system',
        '    effects:', `      - type: ${effect}`, '        pr: 3', '    rules:',
        `      - condition: when(effect.sync.${effect}.success == true)`, '        next: verify',
        '      - condition: when(true)', '        next: ABORT', '  - name: verify', '    persona: coder',
        '    edit: false', '    instruction: Verify the synchronized branch',
        ...(withReport ? ['    output_contracts:', '      report:', '        - name: summary.md', '          format: "# Result"'] : []),
        '    rules:', '      - condition: when(true)', '        next: COMPLETE',
      ].join('\n'));
      const resolver = vi.spyOn(conflictResolver, 'runSyncConflictResolver');
      const mergeBaseBranch = syncGit.mergeBaseBranch;
      const merge = vi.spyOn(syncGit, 'mergeBaseBranch');
      if (conflicted) {
        merge.mockImplementation((...args) => {
          try {
            mergeBaseBranch(...args);
          } catch (error) {
            // Exercise conflict handling with the stderr diagnostic it consumes and Git's real unmerged index.
            if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string'
              && /CONFLICT/u.test(error.stdout)) {
              Object.assign(error, { stderr: error.stdout });
            }
            throw error;
          }
        });
      }
      setMockScenario([
        ...(outcome === 'conflict resolved' ? [{ persona: 'conflict-resolver', status: 'done' as const, content: 'Resolved.',
          fileWrites: [{ path: 'earlier.txt', content: `${resolution}\n` }] }] : []),
        ...(outcome === 'conflict unresolved' ? [{ persona: 'conflict-resolver', status: 'error' as const,
          content: 'The conflict remains unresolved.' }] : []),
        ...(advanced ? [{ status: 'done' as const, content: 'Verified.' }] : []),
        ...(withReport ? [{ status: 'done' as const, content: `## 要件充足\n- Sync the branch：充足。${evidence}` }] : []),
      ]);
      try {
        result = await runWorkflowExecution({
          cwd, projectCwd: cwd, task, workflowIdentifier, outputMode: 'silent',
          runPathsDirectory: join(cwd, '.takt', 'runs'),
        }, { gitProvider: provider });
        if (conflicted) {
          expect(resolver, JSON.stringify(result)).toHaveBeenCalledOnce();
          await expect(lstat(resolver.mock.calls[0]![0].cwd)).rejects.toMatchObject({ code: 'ENOENT' });
        }
      } finally {
        merge.mockRestore();
        resolver.mockRestore();
        resetScenario();
      }
    } else {
      result = await syncWithRootEffect({ cwd, projectCwd: cwd, task, gitProvider: provider }, { pr: 3 });
    }

    if (trace !== undefined) expect(trace()).toEqual(outcome === 'conflict unresolved' ? [] : ['rev-parse']);
    expect(result.success, JSON.stringify(result)).toBe(outcome !== 'rejected' && outcome !== 'conflict unresolved');
    const head = git(['--git-dir', remote, 'rev-parse', 'feature']);
    if (advanced) {
      if (conflicted) {
        expect(git(['rev-parse', `${head}^1`])).toBe(first);
        expect(git(['rev-parse', `${head}^2`])).toBe(syncedBase);
      } else {
        expect(head).toBe(second);
      }
      expect(git(['rev-parse', 'refs/heads/feature'])).toBe(head);
      const { html, key } = await savedPage();
      expect(key).toBe(oldPage.key);
      expect(html).toContain(head);
      expect(html).toContain(task);
      if (conflicted) expect(html).toContain(`+${resolution}`);
      expect(body).toContain(original);
      expect(body).toContain(start);
      expect(html.includes(evidence)).toBe(withReport);
      expect(body.includes(evidence)).toBe(withReport);
      const edits = vi.mocked(runPrCommand).mock.calls.filter(([args]) => args[1] === 'edit');
      expect(edits).toHaveLength(withReport ? 2 : 1);
      expect(edits[0]?.[0][4]).toContain('No acceptance results recorded.');
      expect(edits[0]?.[0][4]).not.toContain(evidence);
    } else {
      expect(head).toBe(first);
      expect(await savedPage()).toEqual(oldPage);
      expect(runPrCommand).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['pipeline', 'goal PR'], ['pipeline', 'same number in another repository'], ['pipeline', 'no goal'],
    ['PR review task', 'goal PR'], ['PR review task', 'another PR in the same repository'],
  ] as const)(
    'publishes the selected evidence after the %s push (%s)', async (entry, association) => {
      const remote = join(cwd, '.takt', 'publication-origin.git');
      git(['init', '--bare', remote]);
      git(['remote', 'set-url', 'origin', remote]);
      git(['update-ref', 'refs/heads/feature', first]);
      git(['push', 'origin', 'main', 'feature']);
      git(['config', 'user.name', 'Fixture']);
      git(['config', 'user.email', 'fixture@example.test']);
      vi.stubEnv('GH_REPO', 'github.com/example/summary-fixture');
      await writeFile(join(cwd, '.takt', '.gitignore'), '*\n');
      await writeFile(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nvcs_provider: github\n');
      const goalCriterion = 'The goal result is visible';
      const integratedEvidence = 'Observed the integrated goal result';
      if (association !== 'no goal') {
        const goalPrUrl = association === 'same number in another repository' ? url.replace('/summary-fixture/', '/other/')
          : association === 'another PR in the same repository' ? url.replace('/pull/3', '/pull/4') : url;
        const goal = await new GoalStore(cwd).create({
          id: 'a47dbc7d-2e9d-47c8-b825-725ffca8811d', objective: 'Review the goal agreement',
          acceptanceCriteria: [goalCriterion], outOfScope: [], constraints: [], workLog: [],
          creationOrigin: 'manager', questionRoute: 'human', mode: 'local', status: 'created', executionStatus: 'active',
          acceptanceCriteriaVersion: 1, branch: 'feature', startBranch: 'main', integrationBranch: 'main',
          pullRequest: { number: association === 'another PR in the same repository' ? 4 : 3, url: goalPrUrl },
        });
        const runner = new TaskRunner(cwd);
        const queued = runner.addTask('Record goal result', { workflow: 'default', worktree: false,
          goal_id: goal.id, goal_purpose: 'Verify the goal result' });
        const claim = runner.claimTask(queued.name, 'builtin');
        if (claim.kind !== 'claimed') throw new Error('Expected a claimed goal task');
        const runSlug = 'integrated-result';
        const branch = 'goal-result';
        const task = runner.updateRunningTaskExecution(queued.name, { runSlug, branch });
        const time = new Date().toISOString();
        runner.completeTask({ task, success: true, branch, completion: { success: true, interrupted: false, branch, sha: first },
          response: '', executionLog: [], startedAt: time, completedAt: time });
        const reports = join(cwd, '.takt', 'runs', runSlug, 'reports');
        await mkdir(reports, { recursive: true });
        await writeFile(join(reports, 'summary.md'), `## 要件充足\n- ${goalCriterion}：充足。${integratedEvidence}`);
      }
      initGitProvider(cwd);
      const change = 'Checked in the current run';
      const runEvidence = 'Observed the current run evidence';
      const runReport = `## 要件充足\n- Record the current change：充足。${runEvidence}`;
      let delayed = false;
      vi.mocked(runPrCommand).mockImplementation(async (args) => {
        if (args[1] === 'edit') { body = args[4]!; return ''; }
        if (args[4] === 'body') return JSON.stringify({ body });
        const pushed = git(['--git-dir', remote, 'rev-parse', 'feature']);
        const headRefOid = pushed === first || !delayed ? first : pushed;
        delayed ||= pushed !== first;
        return JSON.stringify({ url, headRefOid, headRefName: 'feature', baseRefOid: base, baseRefName: 'main' });
      });
      if (entry === 'pipeline') {
        const workflow = join(cwd, '.takt', 'verify-pipeline.yaml');
        await writeFile(workflow, [
          'name: verify-pipeline', 'initial_step: verify', 'steps:', '  - name: verify', '    persona: coder',
          '    instruction: Apply the fixture change', '    output_contracts:', '      report:',
          '        - name: summary.md', '          format: "# Result"', '    rules:', '      - condition: when(true)', '        next: COMPLETE',
        ].join('\n'));
        const cli = vi.spyOn(GitHubProvider.prototype, 'checkCliStatus').mockReturnValue({ available: true });
        const review = vi.spyOn(GitHubProvider.prototype, 'fetchPrReviewComments').mockReturnValue({
          number: 3, title: 'Verify the existing PR', body: original, url, headRefName: 'feature', baseRefName: 'main',
          comments: [], reviews: [], files: [],
        });
        setMockScenario([
          { persona: 'coder', status: 'done', content: 'Applied.', fileWrites: [{ path: 'proof.txt', content: `${change}\n` }] },
          { status: 'done', content: runReport },
        ]);
        try {
          expect(await executePipeline({ cwd, workflow, prNumber: 3, autoPr: false, provider: 'mock' })).toBe(0);
        } finally {
          cli.mockRestore();
          review.mockRestore();
          resetScenario();
        }
      } else {
        const checkout = join(cwd, '.takt', 'review-checkout');
        git(['clone', '--branch', 'feature', cwd, checkout]);
        git(['-C', checkout, 'config', 'user.name', 'Fixture']);
        git(['-C', checkout, 'config', 'user.email', 'fixture@example.test']);
        await writeFile(join(checkout, 'proof.txt'), `${change}\n`);
        const runDirectory = join(cwd, '.takt', 'runs', 'review-result');
        const reportDirectory = join(runDirectory, 'reports');
        await mkdir(reportDirectory, { recursive: true });
        await writeFile(join(reportDirectory, 'summary.md'), runReport);
        const gitProvider = new GitHubProvider();
        vi.spyOn(gitProvider, 'fetchPrDetails').mockResolvedValue({
          number: 3, prUrl: url, headBranch: 'feature', headSha: first, baseBranch: 'main', sameRepository: true,
          headRepositoryUrl: remote, headRepositoryPushUrls: [remote],
        });
        const task = 'Apply the pull request review';
        expect(await postExecutionFlow({
          execCwd: checkout, projectCwd: cwd, task, branch: 'feature', baseBranch: 'main', gitProvider,
          shouldCreatePr: false, shouldPublishBranchToOrigin: true, draftPr: false, outputMode: 'silent',
          prContext: { source: 'pr_review', prNumber: 3, headBranch: 'feature', baseBranch: 'main', baseBranchSource: 'pull_request' },
          summaryRun: { task, runDirectory, reportDirectory },
        })).toEqual({});
      }
      const pushed = git(['--git-dir', remote, 'rev-parse', 'feature']);
      expect(pushed).not.toBe(first);
      expect(delayed).toBe(true);
      const { key, html } = await savedPage();
      expect(html).toContain(pushed);
      expect(html).toContain(`+${change}`);
      expect(body).toContain(start);
      for (const output of [html, body]) {
        if (association === 'goal PR') {
          expect(output).toContain(goalCriterion);
          expect(output).toContain(integratedEvidence);
          expect(output).not.toContain(runEvidence);
        } else {
          expect(output).toContain(runEvidence);
          expect(output).not.toContain(integratedEvidence);
        }
      }
      if (association === 'goal PR') expect(await readSummaryMetadata(cwd, key)).not.toHaveProperty('runDirectory');
    },
  );

  it('rejects a generated result for an older head when two publications overlap', async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    vi.mocked(executeIsolatedStructuredInternalAgent).mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return { ...modelResult, structuredOutput: { review: 'Older review' } };
    });
    const pending = publish(first);
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error('The first summary never reached the provider'); })]);
      remoteHead = second;
      await publish(second, first);
    } finally {
      release.resolve();
      await pending;
    }
    const page = await savedPage();
    expect(page.html).toContain(second);
    expect(page.html).not.toContain('Older review');
    expect(vi.mocked(runPrCommand).mock.calls.filter(([args]) => args[1] === 'edit')).toHaveLength(1);
  });

  it('keeps local HTML and logs a PR edit failure without the submitted body', async () => {
    const bodyMarker = 'FixturePrivateDescriptionOsprey';
    const previousBody = `${original}\n\n${bodyMarker}`;
    body = previousBody;
    const logFile = join(cwd, '.takt', 'summary-publication.log');
    vi.mocked(executeIsolatedStructuredInternalAgent).mockRejectedValueOnce(new Error('Provider unavailable'));
    rejectEdit = true;

    resetDebugLogger();
    try {
      initDebugLogger({ enabled: true, logFile });
      await expect(publish(first)).resolves.toBeUndefined();
    } finally {
      resetDebugLogger();
    }

    const { html } = await savedPage();
    expect(html).toContain(first);
    expect(html).toContain('earlier.txt');
    expect(html).toContain('AI review unavailable');
    const edits = vi.mocked(runPrCommand).mock.calls.map(([args]) => args).filter((args) => args[1] === 'edit');
    expect(edits).toEqual([['pr', 'edit', url, '--body', expect.stringContaining(bodyMarker)]]);
    expect(body).toBe(previousBody);

    const persisted = await readFile(logFile, 'utf8');
    const warning = persisted.match(/\[WARN\] \[pr-summary\][^\n]*\n(\{[\s\S]*?\n\})/u);
    expect(warning).not.toBeNull();
    expect(JSON.parse(warning![1]!)).toEqual({ operation: 'save-pr', kind: 'Error' });
    expect(persisted).not.toContain(bodyMarker);
  });
});

it('refuses new evidence collection after shutdown begins', async () => {
  const { captureSummaryMedia, stopSummaryCaptures } = await import('../infra/pr-summary/capture.js');
  const stopping = stopSummaryCaptures();
  await expect(captureSummaryMedia({
    project: join(tmpdir(), 'unused-summary-project'),
    directory: join(tmpdir(), 'unused-summary-checkout'),
    commit: 'invalid-fixture-commit',
    settings: { custom_scripts: true, recording: { cli: { executable: 'unused-summary-command' } } },
  })).resolves.toBeUndefined();
  await stopping;
});
