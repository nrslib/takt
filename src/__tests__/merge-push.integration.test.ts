import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { commitAndPushEffect } from '../infra/workflow/system/system-pr-code-effects.js';
import { WorkflowEngine } from '../index.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createPrCloneGitOperations } from '../infra/workflow/system/pr-clone-git.js';
import { createCacciaCloneGitOperations } from '../infra/workflow/system/caccia-clone-git.js';
import { observeRemoteHeadBeforePush } from '../infra/goals/git-command.js';
import { resolveMergeSettings, runMerge } from '../features/merge/index.js';
import { initGitProvider } from '../infra/git/index.js';
import { invalidateAllResolvedConfigCache } from '../infra/config/index.js';
import { resolveManagerConfig } from '../infra/config/managerConfig.js';
import { readSummaryPage, summaryKey } from '../infra/pr-summary/store.js';
import { saveIntegratedGoalSummary, savePublishedPrSummary } from '../infra/pr-summary/service.js';
import { collectSummaryContent } from '../infra/pr-summary/evidence.js';
import { renderPublicSummary, renderSummaryHtml } from '../infra/pr-summary/content.js';
import { GoalStore } from '../infra/goals/store.js';
import { checkGoalCompletion, reopenGoal } from '../infra/goals/integration.js';
import { readGoalPullRequestStatus } from '../infra/goals/pull-request-status.js';
import { setGoalExecutionStatus } from '../infra/goals/execution.js';
import { postExecutionFlow } from '../features/tasks/execute/postExecution.js';
import { createPullRequestForTask } from '../features/tasks/list/taskPullRequestActions.js';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';
import { parseGitHubPullRequestTarget } from '../infra/github/pull-request-target.js';
import { GitLabProvider } from '../infra/gitlab/GitLabProvider.js';
import * as prCommand from '../infra/github/pr-command.js';
import * as prompts from '../shared/prompt/index.js';
import { TaskStore } from '../infra/task/store.js';
import { TaskRunner } from '../infra/task/runner.js';
import { observeSummaryGitTrace } from './helpers/summary-git-trace.js';
import { startDaemon } from '../features/daemon/runDaemon.js';
import { createWebUiServer, listenWebUiServer } from '../features/web-ui/server.js';
import { daemonEntryPath } from '../features/daemon/lifecycle.js';
import * as watchDirectories from '../features/daemon/watchers/directories.js';
import { withManagerGithubAccount } from '../features/manager/githubAccount.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { conversationId } from '../infra/conversations/identity.js';
import { writeDaemonOwner } from '../infra/daemon/owner.js';
import { getSelfProcessIdentity, isProcessAlive } from '../infra/task/process.js';
import { packageVersion } from '../shared/package-info.js';
import { ControlledTurnRunner } from './helpers/controlledDaemon.js';
import { goalRecord } from './helpers/goal-fixtures.js';

describe('PR correction commit and push', () => {
  const htmlGeneration = crypto.randomUUID();
  let root: string;
  let project: string;
  let fork: string;
  let clone: string;
  let originalHead: string;
  let server: ChildProcess | undefined;
  let stopProxy: (() => Promise<void>) | undefined;
  function git(cwd: string, ...args: string[]) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }
  async function readPrHtml(cwd: string, url: string) {
    return (await readSummaryPage(cwd, summaryKey('pr', url)))?.toString('utf8');
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-merge-push-'));
    project = join(root, 'project');
    fork = join(root, 'fork.git');
    clone = join(root, 'clone');
    git(root, 'init', '--initial-branch=main', project);
    git(project, 'config', 'user.name', 'Merge Test');
    git(project, 'config', 'user.email', 'merge@example.com');
    writeFileSync(join(project, 'code.txt'), 'base\n');
    git(project, 'add', 'code.txt');
    git(project, 'commit', '-m', 'base');
    git(root, 'clone', '--bare', project, fork);
    git(root, 'clone', fork, clone);
    git(clone, 'config', 'user.name', 'Merge Test');
    git(clone, 'config', 'user.email', 'merge@example.com');
    git(clone, 'checkout', '-b', 'feature/pr');
    git(clone, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
    originalHead = git(clone, 'rev-parse', 'HEAD');
  });
  afterEach(async () => {
    await stopProxy?.();
    stopProxy = undefined;
    if (server && server.exitCode === null) {
      const stopped = once(server, 'exit'); server.kill(); await stopped;
    }
    server = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function startGitServer(path: string, repository: string, credential = 'fixture:credential',
    additionalRoutes: { path: string; credential: string }[] = []): Promise<number> {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(root, 'key.pem'), '-out', join(root, 'cert.pem'), '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'pipe' });
    git(repository, 'config', 'http.receivepack', 'true');
    for (const route of additionalRoutes) git(join(root, route.path), 'config', 'http.receivepack', 'true');
    vi.stubEnv('GIT_SSL_CAINFO', join(root, 'cert.pem'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    writeFileSync(join(root, 'global.gitconfig'), '');
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'global.gitconfig'));
    for (const key of ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) vi.stubEnv(key, undefined);
    server = spawn(process.execPath, [join(process.cwd(), 'src/__tests__/helpers/merge-git-server.mjs')], {
      env: { ...process.env, MERGE_TEST_ROOT: root, MERGE_TEST_ROUTES: JSON.stringify([{ path, credential }, ...additionalRoutes]),
        MERGE_TEST_REQUEST_LOG: join(root, 'request-log') }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const [chunk] = await once(server.stdout!, 'data');
    return Number(chunk.toString().trim());
  }

  async function startAuthenticatedProxy(targetPort: number, username: string, password: string) {
    const proxy = createHttpServer();
    const sockets = new Set<Socket>();
    const authentications: boolean[] = [];
    proxy.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    proxy.on('connect', (request, socket, head) => {
      const authorized = request.headers['proxy-authorization'] === `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
      authentications.push(authorized);
      if (!authorized || request.url !== `localhost:${targetPort}`) {
        socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      const upstream = connect({ host: '127.0.0.1', port: targetPort }, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length !== 0) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      socket.on('close', () => upstream.destroy());
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
      upstream.on('close', () => socket.destroy());
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    stopProxy = async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    };
    return { url: `http://${username}:${password}@127.0.0.1:${(proxy.address() as AddressInfo).port}`, authentications };
  }

  function observeHttpsArguments(credentials: readonly string[], reads?: {
    project: string; tracePaths: string[]; forceOriginFallback: boolean;
    retry?: { worktree: string; marker: string; ref: string };
    transfer?: true;
  }) {
    const bin = join(root, 'observe-git');
    mkdirSync(bin);
    const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const httpsPath = join(git(root, '--exec-path'), 'git-remote-https');
    const log = join(root, 'observations');
    vi.stubEnv('TAKT_TEST_REF_VALUES', JSON.stringify(credentials));
    const common = `
const { spawnSync } = require('node:child_process');
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const values = JSON.parse(process.env.TAKT_TEST_REF_VALUES);
const safe = (value) => values.every((secret) => !value.includes(secret));
const args = process.argv.slice(2);
const log = (record) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(record) + '\\n');
`;
    writeFileSync(join(bin, 'git'), `#!${process.execPath}
${common}
const git = ${JSON.stringify(gitPath)};
const reads = ${JSON.stringify(reads)};
const urlLookup = reads && process.cwd() === reads.project &&
  (args[0] === 'remote' && args[1] === 'get-url' || args.join(' ') === 'config --get remote.origin.url');
const retryRead = reads?.retry && process.cwd() === reads.retry.worktree && existsSync(reads.retry.marker) &&
  (args[0] === 'config' && args[1] === '--name-only' || args.join(' ') === 'rev-parse --verify ' + reads.retry.ref);
if (urlLookup || retryRead) {
  const before = reads.tracePaths.map(path => existsSync(path) ? readFileSync(path).length : 0);
  const result = spawnSync(git, args, { encoding: 'utf8' });
  const traceSuppressed = reads.tracePaths.every((path, index) =>
    (existsSync(path) ? readFileSync(path).length : 0) === before[index]);
  const safety = { argsSafe: args.every(safe), diagnosticsSafe: safe(result.stderr || ''), traceSuppressed };
  if (retryRead) {
    log({ process: 'retry observation', command: args[0], succeeded: result.status === 0, ...safety });
    if (args[0] === 'rev-parse') require('node:fs').unlinkSync(reads.retry.marker);
  } else {
    log({ process: 'url lookup', args, ...safety });
    if (reads.forceOriginFallback && args[0] === 'config') process.exit(1);
  }
  process.stdout.write(result.stdout || '');
  if (safe(result.stderr || '')) process.stderr.write(result.stderr || '');
  process.exit(result.status ?? 1);
}
const refLookup = args.includes('ls-remote') && args.includes('--heads');
if (reads?.transfer && process.cwd() === reads.project && args.includes('config') &&
  (args.includes('^http[.]') || args.includes('--get-urlmatch'))) {
  const argsSafe = args.every(safe);
  log({ process: 'HTTP config', argsSafe });
  if (!argsSafe) process.exit(1);
}
const transfer = reads?.transfer && process.cwd() === reads.project && (args.includes('fetch') || refLookup);
if (refLookup || transfer) {
  const argsSafe = args.every(safe);
  if (transfer && !argsSafe) {
    log({ process: 'base Git', argsSafe });
    process.exit(1);
  }
  const result = spawnSync(git, args, { encoding: 'utf8', env: {
    ...process.env, TAKT_TEST_IN_REF: '1', TAKT_TEST_IN_BASE_FETCH: transfer ? '1' : '0',
  } });
  const diagnosticsSafe = safe(result.stderr || '') && safe(result.stdout || '');
  log({ process: transfer ? 'base Git' : 'git', argsSafe, diagnosticsSafe, ref: args.at(-1) });
  if (safe(result.stdout || '')) process.stdout.write(result.stdout || '');
  if (diagnosticsSafe) process.stderr.write(result.stderr || '');
  process.exit(result.status ?? 1);
}
process.exit(spawnSync(git, args, { stdio: 'inherit' }).status ?? 1);
`, { mode: 0o755 });
    writeFileSync(join(bin, 'git-remote-https'), `#!${process.execPath}
${common}
if (process.env.TAKT_TEST_IN_REF === '1') {
  const destination = new URL(args.at(-1));
  const argsSafe = args.every(safe) && !destination.username && !destination.password;
  log({ process: 'https', argsSafe, path: destination.pathname });
  if (process.env.TAKT_TEST_IN_BASE_FETCH === '1' && !argsSafe) process.exit(1);
}
process.exit(spawnSync(${JSON.stringify(httpsPath)}, args, { stdio: 'inherit' }).status ?? 1);
`, { mode: 0o755 });
    vi.stubEnv('GIT_EXEC_PATH', bin);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    return () => readFileSync(log, 'utf8').trim().split('\n').map((line: string) => JSON.parse(line) as unknown);
  }

  it.runIf(process.platform !== 'win32').each(['SYSTEM', 'GLOBAL'] as const)(
    'disables Git and HTTPS Trace2 targets configured at %s scope', async (scope) => {
      const username = crypto.randomUUID();
      const password = crypto.randomUUID();
      const port = await startGitServer('fork.git', fork, `${username}:${password}`);
      const settings = join(root, 'trace2.gitconfig');
      const targets = ['normal', 'perf', 'event'].map((name) => ({ name, path: join(root, `trace2-${name}`) }));
      writeFileSync(settings, ['[trace2]', ...targets.map(({ name, path }) => `${name}Target = "${path}"`),
        'configParams = core.repositoryFormatVersion', 'envVars = TAKT_TEST_TRACE2_MARKER', ''].join('\n'));
      const env = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '0',
        GIT_CONFIG_SYSTEM: join(root, 'global.gitconfig'),
        GIT_CONFIG_GLOBAL: join(root, 'global.gitconfig'),
        [`GIT_CONFIG_${scope}`]: settings,
        GIT_TRACE2: undefined,
        GIT_TRACE2_PERF: undefined,
        GIT_TRACE2_EVENT: undefined,
        TAKT_TEST_TRACE2_MARKER: 'control',
      };
      execFileSync('git', ['--version'], { cwd: clone, env, stdio: 'pipe' });
      for (const { path } of targets) {
        expect(readFileSync(path, 'utf8').length).toBeGreaterThan(0);
        rmSync(path);
      }

      const observe = observeHttpsArguments([username, password]);
      const url = new URL(`https://localhost:${port}/fork.git`);
      url.username = username;
      url.password = password;
      const ref = 'refs/heads/feature/pr';
      const { PATH, GIT_EXEC_PATH, TAKT_TEST_REF_VALUES } = process.env;
      const head = await observeRemoteHeadBeforePush(clone, [url.href], ref, {
        env: { ...env, PATH, GIT_EXEC_PATH, TAKT_TEST_REF_VALUES },
      });
      expect(head).toBe(originalHead);
      expect(observe()).toEqual([
        { process: 'https', argsSafe: true, path: '/fork.git' },
        { process: 'git', argsSafe: true, diagnosticsSafe: true, ref },
      ]);
      expect(targets.map(({ path }) => existsSync(path))).toEqual([false, false, false]);
    },
  );

  it.runIf(process.platform !== 'win32').each([
    ['github', 'SYSTEM', 'review'], ['gitlab', 'GLOBAL', 'review'],
    ['github', 'SYSTEM', 'existing'], ['github', 'GLOBAL', 'existing'],
    ['gitlab', 'SYSTEM', 'existing'], ['gitlab', 'GLOBAL', 'existing'],
    ['gitlab', 'GLOBAL', 'closed'],
  ] as const)('protects %s task publication with %s Trace2 settings in %s mode', async (provider, scope, mode) => {
    const findCandidate = mode !== 'review';
    const closed = mode === 'closed';
    const deployment = findCandidate && provider === 'gitlab' ? 'gitlab/' : '';
    const repoPath = `${deployment}example/project.git`;
    const repository = join(root, repoPath);
    mkdirSync(join(root, deployment, 'example'), { recursive: true });
    git(root, 'clone', '--bare', fork, repository);
    const username = crypto.randomUUID();
    const password = crypto.randomUUID();
    const port = await startGitServer(repoPath, repository, `${username}:${password}`);
    const url = new URL(`https://localhost:${port}/${repoPath}`);
    const prUrl = `${url.origin}/${deployment}example/project/${provider === 'github' ? 'pull' : '-/merge_requests'}/123`;
    git(project, 'remote', 'add', 'origin', url.href);
    url.username = username;
    url.password = password;
    git(project, 'config', `url.${url.href}.insteadOf`, 'fixture:push');
    git(project, 'config', 'remote.origin.pushurl', 'fixture:push');
    mkdirSync(join(project, '.takt'));
    writeFileSync(join(project, '.takt', 'config.yaml'), `vcs_provider: ${provider}\n`);
    const bodyFile = join(root, 'body');
    writeFileSync(bodyFile, 'Keep the review note');
    const page = join(project, '.takt', 'summaries', `${summaryKey('pr', prUrl)}.${htmlGeneration}.html`);
    if (closed) {
      mkdirSync(join(project, '.takt', 'summaries'));
      writeFileSync(page, 'Previous closed MR summary');
    }
    const ref = 'refs/heads/feature/pr';
    const bin = join(root, 'vcs-bin');
    mkdirSync(bin);
    const head = () => git(repository, 'rev-parse', ref);
    const observations = join(root, 'cli-observations.jsonl');
    const targets = ['normal', 'perf', 'event'].map((name) => ({ name, path: join(root, `trace2-${name}`) }));
    const cli = provider === 'github' ? 'gh' : 'glab';
    writeFileSync(join(bin, cli), `#!${process.execPath}
const args = process.argv.slice(2);
const { appendFileSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { execFileSync, spawnSync } = require('node:child_process');
const bodyPath = ${JSON.stringify(bodyFile)};
const prUrl = ${JSON.stringify(prUrl)};
const originalHead = ${JSON.stringify(originalHead)};
const readHead = () => execFileSync('git', ['--git-dir', ${JSON.stringify(repository)}, 'rev-parse', ${JSON.stringify(ref)}], { encoding: 'utf8' }).trim();
function observe(operation) {
  if (!${findCandidate}) return;
  const paths = ${JSON.stringify(targets.map(({ path }) => path))};
  const sizes = () => paths.map(path => statSync(path, { throwIfNoEntry: false })?.size ?? 0);
  const before = sizes();
  const result = spawnSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' });
  const traceSuppressed = sizes().every((size, index) => size === before[index]);
  const fixtureValues = JSON.parse(process.env.TAKT_TEST_REF_VALUES);
  const argsSafe = fixtureValues.every(value => !args.some(arg => arg.includes(value)));
  const diagnosticsSafe = fixtureValues.every(value => !(result.stderr ?? '').includes(value));
  appendFileSync(${JSON.stringify(observations)}, JSON.stringify({ operation, traceSuppressed, argsSafe, diagnosticsSafe,
    originResolved: result.status === 0 && result.stdout.trim() === ${JSON.stringify(`${url.origin}/${repoPath}`)},
    head: readHead(),
  }) + '\\n');
}
if (args[0] === 'auth') {
  if (${provider === 'gitlab'}) observe('auth');
  process.exit(0);
}
if (args[1] === 'list') {
  if (${provider === 'gitlab'} && JSON.stringify(args) !== JSON.stringify(['mr', 'list', '--source-branch', 'feature/pr', '--output', 'json'])) process.exit(1);
  observe('list');
  console.log(JSON.stringify(${closed ? '[]' : provider === 'github' ? '[{ number: 123, url: prUrl }]' : '[{ iid: 123, web_url: prUrl }]'}));
  process.exit(0);
}
if (args[0] === 'config') {
  observe('config');
  console.log(${JSON.stringify(deployment)});
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'view') {
  console.log(JSON.stringify({ url: prUrl, headRefOid: originalHead, baseRefName: 'main', isCrossRepository: false }));
} else if (args[1] === 'graphql') {
  console.log(JSON.stringify({ data: { repository: { pullRequest: {
    number: 123, title: 'Review', body: readFileSync(bodyPath, 'utf8'), headRefName: 'feature/pr',
    baseRefName: 'main', headRefOid: originalHead, headRepository: { sshUrl: 'git@localhost:example/project.git' },
  } } } }));
} else if (args[3] === 'projects/42') {
  console.log(JSON.stringify({ id: 42, path_with_namespace: 'example/project' }));
} else if (args[3] === 'projects/example%2Fproject/merge_requests/123') {
  const put = args.includes('PUT');
  observe(put ? 'PUT' : 'GET');
  const sha = readHead();
  if (put) writeFileSync(bodyPath, args.at(-1).slice('description='.length));
  console.log(JSON.stringify({ iid: 123, web_url: prUrl, project_id: 42, target_project_id: 42, source_project_id: 42,
    source_branch: 'feature/pr', target_branch: 'main', sha,
    diff_refs: { head_sha: sha, start_sha: originalHead }, description: readFileSync(bodyPath, 'utf8'),
  }));
} else process.exit(1);
`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    for (const key of ['GH_REPO', 'GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
      'GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'JOB_TOKEN',
      'GIT_TRACE2', 'GIT_TRACE2_PERF', 'GIT_TRACE2_EVENT']) vi.stubEnv(key, undefined);
    vi.stubEnv('TAKT_PROVIDER', 'mock');
    invalidateAllResolvedConfigCache();
    vi.spyOn(prCommand, 'runPrCommand').mockImplementation(async (args) => {
      expect(args[2]).toBe(prUrl);
      if (args[1] === 'edit') { writeFileSync(bodyFile, args[4]!); return ''; }
      if (args[4] === 'body') return JSON.stringify({ body: readFileSync(bodyFile, 'utf8') });
      return JSON.stringify({ url: prUrl, headRefOid: head(), baseRefOid: originalHead,
        headRefName: 'feature/pr', baseRefName: 'main' });
    });

    const settings = join(root, 'trace2.gitconfig');
    writeFileSync(settings, ['[trace2]', ...targets.map(({ name, path }) => `${name}Target = "${path}"`),
      findCandidate ? 'configParams = core.repositoryFormatVersion' : 'configParams = url.*.insteadof', ''].join('\n'));
    vi.stubEnv('GIT_CONFIG_SYSTEM', join(root, 'global.gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
    vi.stubEnv(`GIT_CONFIG_${scope}`, settings);
    expect(execFileSync('git', ['remote', 'get-url', '--push', '--all', 'origin'], { cwd: project, stdio: 'pipe' })
      .toString().trim() === url.href).toBe(true);
    for (const { path } of targets) {
      const trace = readFileSync(path, 'utf8');
      if (findCandidate) expect(trace.length).toBeGreaterThan(0);
      else expect(trace.includes(password)).toBe(true);
      rmSync(path);
    }
    const forceOriginFallback = mode === 'review' && provider === 'gitlab';
    const observe = observeHttpsArguments([username, password], {
      project: realpathSync(project), tracePaths: targets.map(({ path }) => path), forceOriginFallback,
    });
    writeFileSync(join(clone, 'code.txt'), 'review result with protected origin reads\n');
    const gitProvider = provider === 'github' ? new GitHubProvider(parseGitHubPullRequestTarget(prUrl)) : new GitLabProvider();
    const comment = vi.spyOn(gitProvider, 'commentOnPr').mockReturnValue({ success: true });
    const replacementUrl = prUrl.replace(/\/123$/u, '/124');
    const create = vi.spyOn(gitProvider, 'createPullRequest').mockReturnValue({ success: true, url: replacementUrl });
    expect(await postExecutionFlow({
      execCwd: clone, projectCwd: project, task: 'Authenticated review', branch: 'feature/pr',
      shouldCreatePr: findCandidate, shouldPublishBranchToOrigin: true, draftPr: false, outputMode: 'silent',
      baseBranch: 'main',
      gitProvider,
      ...(findCandidate ? {} : { prContext: {
        source: 'pr_review', prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', baseBranchSource: 'pull_request',
      } }),
      summaryRun: { task: 'Authenticated review' },
    })).toEqual(findCandidate ? { prUrl: closed ? replacementUrl : prUrl } : {});
    if (findCandidate) {
      type CliObservation = { operation: string; head: string; traceSuppressed: boolean };
      const calls = readFileSync(observations, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as CliObservation);
      const lists = calls.filter(({ operation }) => operation === 'list');
      expect(lists.map((call) => call.head)).toEqual([originalHead, head()]);
      if (closed) {
        expect(create).toHaveBeenCalledOnce();
        expect(comment).not.toHaveBeenCalled();
        expect(calls.some(({ operation }) => operation === 'PUT')).toBe(false);
        expect(readFileSync(page, 'utf8')).toBe('Previous closed MR summary');
        expect(readFileSync(bodyFile, 'utf8')).toBe('Keep the review note');
        return;
      }
      expect(create).not.toHaveBeenCalled();
      if (provider === 'gitlab') {
        const operations = calls.map(({ operation }) => operation);
        expect(operations).toEqual(expect.arrayContaining(['auth', 'config', 'GET', 'PUT']));
        expect(calls.filter(({ operation }) => operation === 'auth').map(({ head }) => head)).toEqual([originalHead, head()]);
        expect(calls.filter(({ operation }) => operation === 'PUT').map(({ head }) => head)).toEqual([head()]);
      }
      expect(calls.filter(({ traceSuppressed }) => !traceSuppressed).map(({ operation }) => operation)).toEqual([]);
      for (const call of calls) expect(call).toMatchObject({ argsSafe: true, diagnosticsSafe: true, originResolved: true });
      expect(head()).not.toBe(originalHead);
      expect(await readPrHtml(project, prUrl)).toContain(head());
      expect(readFileSync(bodyFile, 'utf8')).toContain('<!-- takt:pr-summary:start -->');
      return;
    }
    const operations = observe();
    const lookup = (args: string[]) => ({ process: 'url lookup', args, argsSafe: true, diagnosticsSafe: true, traceSuppressed: true });
    expect(operations).toEqual(expect.arrayContaining([
      lookup(['remote', 'get-url', 'origin']),
      lookup(['remote', 'get-url', '--push', '--all', 'origin']),
      lookup(['config', '--get', 'remote.origin.url']),
      { process: 'https', argsSafe: true, path: `/${repoPath}` },
      { process: 'git', argsSafe: true, diagnosticsSafe: true, ref },
    ]));
    expect(operations).not.toContainEqual(expect.objectContaining({ traceSuppressed: false }));
    expect(operations.filter((operation) => (operation as { args?: string[] }).args?.join(' ') === 'remote get-url origin'))
      .toHaveLength(forceOriginFallback ? 3 : 1);
    expect(head()).not.toBe(originalHead);
    expect(await readPrHtml(project, prUrl)).toContain(head());
    expect(readFileSync(bodyFile, 'utf8')).toContain('<!-- takt:pr-summary:start -->');
  });

  it.runIf(process.platform !== 'win32').each([
    ['SYSTEM', 'converges'], ['GLOBAL', 'converges'], ['GLOBAL', 'deadline'],
  ] as const)('protects manual MR retry reads under %s Trace2 settings when the MR %s', async (scope, outcome) => {
    const branch = 'feature/pr';
    const ref = `refs/heads/${branch}`;
    const credential = { username: crypto.randomUUID(), password: crypto.randomUUID() };
    const repositoryPath = 'example/project.git';
    const repository = join(root, repositoryPath);
    mkdirSync(join(root, 'example'));
    git(root, 'clone', '--bare', fork, repository);
    const port = await startGitServer(repositoryPath, repository, `${credential.username}:${credential.password}`);
    const origin = `https://localhost:${port}`;
    const mrUrl = `${origin}/example/project/-/merge_requests/42`;
    git(project, 'remote', 'add', 'origin', `${origin}/${repositoryPath}`);
    git(clone, 'remote', 'set-url', 'origin', `${origin}/${repositoryPath}`);
    const basic = Buffer.from(`${credential.username}:${credential.password}`).toString('base64');
    git(clone, 'config', `http.${origin}/.extraHeader`, `Authorization: Basic ${basic}`);
    git(clone, 'config', 'filter.fixture.clean', 'cat');
    mkdirSync(join(project, '.takt', 'summaries'), { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'), 'vcs_provider: gitlab\nallow_git_filters: false\npr_summary:\n  enabled: true\n');
    const body = join(root, 'mr-body');
    const previousBody = 'Original MR description';
    const previousHtml = 'Original MR summary';
    const storage = join(project, '.takt', 'summaries');
    const key = summaryKey('pr', mrUrl);
    const page = join(storage, `${key}.${htmlGeneration}.html`);
    const metadata = join(storage, `${key}.json`);
    writeFileSync(body, previousBody);
    writeFileSync(page, previousHtml, { mode: 0o600 });
    writeFileSync(join(storage, '.gitignore'), '*\n');
    writeFileSync(metadata, JSON.stringify({ title: 'Existing MR', head: originalHead, published: true, htmlGeneration }), { mode: 0o600 });
    const taskStore = new TaskStore(project);
    taskStore.update(() => ({ tasks: [{
      name: 'retry-mr', status: 'pr_failed', content: 'Publish the verified result', branch, base_branch: 'main',
      worktree_path: clone, created_at: '2026-01-01T00:00:00Z',
      started_at: '2026-01-01T00:00:01Z', completed_at: '2026-01-01T00:00:02Z',
    }] }));
    const task = new TaskRunner(project).listAllTaskItems().find(({ name }) => name === 'retry-mr')!;
    writeFileSync(join(clone, 'code.txt'), 'manual MR retry result\n');

    const marker = join(root, 'observing-local-head');
    const responses = join(root, 'mr-observations');
    writeFileSync(responses, '');
    const bin = join(root, 'vcs-bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'glab'), `#!${process.execPath}
const args = process.argv.slice(2);
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const body = ${JSON.stringify(body)};
const marker = ${JSON.stringify(marker)};
const responses = ${JSON.stringify(responses)};
const url = ${JSON.stringify(mrUrl)};
const old = ${JSON.stringify(originalHead)};
if (args[0] === 'auth' || args[0] === 'config') process.exit(0);
if (args[0] === 'mr' && args[1] === 'list') {
  if (JSON.stringify(args) !== JSON.stringify(['mr', 'list', '--source-branch', ${JSON.stringify(branch)}, '--output', 'json'])) process.exit(1);
  console.log(JSON.stringify([{ iid: 42, web_url: url }]));
  process.exit(0);
}
if (args[0] !== 'api' || args[2] !== ${JSON.stringify(`localhost:${port}`)} || args[3] !== 'projects/example%2Fproject/merge_requests/42') process.exit(1);
const pushed = execFileSync('git', ['--git-dir', ${JSON.stringify(repository)}, 'rev-parse', ${JSON.stringify(ref)}], { encoding: 'utf8' }).trim();
const put = args.includes('PUT');
let sha = pushed;
if (put) writeFileSync(body, args.at(-1).slice('description='.length));
else if (pushed === old) writeFileSync(marker, '');
else if (${outcome === 'deadline'} || !readFileSync(responses, 'utf8').includes('stale')) sha = old;
const observation = put ? 'put' : pushed === old ? 'before-push' : sha === old ? 'stale' : 'current';
appendFileSync(responses, observation + '\\n');
console.log(JSON.stringify({ iid: 42, web_url: url, source_branch: ${JSON.stringify(branch)}, target_branch: 'main',
  sha, diff_refs: { head_sha: sha, start_sha: old }, description: readFileSync(body, 'utf8') }));
`, { mode: 0o700 });
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    for (const key of ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'JOB_TOKEN',
      'GIT_TRACE2', 'GIT_TRACE2_PERF', 'GIT_TRACE2_EVENT']) vi.stubEnv(key, undefined);
    vi.stubEnv('TAKT_PROVIDER', 'mock');
    invalidateAllResolvedConfigCache();
    initGitProvider(project);
    vi.spyOn(prompts, 'confirmWithCancel').mockResolvedValue({ kind: 'value', value: true });

    const tracePaths = ['normal', 'perf', 'event'].map((name) => join(root, `retry-trace2-${name}`));
    const config = join(root, 'retry-trace2.gitconfig');
    writeFileSync(config, '[trace2]\n' + ['normal', 'perf', 'event']
      .map((name, i) => `${name}Target = "${tracePaths[i]}"\n`).join(''));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
    vi.stubEnv('GIT_CONFIG_SYSTEM', join(root, 'global.gitconfig'));
    vi.stubEnv(`GIT_CONFIG_${scope}`, config);
    git(clone, '--version');
    expect(tracePaths.every(existsSync)).toBe(true);
    const observe = observeHttpsArguments(Object.values(credential), {
      project: realpathSync(project), tracePaths, forceOriginFallback: false,
      retry: { worktree: realpathSync(clone), marker, ref },
    });

    const deadline = new AbortController();
    if (outcome === 'deadline') {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      let summaryTimeouts = 0;
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
        ms === 90_000 && ++summaryTimeouts === 2 ? deadline.signal : timeout(ms));
    }
    const observedResponses = () => readFileSync(responses, 'utf8').trim().split('\n');
    const publishing = createPullRequestForTask(project, task);
    if (outcome === 'deadline') {
      try {
        await vi.waitFor(() => expect(observedResponses().filter((value) => value === 'stale').length).toBeGreaterThanOrEqual(2),
          { timeout: 15_000 });
      } finally {
        deadline.abort(new DOMException('Test summary deadline', 'TimeoutError'));
        await publishing;
      }
    }
    expect(await publishing).toBe(true);
    const expected = git(clone, 'rev-parse', ref);
    expect(expected).not.toBe(originalHead);
    expect(git(repository, 'rev-parse', ref)).toBe(expected);
    expect(taskStore.read().tasks).toMatchObject([{ name: task.name, status: 'completed', pr_url: mrUrl }]);
    expect(observe().filter((operation) => (operation as { process: string }).process === 'retry observation')).toEqual(
      ['config', 'rev-parse'].map((command) => ({ process: 'retry observation', command, succeeded: true,
        argsSafe: true, diagnosticsSafe: true, traceSuppressed: true })),
    );
    if (outcome === 'deadline') {
      expect(observedResponses()).not.toContain('put');
      expect(readFileSync(body, 'utf8')).toBe(previousBody);
      expect(readFileSync(page, 'utf8')).toBe(previousHtml);
    } else {
      expect(observedResponses().slice(0, 3)).toEqual(['before-push', 'stale', 'current']);
      expect(observedResponses().at(-1)).toBe('put');
      expect(observedResponses().filter((value) => value === 'put')).toHaveLength(1);
      expect(readFileSync(body, 'utf8')).toContain('<!-- takt:pr-summary:start -->');
      const html = await readPrHtml(project, mrUrl);
      expect(html).toContain(expected);
      expect(html).toContain('manual MR retry result');
    }
  });

  it.runIf(process.platform !== 'win32').each(['PR', 'effect', 'task', 'effect with denied ref', 'task with another destination'] as const)(
    'authenticates the %s summary ref without exposing URL credentials', async (entry) => {
      const repoPath = 'example/project.git';
      const repository = join(root, repoPath);
      mkdirSync(join(root, 'example'));
      git(root, 'clone', '--bare', fork, repository);
      const username = crypto.randomUUID();
      const password = crypto.randomUUID();
      const port = await startGitServer(repoPath, repository, `${username}:${password}`);
      const url = new URL(`https://localhost:${port}/${repoPath}`);
      const prUrl = `https://localhost:${port}/example/project/pull/123`;
      git(project, 'remote', 'add', 'origin', url.href);
      url.username = username;
      url.password = password;
      const observe = observeHttpsArguments([username, password]);
      const ref = 'refs/heads/feature/pr';
      let body = 'Keep the review note';
      let staleReads = 0;
      const denied = entry === 'effect with denied ref';
      const differentDestination = entry === 'task with another destination';
      const page = join(project, '.takt', 'summaries', `${summaryKey('pr', prUrl)}.${htmlGeneration}.html`);
      if (denied) git(repository, 'config', 'http.uploadpack', 'false');
      if (denied || differentDestination) {
        mkdirSync(join(project, '.takt', 'summaries'), { recursive: true });
        writeFileSync(page, 'Previous summary');
      }
      vi.stubEnv('GH_REPO', undefined);
      vi.stubEnv('GH_ENTERPRISE_TOKEN', undefined);
      vi.stubEnv('GITHUB_ENTERPRISE_TOKEN', undefined);
      vi.stubEnv('TAKT_PROVIDER', 'mock');
      invalidateAllResolvedConfigCache();
      vi.spyOn(prCommand, 'runPrCommand').mockImplementation(async (args) => {
        expect(args[2]).toBe(prUrl);
        if (args[1] === 'edit') { body = args[4]!; return ''; }
        if (args[4] === 'body') return JSON.stringify({ body });
        const head = git(repository, 'rev-parse', ref);
        return JSON.stringify({ url: prUrl, headRefOid: staleReads++ === 0 ? originalHead : head,
          baseRefOid: originalHead, headRefName: 'feature/pr', baseRefName: 'main' });
      });
      writeFileSync(join(clone, 'code.txt'), 'authenticated review result\n');
      if (entry === 'PR') {
        git(clone, 'commit', '-am', 'Apply authenticated review change');
        const reviewed = await createPrCloneGitOperations({
          cwd: clone, headRepositoryUrl: url.href, headRepositoryPushUrls: [url.href], baseRepositoryUrl: project,
        });
        const observed = vi.fn();
        await reviewed.operations.push(`HEAD:${ref}`, observed);
        expect(observed).toHaveBeenCalledExactlyOnceWith(originalHead);
        await savePublishedPrSummary({ cwd: project, executionDirectory: clone, url: prUrl,
          head: git(clone, 'rev-parse', 'HEAD'), previousHead: observed.mock.calls[0]![0],
          waitForPreviousHead: true, headBranch: 'feature/pr', baseBranch: 'main',
          run: { task: 'Authenticated review' } });
      } else if (entry === 'effect' || denied) {
        expect(await commitAndPushEffect({ cwd: clone, projectCwd: project, task: 'Authenticated review',
          prExecutionContext: { ...context([url.href]), selectedPrUrl: prUrl, reviewPrUrl: prUrl } }, { pr: 123 }))
          .toMatchObject({ success: true });
      } else {
        vi.stubEnv('GIT_CONFIG_COUNT', '1');
        vi.stubEnv('GIT_CONFIG_KEY_0', 'remote.origin.pushurl');
        vi.stubEnv('GIT_CONFIG_VALUE_0', url.href);
        const provider = new GitHubProvider();
        vi.spyOn(provider, 'fetchPrDetails').mockResolvedValue({ number: 123, prUrl, headBranch: 'feature/pr',
          baseBranch: 'main', headSha: originalHead, headRepositoryUrl: url.href,
          headRepositoryPushUrls: [differentDestination ? new URL('/example/other.git', url).href : url.href],
          sameRepository: true });
        expect(await postExecutionFlow({ execCwd: clone, projectCwd: project, task: 'Authenticated review', branch: 'feature/pr',
          shouldCreatePr: false, shouldPublishBranchToOrigin: true, draftPr: false, gitProvider: provider, outputMode: 'silent',
          prContext: { source: 'pr_review', prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main',
            baseBranchSource: 'pull_request' }, summaryRun: { task: 'Authenticated review' } })).toEqual({});
      }
      const head = git(repository, 'rev-parse', ref);
      expect(head).not.toBe(originalHead);
      if (differentDestination) {
        expect(existsSync(join(root, 'observations'))).toBe(false);
      } else {
        expect(observe()).toEqual([
          { process: 'https', argsSafe: true, path: `/${repoPath}` },
          { process: 'git', argsSafe: true, diagnosticsSafe: true, ref },
        ]);
      }
      if (denied || differentDestination) {
        expect(readFileSync(page, 'utf8')).toBe('Previous summary');
        expect(body).toBe('Keep the review note');
        return;
      }
      expect(await readPrHtml(project, prUrl)).toContain(head);
      expect(body).toContain('<!-- takt:pr-summary:start -->');
      expect(body).toContain('Keep the review note');
    },
  );

  it.runIf(process.platform !== 'win32').each([
    { status: 'created', executionStatus: 'active', reopenTiming: 'after fetch failure', rejectEdit: true, publish: 'text', interruptPublication: false },
    { status: 'created', executionStatus: 'active', reopenTiming: 'before push', rejectEdit: false, publish: 'text', interruptPublication: false },
    { status: 'created', executionStatus: 'paused', reopenTiming: 'before push', rejectEdit: false, publish: 'text', interruptPublication: false },
    { status: 'awaiting_merge', executionStatus: 'active', reopenTiming: 'none', rejectEdit: false, publish: 'text', interruptPublication: false },
    { status: 'awaiting_merge', executionStatus: 'paused', reopenTiming: 'none', rejectEdit: true, publish: 'text', interruptPublication: false },
    { status: 'awaiting_merge', executionStatus: 'paused', reopenTiming: 'none', rejectEdit: true, publish: 'none', interruptPublication: false },
    { status: 'awaiting_merge', executionStatus: 'paused', reopenTiming: 'none', rejectEdit: false, publish: 'text', interruptPublication: true },
    { status: 'completed', executionStatus: 'active', reopenTiming: 'none', rejectEdit: false, publish: 'text', interruptPublication: false },
    { status: 'awaiting_merge', executionStatus: 'aborted', reopenTiming: 'none', rejectEdit: true, publish: 'text', interruptPublication: false },
  ] as const)('refreshes the same managed PR summary after a direct push (final status=$status, $executionStatus, reopen=$reopenTiming, $publish, interrupted=$interruptPublication)', async ({ status, executionStatus, reopenTiming, rejectEdit, publish, interruptPublication }) => {
    const branch = 'feature/pr';
    writeFileSync(join(clone, 'code.txt'), 'Initial goal change.\n');
    git(clone, 'commit', '-am', 'Prepare the initial goal result');
    const initialHead = git(clone, 'rev-parse', 'HEAD');
    git(clone, 'push', 'origin', `HEAD:refs/heads/${branch}`);
    const repoPath = 'example/project.git';
    const repository = join(root, repoPath);
    mkdirSync(join(root, 'example'));
    git(root, 'clone', '--bare', fork, repository);
    const port = await startGitServer(repoPath, repository);
    const repositoryUrl = `https://localhost:${port}/${repoPath}`;
    const credentialUrl = repositoryUrl.replace('https://', 'https://fixture:credential@');
    git(project, 'remote', 'add', 'origin', credentialUrl);
    vi.stubEnv('GH_REPO', undefined);
    vi.stubEnv('GH_TOKEN', undefined);
    vi.stubEnv('GITHUB_TOKEN', undefined);
    vi.stubEnv('GH_ENTERPRISE_TOKEN', undefined);
    vi.stubEnv('GITHUB_ENTERPRISE_TOKEN', undefined);
    vi.stubEnv('TAKT_PROVIDER', 'mock');
    const configDirectory = getGlobalConfigDir();
    const managerId = conversationId({ kind: 'repository', repositoryDirectory: realpathSync(project) });
    const account = 'summary-manager';
    writeFileSync(join(configDirectory, 'config.yaml'), JSON.stringify({ provider: 'mock', daemon: {
      builtin_worker: { concurrency: 0 }, manager_github_accounts: { [managerId]: account },
    } }));
    invalidateAllResolvedConfigCache();
    git(project, 'fetch', fork, `refs/heads/${branch}:refs/heads/${branch}`);
    git(project, 'config', '--add', 'remote.origin.fetch', `+refs/heads/${branch}:refs/heads/${branch}`);
    const pullRequest = { number: 123, url: `https://localhost:${port}/example/project/pull/123` };
    const criterion = 'Check the pushed result';
    const store = new GoalStore(project);
    const goal = await store.create({ ...goalRecord(), branch, acceptanceCriteria: [criterion], pullRequest, status: 'awaiting_merge',
      completion: { goalBranch: branch, goalSha: initialHead, targetBranch: 'main', summary: 'Approved result', instructions: [],
        changeSummary: { filesChanged: 1, additions: 1, deletions: 1, truncated: false, totalsTruncated: false,
          files: [{ path: 'code.txt', additions: 1, deletions: 1 }] } } });
    const originalBody = 'Keep the reviewer notes';
    const bodyFile = join(root, 'pr-body');
    const mergeableFile = join(root, 'pr-mergeable');
    const callsFile = join(root, 'gh-calls');
    const holdFile = join(root, 'hold-child-pr-view');
    const rejectEditFile = join(root, 'reject-pr-edit');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(bodyFile, originalBody);
    writeFileSync(mergeableFile, 'MERGEABLE');
    writeFileSync(callsFile, '');
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const bodyFile = ${JSON.stringify(bodyFile)};
const holdFile = ${JSON.stringify(holdFile)};
const rejectEditFile = ${JSON.stringify(rejectEditFile)};
const token = 'fixture-summary-manager-token';
if (JSON.stringify(args) === JSON.stringify(['auth', 'token', '--hostname', 'github.com', '--user', ${JSON.stringify(account)}])) {
  console.log(token);
  process.exit(0);
}
const [group, action, url, flag, value] = args;
const managerAuthenticated = process.env.GH_TOKEN === token && process.env.GITHUB_TOKEN === token;
if (group !== 'pr' || url !== ${JSON.stringify(pullRequest.url)}) process.exit(1);
const headRefOid = execFileSync('git', ['rev-parse', ${JSON.stringify(`refs/heads/${branch}`)}], {
  cwd: ${JSON.stringify(repository)}, encoding: 'utf8',
}).trim();
const mergeable = readFileSync(${JSON.stringify(mergeableFile)}, 'utf8');
const blocked = action === 'view' && process.ppid !== ${process.pid} && existsSync(holdFile)
  && readFileSync(holdFile, 'utf8') === headRefOid;
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ action, headRefOid, managerAuthenticated, pid: process.pid, parentPid: process.ppid, blocked, mergeable }) + '\\n');
if (!managerAuthenticated) process.exit(1);
if (blocked) {
  setTimeout(() => process.exit(1), 60_000);
} else if (action === 'edit' && flag === '--body') {
  if (existsSync(rejectEditFile)) process.exit(1);
  writeFileSync(bodyFile, value);
} else if (action === 'view' && flag === '--json') {
  const baseRefOid = execFileSync('git', ['rev-parse', 'refs/heads/main'], {
    cwd: ${JSON.stringify(repository)}, encoding: 'utf8',
  }).trim();
  const response = { ...${JSON.stringify(pullRequest)}, headRefOid, baseRefOid, mergeCommit: null,
    headRefName: ${JSON.stringify(branch)}, baseRefName: 'main', state: 'OPEN',
    mergeable, body: readFileSync(bodyFile, 'utf8') };
  console.log(JSON.stringify(Object.fromEntries(value.split(',').map(field => [field, response[field]]))));
} else {
  process.exit(1);
}
`, { mode: 0o700 });
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    const readBody = () => readFileSync(bodyFile, 'utf8');
    const readGhCalls = (): { action: string; headRefOid: string; managerAuthenticated: boolean; pid: number; parentPid: number; blocked: boolean; mergeable: string }[] =>
      readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    vi.spyOn(watchDirectories, 'startDirectoryWatcher').mockReturnValue({ wake() {}, async drain() {}, async close() {} });
    await registerProject({ globalConfigDirectory: configDirectory, projectDirectory: project, command: 'manager', managerUsed: true });
    const identity = getSelfProcessIdentity();
    if (identity === undefined) throw new Error('Missing process identity');
    const owner = { pid: process.pid, identity, version: packageVersion, cliPath: daemonEntryPath(), resident: true };
    await writeDaemonOwner(configDirectory, owner);
    await withManagerGithubAccount(configDirectory, managerId,
      () => savePublishedPrSummary({ cwd: project, executionDirectory: project, url: pullRequest.url,
        head: initialHead, headBranch: branch, baseBranch: 'main', goal }));
    const turns = new ControlledTurnRunner();
    const daemon = await startDaemon({ configDirectory, owner, tokens: undefined, signal: new AbortController().signal,
      runnerFactory(bus) { turns.bus = bus; return turns; } });
    let http: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    try {
      await daemon.watchers.drain();
      const key = summaryKey('pr', pullRequest.url);
      const initialHtml = await readPrHtml(project, pullRequest.url);
      const trailingNote = 'Keep the note below the summary';
      if (publish === 'none') {
        writeFileSync(bodyFile, `${readBody()}\n\n${trailingNote}`);
        writeFileSync(join(project, '.takt', 'config.yaml'), 'pr_summary:\n  publish: none\n');
      }
      const initialBody = readBody();
      expect(initialHtml).toContain(`Commit <code>${initialHead}</code>`);
      expect(initialHtml).toContain('code.txt');
      expect(initialBody).toContain(`${criterion} — Not verified by the available reports`);

      http = await createWebUiServer({ globalConfigDirectory: configDirectory,
        launch: async () => { throw new Error('Unexpected workflow launch'); } });
      const web = await listenWebUiServer(http, 0);
      const { token } = await (await fetch(`${web}/api/session`)).json() as { token: string };
      const headers = { 'X-TAKT-Web-Token': token };
      const response = await fetch(`${web}/api/director/state`, { headers });
      expect(response.status).toBe(200);
      const { inventory } = await response.json() as { inventory: { goals: { goalId: string; id: string }[] } };
      const entry = inventory.goals.find(item => item.goalId === goal.id);
      if (entry === undefined) throw new Error('The Director dashboard did not list the goal');
      const query = new URLSearchParams({ goal: entry.id, acceptanceCriteriaVersion: String(goal.acceptanceCriteriaVersion) });
      const readHtml = async () => {
        const page = await fetch(`${web}/api/director/goal-summary?${query}`, { headers });
        expect(page.status).toBe(200);
        return (await page.json() as { html: string }).html;
      };
      expect(await readHtml()).toContain(`Commit <code>${initialHead}</code>`);

      const humanChange = 'human-change.txt';
      writeFileSync(join(clone, humanChange), 'Added by a direct push.\n');
      git(clone, 'add', humanChange);
      git(clone, 'commit', '-m', 'Push a change directly');
      const head = git(clone, 'rev-parse', 'HEAD');
      const tasks = new TaskRunner(project);
      const queued = tasks.addTask('Check the pushed result', { workflow: 'default', worktree: false, goal_id: goal.id,
        goal_purpose: 'Verify the goal result' });
      expect(tasks.claimTask(queued.name, 'builtin').kind).toBe('claimed');
      const task = tasks.updateRunningTaskExecution(queued.name, { runSlug: 'push-verification', branch });
      const time = new Date().toISOString();
      tasks.completeTask({ task, success: true, branch, completion: { success: true, interrupted: false, branch, sha: head },
        response: '', executionLog: [], startedAt: time, completedAt: time });
      const reports = join(project, '.takt', 'runs', 'push-verification', 'reports');
      mkdirSync(reports, { recursive: true });
      const result = 'Direct push verification passed';
      writeFileSync(join(reports, 'summary.md'), `## 要件充足\n- ${criterion}：充足。${result}\n`);

      const reopen = async () => {
        const reopened = await reopenGoal(project, goal.id, 'Continue work in the existing PR', undefined);
        expect(reopened).toMatchObject({ goal: { status: 'created', pullRequest } });
      };
      if (reopenTiming === 'before push') {
        await reopen();
        await withManagerGithubAccount(configDirectory, managerId, async () => {
          expect(await readGoalPullRequestStatus(project, goal, undefined)).toMatchObject({ status: 'available',
            pullRequest: { ...pullRequest, state: 'OPEN', headRefName: branch } });
        });
        expect(await readHtml()).toContain(`Commit <code>${initialHead}</code>`);
        expect(readBody()).toBe(initialBody);
      }
      if (status === 'completed') {
        git(clone, 'push', credentialUrl, `${initialHead}:refs/heads/main`);
        await withManagerGithubAccount(configDirectory, managerId, async () => {
          expect(await readGoalPullRequestStatus(project, goal, undefined)).toMatchObject({ status: 'available',
            pullRequest: { state: 'OPEN', headRefName: branch, baseRefOid: initialHead } });
          expect(await checkGoalCompletion(project, goal.id, undefined, resolveManagerConfig(project).notifications))
            .toMatchObject({ included: true, targetSha: initialHead, goal: { status, executionStatus, pullRequest } });
        });
      } else if (executionStatus !== 'active') {
        await expect(setGoalExecutionStatus(project, goal.id, executionStatus, new AbortController().signal))
          .resolves.toMatchObject({ status, executionStatus, pullRequest });
      }
      const recoversFromFetchFailure = reopenTiming === 'after fetch failure';
      const savedBeforePush = await store.get(goal.id);
      expect(savedBeforePush).toMatchObject({ status: recoversFromFetchFailure ? 'awaiting_merge' : status, executionStatus, pullRequest });
      const watchEventsSince = (start: number) => turns.calls.slice(start).map(call => call.input.event.event)
        .filter(event => event.kind === 'watch_observation');
      const expectedConflict = expect.objectContaining({
        observation: expect.objectContaining({ kind: 'pr_conflicting', goalId: goal.id, url: pullRequest.url }),
      });
      const watchEventsBeforePush = turns.calls.length;
      git(clone, 'push', credentialUrl, `HEAD:refs/heads/${branch}`);
      expect(() => git(project, 'cat-file', '-e', `${head}^{commit}`)).toThrow();
      writeFileSync(mergeableFile, 'CONFLICTING');
      const poll = async () => {
        daemon.watchers.changed();
        await daemon.watchers.drain();
        await daemon.dispatcher.drain();
      };
      if (recoversFromFetchFailure) {
        const requestLog = join(root, 'request-log');
        const beforeFailure = readFileSync(requestLog, 'utf8');
        git(repository, 'config', 'http.uploadpack', 'false');
        await poll();
        expect(watchEventsSince(watchEventsBeforePush).filter(event => event.observation.kind === 'pr_conflicting'))
          .toEqual([expectedConflict]);
        expect(await readPrHtml(project, pullRequest.url)).toBe(initialHtml);
        expect(readBody()).toBe(initialBody);
        const deniedRequests = readFileSync(requestLog, 'utf8').slice(beforeFailure.length);
        expect(deniedRequests.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))).toContainEqual(
          expect.objectContaining({ path: `/${repoPath}/info/refs`, authenticated: true }));
        git(repository, 'config', 'http.uploadpack', 'true');
        await reopen();
      }
      const watchEventsBeforePublication = recoversFromFetchFailure ? turns.calls.length : watchEventsBeforePush;

      const edits = () => readGhCalls().filter(call => call.action === 'edit' && call.headRefOid === head);
      const savedGoal = recoversFromFetchFailure ? await store.get(goal.id) : savedBeforePush;
      const checkSavedResults = async () => {
        expect(await store.get(goal.id)).toEqual(savedGoal);
        expect(savedGoal).toMatchObject({ status, executionStatus, pullRequest, completion: { goalSha: initialHead } });
        expect(tasks.listTaskStateItems().find(item => item.name === queued.name)?.completion)
          .toMatchObject({ success: true, sha: head });
      };
      if (interruptPublication) {
        const hook = join(root, 'pause-summary-publication.mjs');
        const waiting = join(root, 'summary-publication-waiting');
        writeFileSync(hook, `
import { writeFileSync } from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout } from 'node:timers/promises';
const rename = files.rename;
files.rename = async (from, to) => {
  await rename(from, to);
  if (typeof to !== 'string' || !to.startsWith(${JSON.stringify(join(realpathSync(project), '.takt', 'summaries', `${key}.`))})
    || !to.endsWith('.html')) return;
  writeFileSync(${JSON.stringify(waiting)}, String(process.pid));
  await setTimeout(60_000);
};
syncBuiltinESMExports();
`);
        const nodeOptions = process.env.NODE_OPTIONS;
        vi.stubEnv('NODE_OPTIONS', `${nodeOptions ?? ''} --import ${JSON.stringify(pathToFileURL(hook).href)}`);
        daemon.watchers.changed();
        try {
          await vi.waitFor(() => expect(existsSync(waiting)).toBe(true), { timeout: 25_000 });
          const writer = Number(readFileSync(waiting, 'utf8'));
          expect(Number.isSafeInteger(writer) && writer > 1 && writer !== process.pid).toBe(true);
          process.kill(writer, 'SIGKILL');
        } finally {
          vi.stubEnv('NODE_OPTIONS', nodeOptions);
          await daemon.watchers.drain();
        }
        expect(readBody()).toBe(initialBody);
        await checkSavedResults();
        const branchRef = `refs/heads/${branch}`;
        git(clone, 'push', `--force-with-lease=${branchRef}:${head}`, credentialUrl, `${initialHead}:${branchRef}`);
        await poll();

        expect(await readHtml()).toContain(`Commit <code>${initialHead}</code>`);
        expect(readBody()).toBe(initialBody);
        git(clone, 'push', credentialUrl, `HEAD:${branchRef}`);
        await poll();
        expect(await readHtml()).toContain(`Commit <code>${head}</code>`);
        const files = readdirSync(join(project, '.takt', 'summaries'))
          .filter(name => name.startsWith(`${key}.`) && name.endsWith('.html'));
        expect(files).toHaveLength(1);
        expect(readBody()).toContain(result);
        expect(edits()).toHaveLength(1);
        await checkSavedResults();
        return;
      }
      if (rejectEdit) {
        writeFileSync(rejectEditFile, '');
        await poll();
        const htmlDuringEditFailure = await readHtml();
        expect(htmlDuringEditFailure.match(/Commit <code>([a-f0-9]+)<\/code>/u)?.[1]).toBe(head);
        expect(readBody()).toBe(initialBody);
        expect(edits()).toHaveLength(1);
        await checkSavedResults();
        rmSync(rejectEditFile);
      }

      await poll();
      const updatedHtml = await readHtml();
      expect(updatedHtml.match(/Commit <code>([a-f0-9]+)<\/code>/u)?.[1]).toBe(head);
      if (status !== 'completed') expect(updatedHtml).toContain('code.txt');
      expect(updatedHtml).toContain(humanChange);
      const updatedBody = readBody();
      if (publish === 'none') {
        expect(updatedBody).toBe(`${originalBody}\n\n\n\n${trailingNote}`);
      } else {
        expect(updatedBody.split('<!-- takt:pr-summary:start -->')).toEqual([
          `${originalBody}\n\n`, expect.stringContaining(result),
        ]);
      }
      const expectedEdits = rejectEdit ? 2 : 1;
      expect(edits()).toHaveLength(expectedEdits);
      expect(readGhCalls()).toContainEqual(expect.objectContaining({ action: 'view', headRefOid: head,
        parentPid: process.pid, managerAuthenticated: true, mergeable: 'CONFLICTING' }));
      for (const edit of edits()) {
        expect(edit.managerAuthenticated).toBe(true);
        expect(edit.parentPid).not.toBe(process.pid);
      }
      const bodyReads = () => readGhCalls().filter(call => call.action === 'view' && call.headRefOid === head
        && call.parentPid !== process.pid).length;
      const readsAfterPublication = bodyReads();
      await poll();
      expect(edits()).toHaveLength(expectedEdits);
      expect(bodyReads()).toBe(readsAfterPublication);
      expect(readBody()).toBe(updatedBody);
      const watchEvents = watchEventsSince(watchEventsBeforePublication);
      if (status === 'awaiting_merge' && executionStatus === 'active') {
        expect(watchEvents.filter(event => event.observation.kind === 'pr_conflicting')).toEqual([expectedConflict]);
      } else {
        expect(watchEvents.filter(event => ['pr_conflicting', 'pr_changed', 'pr_mismatch', 'watch_failed']
          .includes(event.observation.kind))).toEqual([]);
      }
      const files = readdirSync(join(project, '.takt', 'summaries'))
        .filter(name => name.startsWith(`${key}.`) && name.endsWith('.html'));
      expect(files).toHaveLength(1);
      const path = `.takt/summaries/${files[0]}`;
      expect(git(project, 'check-ignore', '--', path)).toBe(path);
      expect(git(project, 'rev-parse', branch)).toBe(initialHead);
      await checkSavedResults();

      if (!recoversFromFetchFailure) return;

      writeFileSync(join(clone, humanChange), 'Another change before shutdown.\n');
      git(clone, 'commit', '-am', 'Advance the PR again');
      const nextHead = git(clone, 'rev-parse', 'HEAD');
      writeFileSync(holdFile, nextHead);
      git(clone, 'push', credentialUrl, `HEAD:refs/heads/${branch}`);
      daemon.watchers.changed();
      const blockedCall = () => readGhCalls().find(call => call.blocked && call.headRefOid === nextHead);
      await vi.waitFor(() => expect(blockedCall()).toBeDefined(), { timeout: 20_000 });
      const blocked = blockedCall()!;
      expect(blocked.managerAuthenticated).toBe(true);
      expect(isProcessAlive(blocked.pid)).toBe(true);
      await Promise.all([daemon.close(), vi.waitFor(() => {
        expect(isProcessAlive(blocked.parentPid)).toBe(false);
        expect(isProcessAlive(blocked.pid)).toBe(false);
      }, { timeout: 8_000 })]);
      expect(await readPrHtml(project, pullRequest.url)).toBe(updatedHtml);
      expect(readBody()).toBe(updatedBody);
    } finally {
      if (http !== undefined) {
        const server = http;
        await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      }
      await daemon.close();
    }
  });

  it.runIf(process.platform !== 'win32').each([true, false])(
    'uses separate HTTPS credentials and requires agreement across mirrored refs (%s)', async (sameHead) => {
      const mirror = join(root, 'mirror.git');
      git(root, 'clone', '--bare', fork, mirror);
      writeFileSync(join(clone, 'code.txt'), 'mirror first revision\n');
      git(clone, 'commit', '-am', 'Mirror first revision');
      const mirrorHead = git(clone, 'rev-parse', 'HEAD');
      git(clone, 'push', mirror, 'HEAD:refs/heads/feature/pr');
      if (sameHead) git(clone, 'push', fork, 'HEAD:refs/heads/feature/pr');
      writeFileSync(join(clone, 'code.txt'), 'next mirrored revision\n');
      git(clone, 'commit', '-am', 'Next mirrored revision');

      const credentials = ['fork.git', 'mirror.git'].map((path) => ({
        path, username: crypto.randomUUID(), password: crypto.randomUUID(),
      }));
      const [first, second] = credentials.map(({ path, username, password }) => ({ path, credential: `${username}:${password}` }));
      const port = await startGitServer(first!.path, fork, first!.credential, [second!]);
      const urls = credentials.map(({ path, username, password }) => `https://${username}:${password}@localhost:${port}/${path}`);
      const evidence = observeHttpsArguments(credentials.flatMap(({ username, password }) => [username, password]));
      const reviewed = await createPrCloneGitOperations({ cwd: clone, headRepositoryUrl: urls[0]!,
        headRepositoryPushUrls: urls, baseRepositoryUrl: project });
      const observed = vi.fn();
      const ref = 'refs/heads/feature/pr';
      await reviewed.operations.push(`HEAD:${ref}`, observed);
      if (sameHead) expect(observed).toHaveBeenCalledExactlyOnceWith(mirrorHead);
      else expect(observed).not.toHaveBeenCalled();
      expect(evidence()).toEqual(credentials.flatMap(({ path }) => [
        { process: 'https', argsSafe: true, path: `/${path}` },
        { process: 'git', argsSafe: true, diagnosticsSafe: true, ref },
      ]));
      for (const destination of [fork, mirror]) expect(git(destination, 'rev-parse', ref)).toBe(git(clone, 'rev-parse', 'HEAD'));
    },
  );

  it.each(['PR', 'Caccia', 'effect'])('%sの通常HTTPS認証でfetch・pushしremote headを更新する', async (owner) => {
    const port = await startGitServer('fork.git', fork);
    const url = `https://fixture:credential@localhost:${port}/fork.git`;
    git(clone, 'remote', 'set-url', 'origin', url);
    const input = { cwd: clone, headRepositoryUrl: url, headRepositoryPushUrls: [url] };
    if (owner === 'effect') {
      git(clone, 'remote', 'add', 'base', url);
      const services = createDefaultSystemStepServices({ cwd: clone, projectCwd: project, task: 'Sync PR 123',
        prExecutionContext: context([url]),
      });
      const state = { workflowName: 'merge', currentStep: 'sync', iteration: 1,
        systemContexts: new Map(), effectResults: new Map() };
      expect(await Reflect.apply(services.executeEffect, services, [
        { type: 'sync_with_root', pr: 123 }, { pr: 123 }, state,
      ])).toMatchObject({ success: true });
      expect(git(clone, 'rev-parse', 'FETCH_HEAD')).toBe(originalHead);
      writeFileSync(join(clone, 'code.txt'), 'authenticated correction\n');
      expect(await commitAndPush(url)).toMatchObject({ success: true });
    } else {
      const result = owner === 'PR' ? await createPrCloneGitOperations({ ...input, baseRepositoryUrl: project })
        : await createCacciaCloneGitOperations(input);
      if (owner === 'PR') await (result.operations as Awaited<ReturnType<typeof createPrCloneGitOperations>>['operations']).fetch('origin', 'refs/heads/feature/pr');
      else await (result.operations as Awaited<ReturnType<typeof createCacciaCloneGitOperations>>['operations']).fetch('refs/heads/feature/pr');
      expect(git(clone, 'rev-parse', 'FETCH_HEAD')).toBe(originalHead);
      writeFileSync(join(clone, 'code.txt'), 'authenticated correction\n');
      git(clone, 'add', 'code.txt'); git(clone, 'commit', '-m', 'correction');
      await result.operations.push('HEAD:refs/heads/feature/pr');
    }
    expect(git(fork, 'rev-parse', 'feature/pr')).toBe(git(clone, 'rev-parse', 'HEAD'));
    expect(git(fork, 'show', 'feature/pr:code.txt')).toBe('authenticated correction');
    expect(readFileSync(join(root, 'request-log'), 'utf8')).toContain('"authenticated":true');
  });

  it.each([true, false])('publishes after finishing a GitLab MR by number only when the SHA agrees (%s)', async (matchesHead) => {
    const repoPath = 'team/project.git';
    const repo = join(root, repoPath);
    mkdirSync(join(root, 'team'));
    git(root, 'clone', '--bare', fork, repo);
    const port = await startGitServer(repoPath, repo);
    const host = `localhost:${port}`;
    const mrUrl = `https://${host}/team/project/-/merge_requests/123`;
    git(project, 'remote', 'add', 'origin', `https://fixture:credential@${host}/${repoPath}`);
    git(project, 'config', 'user.name', 'Merge Test');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const body = join(root, 'mr-body');
    const delayed = join(root, 'mr-first-post-push-response');
    mkdirSync(join(project, '.takt'));
    const path = join(project, '.takt', 'summaries', `${summaryKey('pr', mrUrl)}.${htmlGeneration}.html`);
    if (!matchesHead) {
      mkdirSync(join(project, '.takt', 'summaries'), { recursive: true });
      writeFileSync(path, 'Previous summary');
    }
    const workflow = join(project, '.takt', 'finish-mr.yaml');
    writeFileSync(join(project, '.takt', 'config.yaml'), [
      'provider: mock', 'vcs_provider: gitlab', 'workflow_system_commands:', '  custom_scripts: true',
    ].join('\n'));
    writeFileSync(workflow, [
      'name: finish-mr', 'initial_step: finish', 'steps:', '  - name: finish', '    mode: system',
      '    system_inputs:', '      - type: command', '        as: result',
      '        command: printf "Finished GitLab MR\\n" > code.txt', '        timeout_ms: 5000',
      '    effects:', '      - type: commit_and_push', '        pr: 123',
      '    rules:', '      - condition: when(effect.finish.commit_and_push.success == true)', '        next: COMPLETE',
      '      - condition: when(true)', '        next: ABORT',
    ].join('\n'));
    writeFileSync(join(bin, 'glab'), [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "const { execFileSync } = require('node:child_process');",
      'const [command, , host, endpoint, , method, , argument] = process.argv.slice(2);',
      "if (command === 'auth' || command === 'config') process.exit(0);",
      `if (command !== 'api' || host !== ${JSON.stringify(host)}) process.exit(1);`,
      "if (endpoint === 'projects/1') { console.log(JSON.stringify({ id: 1, path_with_namespace: 'team/project' })); process.exit(0); }",
      "if (endpoint !== 'projects/team%2Fproject/merge_requests/123') process.exit(1);",
      `let sha = execFileSync('git', ['--git-dir', ${JSON.stringify(repo)}, 'rev-parse', 'refs/heads/feature/pr'], { encoding: 'utf8' }).trim();`,
      `if (sha !== ${JSON.stringify(originalHead)} && !fs.existsSync(${JSON.stringify(delayed)})) {
        fs.writeFileSync(${JSON.stringify(delayed)}, sha);
        sha = ${JSON.stringify(matchesHead ? originalHead : 'c'.repeat(40))};
      }`,
      `if (method === 'PUT') fs.writeFileSync(${JSON.stringify(body)}, argument);`,
      `console.log(JSON.stringify({ iid: 123, project_id: 1, target_project_id: 1, source_project_id: 1,
        source_branch: 'feature/pr', target_branch: 'main', sha, web_url: ${JSON.stringify(mrUrl)}, state: 'merged',
        detailed_merge_status: 'mergeable', head_pipeline: null,
        diff_refs: { start_sha: ${JSON.stringify(originalHead)}, head_sha: sha }, description: 'Keep this MR description' }));`,
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('GITLAB_TOKEN', undefined);
    invalidateAllResolvedConfigCache();
    initGitProvider(project);
    const finish = () => runMerge({ projectCwd: project, prNumber: 123, concurrency: 1,
      settings: resolveMergeSettings({ workflow }), display: { outputMode: 'silent' } });

    await finish();

    const pushed = git(repo, 'rev-parse', 'refs/heads/feature/pr');
    expect(pushed).not.toBe(originalHead);
    expect(readFileSync(delayed, 'utf8')).toBe(pushed);
    if (!matchesHead) {
      expect(readFileSync(path, 'utf8')).toBe('Previous summary');
      expect(await readPrHtml(project, mrUrl)).toBeUndefined();
      expect(existsSync(body)).toBe(false);
      return;
    }
    const html = await readPrHtml(project, mrUrl);
    expect(html).toContain(pushed);
    expect(html).toContain('Finished GitLab MR');
    expect(readFileSync(body, 'utf8')).toContain('description=Keep this MR description');
    expect(readFileSync(body, 'utf8')).toContain('<!-- takt:pr-summary:start -->');
    rmSync(body);
    await finish();
    expect(git(repo, 'rev-parse', 'refs/heads/feature/pr')).toBe(pushed);
    expect(await readPrHtml(project, mrUrl)).toBe(html);
    expect(existsSync(body)).toBe(false);
  });

  it.each([
    ['other repository', true], ['other repository', false], ['clean origin', true], ['password URL', true], ['username URL', true],
    ['rejected password', true], ['authenticated proxy', true], ['goal origin', true], ['goal missing branch', true],
    ['user header', true], ['other user header', true], ['user CA', true], ['other user CA', true],
    ['goal user header', true], ['goal other user header', true], ['goal user CA', true], ['goal other user CA', true],
  ] as const)('fetches the selected summary base with %s and expected SHA match %s', async (scenario, matches) => {
    const repoPath = 'other/target.git';
    const repo = join(root, repoPath);
    mkdirSync(join(root, 'other'));
    git(root, 'clone', '--bare', fork, repo);
    const username = crypto.randomUUID();
    const password = crypto.randomUUID();
    const wrongUser = scenario.includes('other user');
    const userHeader = scenario.endsWith('header');
    const userCA = scenario.endsWith('CA');
    const rejected = scenario === 'rejected password' || wrongUser;
    const another = scenario === 'other repository';
    const clean = scenario === 'clean origin';
    const goalSummary = scenario.startsWith('goal ');
    const port = await startGitServer(repoPath, repo, `${username}:${password}`);
    const proxyUser = crypto.randomUUID();
    const proxyPassword = crypto.randomUUID();
    const proxy = scenario === 'authenticated proxy' ? await startAuthenticatedProxy(port, proxyUser, proxyPassword) : undefined;
    const host = `localhost:${port}`;
    const url = `https://${host}/other/target/pull/3`;
    const origin = new URL(`https://${host}/${another ? 'example/source.git' : repoPath}`);
    const foreignUsername = crypto.randomUUID();
    if (!clean) origin.username = another ? foreignUsername : username;
    const badPassword = crypto.randomUUID();
    if (!clean && !userHeader && scenario !== 'username URL') {
      origin.password = another || scenario === 'rejected password' ? badPassword : password;
    }
    git(project, 'remote', 'add', 'origin', origin.href);
    const userScope = new URL(origin);
    userScope.password = '';
    if (wrongUser) userScope.username = foreignUsername;
    const authorization = Buffer.from(`${username}:${password}`).toString('base64');
    if (userHeader) {
      const scope = `http.${userScope.href}.extraHeader`;
      const lessSpecific = new URL(userScope);
      lessSpecific.pathname = '/';
      git(project, 'config', '--add', `http.${lessSpecific.href}.extraHeader`, 'Authorization: Basic invalid');
      git(project, 'config', '--add', scope, '');
      git(project, 'config', '--add', scope, `Authorization: Basic ${authorization}`);
      git(project, 'config', '--add', scope, 'X-Fixture: retained');
      git(project, 'config', '--add', `http.${lessSpecific.href}.extraHeader`, '');
    }
    if (userCA) {
      vi.stubEnv('GIT_SSL_CAINFO', undefined);
      vi.stubEnv('GIT_SSL_NO_VERIFY', undefined);
      git(project, 'config', 'http.sslVerify', 'true');
      git(project, 'config', `http.${userScope.href}.sslCAInfo`, join(root, 'cert.pem'));
    }
    if (another || clean) {
      git(project, 'config', `http.https://${host}/${repoPath}.extraHeader`,
        `Authorization: Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`);
    }
    if (!another) {
      // The origin-specific settings override a deliberately unavailable general proxy.
      vi.stubEnv('NO_PROXY', undefined);
      vi.stubEnv('no_proxy', undefined);
      git(project, 'config', 'http.proxy', 'http://127.0.0.1:1');
      git(project, 'config', 'remote.origin.proxy', proxy?.url ?? '');
      if (proxy !== undefined) {
        git(project, 'config', 'http.proxyAuthMethod', 'digest');
        git(project, 'config', 'remote.origin.proxyAuthMethod', 'basic');
        git(project, 'config', 'remotexorigin.proxyauthmethod', 'digest');
      }
    }
    if (scenario === 'username URL') {
      const helper = join(root, 'credential-fixture');
      writeFileSync(helper, `#!${process.execPath}
const fields = new Set(require('node:fs').readFileSync(0, 'utf8').split('\\n'));
if (process.argv[2] === 'get' && fields.has('username=' + process.env.MERGE_FIXTURE_USERNAME)) {
  process.stdout.write('password=' + process.env.MERGE_FIXTURE_PASSWORD + '\\n\\n');
}
`, { mode: 0o700 });
      vi.stubEnv('MERGE_FIXTURE_USERNAME', username);
      vi.stubEnv('MERGE_FIXTURE_PASSWORD', password);
      git(project, 'config', 'credential.helper', `!"${helper}"`);
    }
    const tree = git(repo, 'rev-parse', 'main^{tree}');
    const targetBase = git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
      'commit-tree', tree, '-p', 'main', '-m', 'Target base advances');
    git(repo, 'update-ref', 'refs/heads/main', targetBase);
    expect(() => git(project, 'cat-file', '-e', targetBase)).toThrow();
    writeFileSync(join(clone, 'code.txt'), 'PR-side verification\n');
    git(clone, 'commit', '-am', 'PR-side change');
    const head = git(clone, 'rev-parse', 'HEAD');
    const bin = join(root, 'bin');
    const body = join(root, 'pr-body');
    const key = summaryKey('pr', url);
    const storage = join(project, '.takt', 'summaries');
    const page = join(storage, `${key}.${htmlGeneration}.html`);
    if (rejected) {
      mkdirSync(storage, { recursive: true });
      writeFileSync(join(storage, '.gitignore'), '*\n');
      writeFileSync(page, 'Previous PR summary', { mode: 0o600 });
      writeFileSync(join(storage, `${key}.json`), JSON.stringify({ title: 'Previous PR', head: originalHead, published: true, htmlGeneration }), { mode: 0o600 });
    }
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      'const [, action, url, , value] = process.argv.slice(2);',
      `if (url !== ${JSON.stringify(url)}) process.exit(1);`,
      `if (action === 'edit') fs.writeFileSync(${JSON.stringify(body)}, value);`,
      "else if (action === 'view' && value === 'body') console.log(JSON.stringify({body: 'Original'}));",
      `else if (action === 'view') console.log(JSON.stringify(${JSON.stringify({
        url, headRefOid: head, baseRefOid: matches ? targetBase : '0'.repeat(40), headRefName: 'feature/pr', baseRefName: 'main',
      })}));`,
      'else process.exit(1);',
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('TAKT_PROVIDER', 'mock');
    vi.stubEnv('GH_ENTERPRISE_TOKEN', undefined);
    vi.stubEnv('GITHUB_ENTERPRISE_TOKEN', undefined);
    invalidateAllResolvedConfigCache();

    let goal;
    if (goalSummary) {
      git(project, 'fetch', clone, 'refs/heads/feature/pr:refs/heads/feature/pr');
      const integrationBranch = scenario === 'goal missing branch' ? 'local-integration' : 'main';
      if (integrationBranch !== 'main') git(project, 'update-ref', `refs/heads/${integrationBranch}`, originalHead);
      goal = await new GoalStore(project).create({
        id: crypto.randomUUID(), objective: 'Verify the integrated result', acceptanceCriteria: ['Check the goal result'],
        outOfScope: [], constraints: [], workLog: [], creationOrigin: 'manager', questionRoute: 'human', mode: 'local',
        status: 'created', executionStatus: 'active', acceptanceCriteriaVersion: 1, branch: 'feature/pr',
        startBranch: 'main', integrationBranch,
      });
    }
    if (goal !== undefined && rejected) {
      writeFileSync(join(storage, `${summaryKey('goal', goal.id)}.html`), 'Previous goal summary', { mode: 0o600 });
    }
    const observed = observeHttpsArguments([username, password, foreignUsername, badPassword, proxyUser, proxyPassword, authorization], {
      project: realpathSync(project), tracePaths: [], forceOriginFallback: false, transfer: true,
    });
    const observe = observeSummaryGitTrace(root, project, matches ? 'SYSTEM' : 'GLOBAL');
    if (goal !== undefined) await saveIntegratedGoalSummary(project, goal, originalHead, head);
    else await savePublishedPrSummary({ cwd: project, executionDirectory: clone, url, head,
      selection: { repo: `${host}/other/target` }, run: { task: 'Review the selected repository' } });
    const transfers = observed() as { process: string; argsSafe?: boolean; diagnosticsSafe?: boolean; path?: string }[];
    const helpers = transfers.filter(({ process }) => process === 'https');
    const goalFetch = goalSummary && scenario !== 'goal missing branch' && !rejected;
    expect(helpers).toHaveLength(goalFetch ? 2 : 1);
    expect(helpers).toEqual(helpers.map(() => ({ process: 'https', argsSafe: true, path: `/${repoPath}` })));
    const parentGit = transfers.filter(({ process }) => process === 'base Git');
    expect(parentGit).toHaveLength(goalFetch ? 2 : 1);
    for (const entry of parentGit) expect(entry).toMatchObject({ argsSafe: true, diagnosticsSafe: true });
    if (userHeader || userCA) {
      const configReads = transfers.filter(({ process }) => process === 'HTTP config');
      expect(configReads.length).toBeGreaterThan(0);
      expect(configReads.every(({ argsSafe }) => argsSafe)).toBe(true);
    }
    const operations = observe();
    expect(operations.filter((operation) => operation === 'fetch'))
      .toHaveLength(goalSummary ? Number(goalFetch) : !matches || rejected ? 1 : 2);

    const requestLog = join(root, 'request-log');
    if (userCA && wrongUser) expect(existsSync(requestLog)).toBe(false);
    const requests = (existsSync(requestLog) ? readFileSync(requestLog, 'utf8').trim().split('\n') : [])
      .map((line) => JSON.parse(line) as { path: string; authenticated: boolean; hasAuthorization: boolean; hasFixtureHeader: boolean });
    expect(requests.every(({ path }) => path.startsWith(`/${repoPath}/`))).toBe(true);
    expect(requests.some(({ authenticated }) => authenticated)).toBe(!rejected);
    if (another) expect(requests.filter(({ hasAuthorization }) => hasAuthorization).every(({ authenticated }) => authenticated)).toBe(true);
    if (userHeader) expect(requests.some(({ hasFixtureHeader }) => hasFixtureHeader)).toBe(!wrongUser);
    if (proxy !== undefined) expect(proxy.authentications).toContain(true);
    if (goal !== undefined) {
      const page = join(project, '.takt', 'summaries', `${summaryKey('goal', goal.id)}.html`);
      if (rejected) {
        expect(readFileSync(page, 'utf8')).toBe('Previous goal summary');
        return;
      }
      expect(readFileSync(page, 'utf8')).toContain(head);
      expect(readFileSync(page, 'utf8')).toContain('PR-side verification');
      const resolvedBase = scenario === 'goal missing branch' ? 'refs/heads/local-integration' : 'refs/remotes/origin/main';
      expect(git(project, 'rev-parse', resolvedBase)).toBe(scenario === 'goal missing branch' ? originalHead : targetBase);
      return;
    }
    if (matches && !rejected) {
      expect(git(clone, 'cat-file', '-t', targetBase)).toBe('commit');
      expect(await readPrHtml(project, url)).toContain('PR-side verification');
      expect(readFileSync(body, 'utf8')).toContain('<!-- takt:pr-summary:start -->');
    } else {
      expect(await readPrHtml(project, url)).toBe(rejected ? 'Previous PR summary' : undefined);
      expect(existsSync(body)).toBe(false);
    }
  });

  it.each(['goal base', 'PR base', 'integrated run'] as const)(
    'fetches the parent commit without fetching submodules for the %s', async (operation) => {
      const moduleRepo = join(root, 'module');
      git(root, 'init', '-b', 'main', moduleRepo);
      git(moduleRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'Initial module');
      vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
      git(project, 'submodule', 'add', moduleRepo, 'module');
      git(project, 'commit', '-m', 'Add module');
      git(clone, 'fetch', project, 'main');
      git(clone, 'merge', '--ff-only', 'FETCH_HEAD');
      git(clone, 'submodule', 'update', '--init');
      git(clone, 'config', 'fetch.recurseSubmodules', 'true');
      const previous = git(clone, 'rev-parse', 'HEAD');
      git(moduleRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'Next module');
      const child = git(moduleRepo, 'rev-parse', 'HEAD');
      git(project, 'submodule', 'update', '--remote');
      git(project, 'commit', '-am', 'Advance module');
      const parent = git(project, 'rev-parse', 'HEAD');
      expect(() => git(clone, 'cat-file', '-e', parent)).toThrow();
      expect(() => git(join(clone, 'module'), 'cat-file', '-e', child)).toThrow();

      vi.stubEnv('TAKT_PROVIDER', 'mock');
      invalidateAllResolvedConfigCache();
      const owner = operation === 'goal base' ? clone : project;
      const criterion = 'The parent result is visible';
      const settings = {
        id: crypto.randomUUID(), objective: 'Verify the parent result', acceptanceCriteria: [criterion],
        outOfScope: [], constraints: [], workLog: [], creationOrigin: 'manager', questionRoute: 'human', mode: 'local',
        status: 'created', executionStatus: 'active', acceptanceCriteriaVersion: 1, branch: 'feature/pr',
        startBranch: 'main', integrationBranch: 'main',
      } satisfies Parameters<GoalStore['create']>[0];

      if (operation === 'integrated run') {
        const goal = await new GoalStore(owner).create(settings);
        const runner = new TaskRunner(owner);
        const queued = runner.addTask('Verify the parent result', { workflow: 'default', worktree: false,
          goal_id: goal.id, goal_purpose: 'Verify the parent result' });
        const claim = runner.claimTask(queued.name, 'builtin');
        if (claim.kind !== 'claimed') throw new Error('Expected a claimed goal task');
        const runSlug = 'module-parent';
        const task = runner.updateRunningTaskExecution(queued.name, { runSlug, branch: goal.branch });
        const time = new Date().toISOString();
        runner.completeTask({ task, success: true, branch: goal.branch,
          completion: { success: true, interrupted: false, branch: goal.branch, sha: parent },
          response: '', executionLog: [], startedAt: time, completedAt: time });
        const reports = join(owner, '.takt', 'runs', runSlug, 'reports');
        mkdirSync(reports, { recursive: true });
        writeFileSync(join(reports, 'summary.md'), `## 要件充足\n- ${criterion}：充足。Verified the parent result\n`);
        // Model a known head with a missing ancestor without changing the checkout's refs.
        const tree = git(clone, 'rev-parse', 'HEAD^{tree}');
        const timestamp = '1700000000 +0000';
        const identity = `Fixture <fixture@example.test> ${timestamp}`;
        const head = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
          cwd: clone, encoding: 'utf8', input: `tree ${tree}\nparent ${parent}\nauthor ${identity}\ncommitter ${identity}\n\nSummary head\n`,
        }).trim();
        const content = await collectSummaryContent(owner, head, { files: [], untracked: [], excerpt: '', excerptTruncated: false },
          { goal, executionDirectory: clone }, undefined, AbortSignal.timeout(30_000));
        expect(content.criteria).toContainEqual({ criterion, result: expect.stringContaining('充足') });
        expect(renderSummaryHtml(content)).toContain(criterion);
        expect(renderPublicSummary(content, 'text')).toContain(criterion);
      } else {
        if (operation === 'goal base') git(clone, 'remote', 'set-url', 'origin', project);
        writeFileSync(join(clone, 'code.txt'), 'Updated parent proof\n');
        git(clone, 'commit', '-am', 'Update parent proof');
        const head = git(clone, 'rev-parse', 'HEAD');
        const url = 'https://github.com/example/summary-fixture/pull/3';
        let published = '';
        if (operation === 'goal base') {
          const goal = await new GoalStore(owner).create(settings);
          await saveIntegratedGoalSummary(owner, goal, previous, head);
          expect(git(clone, 'rev-parse', 'refs/remotes/origin/main')).toBe(parent);
          expect(readFileSync(join(owner, '.takt', 'summaries', `${summaryKey('goal', goal.id)}.html`), 'utf8')).toContain('Updated parent proof');
        } else {
          vi.spyOn(prCommand, 'runPrCommand').mockImplementation(async (args) => {
            if (args[1] === 'edit') { published = args[4]!; return ''; }
            if (args[4] === 'body') return JSON.stringify({ body: 'Original' });
            return JSON.stringify({ url, headRefOid: head, baseRefOid: parent, headRefName: 'feature/pr', baseRefName: 'main' });
          });
          await savePublishedPrSummary({ cwd: owner, executionDirectory: clone, url, head, selection: { repo: 'github.com/example/summary-fixture' },
            run: { task: 'Verify the parent result' } });
          expect(published).toContain('<!-- takt:pr-summary:start -->');
          expect(await readPrHtml(owner, url)).toContain('Updated parent proof');
        }
      }
      expect(git(clone, 'cat-file', '-t', parent)).toBe('commit');
      expect(() => git(join(clone, 'module'), 'cat-file', '-e', child)).toThrow();
    },
  );

  function context(pushUrls: readonly string[]) {
    return { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main',
      headSha: originalHead, headRepositoryUrl: fork, headRepositoryPushUrls: pushUrls };
  }

  function commitAndPush(pushUrl = fork) {
    const services = createDefaultSystemStepServices({ cwd: clone, projectCwd: project, task: 'Fix PR 123',
      prExecutionContext: context([pushUrl]),
    });
    return Reflect.apply(services.executeEffect, services, [
      { type: 'commit_and_push', pr: 123 }, { pr: 123 },
      { workflowName: 'merge', currentStep: 'push', iteration: 1, systemContexts: new Map(), effectResults: new Map() },
    ]) as Promise<Record<string, unknown>>;
  }

  it('クローンの修正をforkの対象headへcommit/pushしrootとbaseを変更しない', async () => {
    writeFileSync(join(clone, 'code.txt'), 'fixed\n');
    expect(await commitAndPush()).toMatchObject({ success: true, failed: false });
    const pushedHead = git(fork, 'rev-parse', 'refs/heads/feature/pr');
    expect(pushedHead).not.toBe(originalHead);
    expect(pushedHead).toBe(git(clone, 'rev-parse', 'HEAD'));
    expect(git(fork, 'show', 'feature/pr:code.txt')).toBe('fixed');
    expect(git(fork, 'rev-parse', 'refs/heads/main')).toBe(originalHead);
    expect(git(project, 'rev-parse', 'HEAD')).toBe(originalHead);
    expect(readFileSync(join(project, 'code.txt'), 'utf8')).toBe('base\n');
    expect(git(project, 'status', '--porcelain')).toBe('');
  });

  async function enginePush(pushUrls: readonly string[]) {
    const workflow = normalizeWorkflowConfig({ name: 'public-pr-push', initial_step: 'push', steps: [
      { name: 'push', mode: 'system', effects: [{ type: 'commit_and_push', pr: 123 }], rules: [
        { condition: 'when(effect.push.commit_and_push.success == true)', next: 'accepted' },
        { condition: 'when(true)', next: 'ABORT' },
      ] },
      { name: 'accepted', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
    ] }, project);
    const engine = new WorkflowEngine(workflow, clone, 'Fix PR 123', {
      projectCwd: project, provider: 'mock', prExecutionContext: context(pushUrls),
      runPathsDirectory: join(project, '.takt/runs'),
      systemStepServicesFactory: createDefaultSystemStepServices,
    });
    return engine.run();
  }

  it('公開engineはoriginをdecoyへ変更してもcontextのforkだけへ送信する', async () => {
    const decoy = join(root, 'decoy.git');
    git(root, 'clone', '--bare', fork, decoy);
    git(clone, 'remote', 'set-url', 'origin', decoy);
    writeFileSync(join(clone, 'code.txt'), 'public API fix\n');
    const result = await enginePush([fork]);
    expect(result.status).toBe('completed');
    const effect = result.effectResults.get('push')?.commit_and_push as Record<string, unknown>;
    expect(effect).toMatchObject({ success: true, failed: false });
    expect(git(fork, 'rev-parse', 'feature/pr')).toBe(effect.headSha);
    expect(git(fork, 'show', 'feature/pr:code.txt')).toBe('public API fix');
    expect(git(decoy, 'rev-parse', 'feature/pr')).toBe(originalHead);
    expect(git(decoy, 'show', 'feature/pr:code.txt')).toBe('base');
  });

  it.each([{ urls: [] }, { urls: ['origin'] }, { urls: ['./relative.git'] }])('公開engineは送信先$urlsを確定できなければ成功分岐へ進まない', async ({ urls }) => {
    writeFileSync(join(clone, 'code.txt'), 'unsent fix\n');
    const result = await enginePush(urls);
    expect(result.status).toBe('aborted');
    expect(result.effectResults.get('push')?.commit_and_push).toMatchObject({ success: false, failed: true });
    expect(result.stepOutputs.has('accepted')).toBe(false);
    expect(git(fork, 'rev-parse', 'feature/pr')).toBe(originalHead);
    expect(git(fork, 'show', 'feature/pr:code.txt')).toBe('base');
    expect(git(clone, 'rev-parse', 'HEAD')).not.toBe(originalHead);
  });

  it.each([false, true])('公開engineは複数送信先の後続拒否=%sを全体結果へ反映する', async (rejectMirror) => {
    const mirror = join(root, 'mirror.git');
    const last = join(root, 'last.git');
    for (const remote of [mirror, last]) git(root, 'clone', '--bare', fork, remote);
    mkdirSync(join(mirror, 'hooks'), { recursive: true });
    git(mirror, 'config', 'core.hooksPath', join(mirror, 'hooks'));
    writeFileSync(join(mirror, 'hooks/pre-receive'), `#!/bin/sh\nexit ${rejectMirror ? 1 : 0}\n`, { mode: 0o755 });
    writeFileSync(join(clone, 'code.txt'), 'mirrored fix\n');
    const result = await enginePush([fork, mirror, last]);
    expect(result.status).toBe(rejectMirror ? 'aborted' : 'completed');
    expect(result.effectResults.get('push')?.commit_and_push).toMatchObject({ success: !rejectMirror, failed: rejectMirror });
    const head = git(clone, 'rev-parse', 'HEAD');
    expect(git(fork, 'rev-parse', 'feature/pr')).toBe(head);
    expect(git(fork, 'show', 'feature/pr:code.txt')).toBe('mirrored fix');
    for (const remote of [mirror, last]) {
      expect(git(remote, 'rev-parse', 'feature/pr')).toBe(rejectMirror ? originalHead : head);
      expect(git(remote, 'show', 'feature/pr:code.txt')).toBe(rejectMirror ? 'base' : 'mirrored fix');
    }
  });

  it('変更がなければ空commitを作らずPRのheadを保持する', async () => {
    expect(await commitAndPush()).toMatchObject({ success: true, failed: false });
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(originalHead);
    expect(git(fork, 'rev-parse', 'refs/heads/feature/pr')).toBe(originalHead);
  });

  it('Cacciaの通常push拒否でも後続remoteへ送信し最初の失敗を返す', async () => {
    const mirror = join(root, 'mirror.git'); git(root, 'clone', '--bare', fork, mirror);
    mkdirSync(join(fork, 'hooks'), { recursive: true });
    git(fork, 'config', 'core.hooksPath', join(fork, 'hooks'));
    writeFileSync(join(fork, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const result = await createCacciaCloneGitOperations({ cwd: clone, headRepositoryUrl: fork, headRepositoryPushUrls: [fork, mirror] });
    writeFileSync(join(clone, 'code.txt'), 'Caccia correction\n');
    git(clone, 'add', 'code.txt'); git(clone, 'commit', '-m', 'correction');
    await expect(result.operations.push('HEAD:refs/heads/feature/pr')).rejects.toThrow();
    expect(git(fork, 'rev-parse', 'feature/pr')).toBe(originalHead);
    expect(git(mirror, 'rev-parse', 'feature/pr')).toBe(git(clone, 'rev-parse', 'HEAD'));
    expect(git(mirror, 'show', 'feature/pr:code.txt')).toBe('Caccia correction');
  });

  it('push失敗を成功扱いせず外部PRのheadを進めない', async () => {
    const missingRemote = join(root, 'missing.git');
    git(clone, 'remote', 'set-url', '--push', 'origin', missingRemote);
    writeFileSync(join(clone, 'code.txt'), 'fixed\n');
    const result = await commitAndPush(missingRemote);
    expect(result).toMatchObject({ success: false, failed: true });
    expect(git(fork, 'rev-parse', 'refs/heads/feature/pr')).toBe(originalHead);
    expect(git(project, 'rev-parse', 'HEAD')).toBe(originalHead);
  });

  it('同じPR cloneでbaseを同期してからforkへpushしrootとforkのbaseを保持する', async () => {
    writeFileSync(join(clone, 'pr-only.txt'), 'PR change\n');
    git(clone, 'add', 'pr-only.txt');
    git(clone, 'commit', '-m', 'PR change');
    git(clone, 'push', 'origin', 'HEAD:refs/heads/feature/pr');
    writeFileSync(join(project, 'base-only.txt'), 'New base\n');
    git(project, 'add', 'base-only.txt');
    git(project, 'commit', '-m', 'base advance');
    const rootHead = git(project, 'rev-parse', 'HEAD');
    git(clone, 'remote', 'add', 'base', project);
    const services = createDefaultSystemStepServices({
      cwd: clone, projectCwd: project, task: 'Review PR',
      prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main',
        headSha: git(clone, 'rev-parse', 'HEAD'), headRepositoryUrl: fork, headRepositoryPushUrls: [fork] },
    });
    const state = { systemContexts: new Map(), effectResults: new Map() };
    const result = await Reflect.apply(services.executeEffect, services, [
      { type: 'sync_with_root', pr: 123 }, { pr: 123 }, state,
    ]);
    expect(result).toMatchObject({ success: true, conflicted: false });
    expect(readFileSync(join(clone, 'base-only.txt'), 'utf8')).toBe('New base\n');
    expect(readFileSync(join(clone, 'pr-only.txt'), 'utf8')).toBe('PR change\n');
    expect(await commitAndPush()).toMatchObject({ success: true });
    expect(git(fork, 'show', 'feature/pr:base-only.txt')).toBe('New base');
    expect(git(project, 'rev-parse', 'HEAD')).toBe(rootHead);
    expect(git(project, 'status', '--porcelain')).toBe('');
    expect(git(fork, 'rev-parse', 'refs/heads/main')).toBe(originalHead);
  });
});
