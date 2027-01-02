import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync, existsSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { withGithubAccount } from '../infra/github/account.js';
import { buildSafeGitEnvironment } from '../infra/task/git-environment.js';
import { buildChildProcessEnv } from '../shared/utils/child-process-env.js';
import { prepareRuntimeEnvironment } from '../core/runtime/runtime-environment.js';
import { connectTestManagerMcp } from './helpers/manager-mcp.js';
import { registerFixtureGoal } from './helpers/registered-goal.js';
import { GoalStore } from '../infra/goals/store.js';
import * as prCommand from '../infra/github/pr-command.js';
import { readSummaryPage, summaryKey, withSummaryPublication } from '../infra/pr-summary/store.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { conversationId } from '../infra/conversations/identity.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { initGitProvider } from '../infra/git/index.js';
import { withManagerGithubAccount } from '../features/manager/githubAccount.js';
import { runCommandQualityGate } from '../core/workflow/quality-gates/commandGateRunner.js';
import { BuiltinProjectHost } from '../infra/worker-pool/projectHost.js';
import { BuiltinProjectRuntime } from '../features/workerPool/builtinProjectRuntime.js';
import { TaskRunner } from '../infra/task/runner.js';
import { executionIdentity } from '../core/worker-pool/remoteProtocol.js';
import { mergeGoalPr } from '../features/manager/mergeGoalPr.js';
import { executePersistedPrMergeTask } from '../features/merge/index.js';
import { invalidateAllResolvedConfigCache } from '../infra/config/index.js';
import * as workflowExecutionApi from '../features/tasks/execute/workflowExecutionApi.js';

vi.mock(import('node:fs/promises'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, rm: vi.fn(actual.rm) };
});

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-manager-gh-credential-')));
  const bin = join(root, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
const args = process.argv.slice(2);
const repo = args.includes('--repo') ? args[args.indexOf('--repo') + 1] : process.env.TAKT_FIXTURE_GH_DEFAULT_REPO;
const prListUrl = process.env.TAKT_FIXTURE_PR_LIST_URL;
const prDetails = process.env.TAKT_FIXTURE_PR_DETAILS ? JSON.parse(process.env.TAKT_FIXTURE_PR_DETAILS) : undefined;
const prBodyPath = process.env.TAKT_FIXTURE_PR_BODY_PATH;
const finishPr = process.env.TAKT_FIXTURE_FINISH_PR ? JSON.parse(process.env.TAKT_FIXTURE_FINISH_PR) : undefined;
if (process.env.TAKT_FIXTURE_GH_CALLS && args[0] === 'pr') {
  require('node:fs').appendFileSync(process.env.TAKT_FIXTURE_GH_CALLS, JSON.stringify({
    subcommand: args[1], hasAssignedToken: process.env.GH_TOKEN === 'fixture-account-a-value', repo,
    url: ['view', 'edit', 'comment'].includes(args[1]) ? args[2] : undefined,
    fields: args[1] === 'view' ? args[4] : undefined,
    body: ['edit', 'comment'].includes(args[1]) ? args[args.indexOf('--body') + 1] : undefined,
  }) + '\\n');
}
if (args[0] === 'auth' && args[1] === 'token') {
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) process.exit(90);
  if (args.at(-1) === 'missing') { process.stderr.write('untrusted-fixture-diagnostic'); process.exit(1); }
  if (args.at(-1) === 'slow-account') {
    require('node:fs').writeFileSync(${JSON.stringify(join(root, 'slow-lookup'))}, String(process.pid));
    process.on('SIGTERM', () => {});
    setTimeout(() => process.stdout.write('fixture-slow-account-value'), 16_000);
    return;
  }
  process.stdout.write('fixture-' + args.at(-1) + '-value');
} else if (args[0] === 'auth' && args[1] === 'git-credential' && args[2] === 'get') {
  process.stdout.write('username=x-access-token\\npassword=' + process.env.GH_TOKEN + '\\n\\n');
} else if (args[0] === 'auth' && args[1] === 'status') {
  if (process.env.GH_TOKEN !== 'fixture-account-a-value') process.exit(92);
} else if (finishPr && (args[0] === 'pr' && args[1] === 'view' || args[0] === 'api')) {
  if (process.env.GH_TOKEN !== 'fixture-account-a-value') process.exit(96);
  const headRefOid = require('node:child_process').execFileSync('git', ['--git-dir', finishPr.remote, 'rev-parse',
    'refs/heads/' + finishPr.branch], { encoding: 'utf8' }).trim();
  const reply = (value) => process.stdout.write(JSON.stringify(value));
  if (args[0] === 'pr') {
    reply({ number: 9, url: 'https://github.com/example/project/pull/9', headRefOid,
      headRefName: finishPr.branch, baseRefName: 'main', isCrossRepository: false, state: 'OPEN',
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', statusCheckRollup: [],
    });
    return;
  }
  if (args[1].startsWith('repos/')) {
    reply({ statuses: [] });
    return;
  }
  const query = args.find(arg => arg.startsWith('query=')) || '';
  const fs = require('node:fs');
  if (query.includes('resolveReviewThread')) {
    fs.writeFileSync(finishPr.resolved, headRefOid);
    reply({data:{resolveReviewThread:{thread:{id:'fixture-thread',isResolved:true}}}});
    return;
  }
  const page = nodes => ({pageInfo:{hasNextPage:false,endCursor:null},nodes});
  const author = { login: 'coderabbitai' };
  const pullRequest = { number: 9, title: 'Fixture PR', body: '', headRefName: finishPr.branch, headRefOid,
    headRepository: { sshUrl: finishPr.repositorySshUrl },
    reviews: page([{ author, state:'COMMENTED', submittedAt:'2026-01-01T00:00:00Z', commit:{oid:headRefOid} }]),
    reviewThreads: page(!finishPr.resolved || fs.existsSync(finishPr.resolved) ? [] : [{
      id:'fixture-thread', isResolved:false, isOutdated:false, comments:page([{ author, body:'Check the result file',
        path:'result.txt', line:1, url:'https://github.com/example/project/pull/9#discussion_r1',
      }]),
    }]),
    comments: page([]),
  };
  reply({data:{repository:{pullRequest}}});
} else if (finishPr && args[0] === 'pr' && args[1] === 'comment') {
  if (process.env.GH_TOKEN !== 'fixture-account-a-value') process.exit(96);
} else if (args[0] === 'pr' && args[1] === 'list') {
  if (prDetails?.fixtureFailPrePushList) {
    const actualHead = require('node:child_process').execFileSync('git', ['--git-dir', prDetails.fixtureRemote, 'rev-parse',
      'refs/heads/' + prDetails.headRefName], { encoding: 'utf8' }).trim();
    if (actualHead === prDetails.headRefOid) process.exit(1);
  }
  process.stdout.write(JSON.stringify(prListUrl ? [{ number: 9, url: prListUrl }] : []));
} else if (args[0] === 'pr' && args[1] === 'view' && prDetails) {
  if (prBodyPath && require('node:fs').existsSync(prBodyPath)) {
    prDetails.body = require('node:fs').readFileSync(prBodyPath, 'utf8');
  }
  if (prDetails.fixtureRemote && (args[4]?.includes('baseRefOid') || args[4]?.includes('isCrossRepository'))) {
    const actualHead = require('node:child_process').execFileSync('git', ['--git-dir', prDetails.fixtureRemote, 'rev-parse',
      'refs/heads/' + prDetails.headRefName], { encoding: 'utf8' }).trim();
    if (prDetails.fixtureFailPrePushDetails && args[4].includes('baseRefOid') && actualHead === prDetails.headRefOid) {
      process.exit(1);
    }
    if (actualHead !== prDetails.headRefOid) {
      const fs = require('node:fs');
      const marker = prBodyPath + (args[4].includes('baseRefOid') ? '.seen-summary-push' : '.seen-body-push');
      if (prDetails.fixtureResponse === 'current SHA'
        || (fs.existsSync(marker) && prDetails.fixtureResponse !== 'deadline')) prDetails.headRefOid = actualHead;
      else fs.writeFileSync(marker, '');
      if (args[4].includes('isCrossRepository')) {
        if (prDetails.fixtureResponse === 'base') Object.assign(prDetails, { headRefOid: actualHead, baseRefName: 'release' });
        if (prDetails.fixtureResponse === 'stale base') prDetails.baseRefName = 'release';
        if (prDetails.fixtureResponse === 'head') prDetails.headRefName = 'another-branch';
        if (prDetails.fixtureResponse === 'number') prDetails.url = prDetails.url.replace('/pull/9', '/pull/10');
        if (prDetails.fixtureResponse === 'repository') prDetails.url = prDetails.url.replace('/project/', '/other/');
        if (prDetails.fixtureResponse === 'fork') prDetails.isCrossRepository = true;
        if (prDetails.fixtureResponse === 'third SHA') prDetails.headRefOid = 'c'.repeat(40);
      }
    }
  }
  process.stdout.write(JSON.stringify(prDetails));
} else if (args[0] === 'pr' && args[1] === 'edit' && prDetails) {
  if (process.env.GH_TOKEN !== 'fixture-account-a-value') process.exit(95);
  if (prBodyPath) require('node:fs').writeFileSync(prBodyPath, args[args.indexOf('--body') + 1]);
} else if (args[0] === 'pr' && args[1] === 'create') {
  if (process.env.GH_TOKEN !== 'fixture-account-a-value') process.exit(93);
  process.stdout.write(process.env.TAKT_FIXTURE_CREATE_PR_URL || (repo
    ? 'https://' + repo + '/pull/9' : 'https://github.com/owner/repo/pull/9'));
} else if (args[0] === 'pr' && args[1] === 'merge') {
  if (process.env.GH_TOKEN !== 'fixture-account-a-value') process.exit(94);
} else process.exit(91);
`, { mode: 0o700 });
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  vi.stubEnv('GH_CONFIG_DIR', join(root, 'gh'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1'); vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_DIR', undefined); vi.stubEnv('GIT_WORK_TREE', undefined);
  vi.stubEnv('GH_TOKEN', 'ambient-fixture-value'); vi.stubEnv('GITHUB_TOKEN', 'other-ambient-fixture');
  execFileSync('git', ['init', '--quiet', '-b', 'main', root]);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

function assignFixtureAccount(account: string): void {
  const manager = conversationId({ kind: 'repository', repositoryDirectory: root });
  writeFileSync(join(getGlobalConfigDir(), 'config.yaml'),
    JSON.stringify({ provider: 'mock', daemon: { manager_github_accounts: { [manager]: account } } }));
}

function fixtureGit(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
}

async function createFixtureWorkerGoal() {
  fixtureGit('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'fixture');
  const goal = await new GoalStore(root).create(goalRecord());
  fixtureGit('branch', goal.branch);
  mkdirSync(join(root, '.takt', 'workflows'), { recursive: true });
  writeFileSync(join(root, '.takt', 'config.yaml'), 'provider: mock\n');
  writeFileSync(join(root, '.takt', 'workflows', 'held.yaml'),
    'name: held\nsteps:\n  - name: hold\n    persona: coder\n    instruction: "{task}"\n    rules:\n      - condition: when(true)\n        next: COMPLETE\n');
  return goal;
}

it('closes a PR summary worker and its running credential subprocess', async () => {
  const goal = await createFixtureWorkerGoal();
  assignFixtureAccount('slow-account');
  const host = new BuiltinProjectHost(root, getGlobalConfigDir(), vi.fn());
  const refresh = expect(host.refreshPrSummary({ goalId: goal.id, number: 9, url: 'https://github.com/example/project/pull/9',
    managerId: conversationId({ kind: 'repository', repositoryDirectory: root }),
    head: fixtureGit('rev-parse', 'HEAD'), headBranch: goal.branch, baseBranch: 'main',
  })).rejects.toBeInstanceOf(Error);
  try {
    const marker = join(root, 'slow-lookup');
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 15_000 });
    const pid = Number(readFileSync(marker, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).not.toThrow();
    await host.close();
    await refresh;
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  } finally { await host.close(); }
}, 30_000);

it('answers IPC during a stalled account lookup and lets the running sibling complete after preparation fails', async () => {
  const goal = await createFixtureWorkerGoal();
  const hook = join(root, 'hold.mjs');
  writeFileSync(hook, `
import { existsSync, writeFileSync } from 'node:fs';
import { MockProvider } from ${JSON.stringify(new URL('../infra/providers/mock.ts', import.meta.url).href)};
MockProvider.prototype.setup = (config) => ({ call: async () => {
  writeFileSync('sibling-started', '');
  while (!existsSync('release-sibling')) await new Promise(resolve => setTimeout(resolve, 20));
  return { persona: config.name, status: 'done', content: 'completed', timestamp: new Date() };
} });
`);
  vi.stubEnv('NODE_OPTIONS', `--import ${JSON.stringify(createRequire(import.meta.url).resolve('tsx/esm'))} --import ${JSON.stringify(pathToFileURL(hook).href)}`);
  const runner = new TaskRunner(root);
  const sibling = runner.addTask('running sibling', { goal_id: goal.id, workflow: 'held', worktree: false });
  const next = runner.addTask('awaiting authentication', { goal_id: goal.id, workflow: 'held', worktree: false });
  assignFixtureAccount('account-a');
  const finished = vi.fn();
  const host = new BuiltinProjectHost(root, getGlobalConfigDir(), finished);
  try {
    expect(await host.start(sibling.name, 'builtin')).toEqual({ kind: 'started' });
    await vi.waitFor(() => expect(existsSync(join(root, 'sibling-started'))).toBe(true), { timeout: 15_000 });
    assignFixtureAccount('slow-account');
    let settled = false;
    const preparing = host.start(next.name, 'builtin').finally(() => { settled = true; });
    void preparing.catch(() => {});
    await vi.waitFor(() => expect(existsSync(join(root, 'slow-lookup'))).toBe(true), { timeout: 15_000 });
    expect(await host.inspect()).toMatchObject({ available: true });
    expect(settled).toBe(false);
    await expect(preparing).resolves.toMatchObject({ kind: 'preparation_failed', message: expect.stringContaining('slow-account') });
    expect(runner.listTaskStateItems().find((task) => task.name === next.name)?.status).toBe('pending');
    expect(runner.listTaskStateItems().find((task) => task.name === sibling.name)?.status).toBe('running');
    expect(finished).not.toHaveBeenCalled();
    writeFileSync(join(root, 'release-sibling'), '');
    await vi.waitFor(() => expect(runner.listTaskStateItems().find((task) => task.name === sibling.name)?.status).toBe('completed'),
      { timeout: 15_000 });
  } finally {
    writeFileSync(join(root, 'release-sibling'), '');
    await host.close();
  }
}, 70_000);

it.each(['success', 'missing-account', 'push-failure', 'push-timeout', 'expired'] as const)(
  'uses the Manager credential within the initial remote base push deadline (%s)', async (result) => {
  const goal = await createFixtureWorkerGoal();
  const origin = join(root, 'origin.git');
  fixtureGit('init', '--bare', '--quiet', origin);
  fixtureGit('remote', 'add', 'origin', origin);
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(root, 'bin', 'git'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('push')) {
  fs.appendFileSync(${JSON.stringify(join(root, 'pushes'))}, 'push\\n');
  if (process.env.GH_TOKEN !== 'fixture-account-a-value' || process.env.GITHUB_TOKEN !== 'fixture-account-a-value') {
    process.stderr.write('unexpected GitHub account'); process.exit(92);
  }
  if (${result === 'push-failure'}) {
    process.stderr.write('fixture rejected push: ' + process.env.GH_TOKEN); process.exit(93);
  }
  if (${result === 'push-timeout'}) {
    fs.writeFileSync(${JSON.stringify(join(root, 'push-pid'))}, String(process.pid));
    process.on('SIGTERM', () => {});
    setTimeout(() => process.exit(94), 35_000);
    return;
  }
}
const result = require('node:child_process').spawnSync(${JSON.stringify(git)}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o700 });
  const runner = new TaskRunner(root);
  const task = runner.addTask('remote work', { goal_id: goal.id, workflow: 'held', worktree: false });
  assignFixtureAccount(result === 'missing-account' ? 'missing' : 'account-a');
  const claim = { kind: 'claim' as const, taskName: task.name, workerId: 'remote', registrationGeneration: randomUUID(),
    requestId: 'first-claim', leaseExpiresAt: Date.now() + 60_000 };
  if (result === 'expired') {
    const runtime = new BuiltinProjectRuntime(root, vi.fn(), vi.fn(), true);
    try {
      await expect(runtime.remote(claim, Date.now())).rejects.toThrow('Remote claim base push timed out');
      expect(existsSync(join(root, 'pushes'))).toBe(false);
      expect(runner.listTaskStateItems().find((record) => record.name === task.name)?.status).toBe('pending');
    } finally { await runtime.close(); }
    return;
  }
  const host = new BuiltinProjectHost(root, getGlobalConfigDir(), vi.fn(), true);
  try {
    if (result !== 'success') {
      const failure = await host.remote(claim).catch((reason: unknown) => reason);
      expect(failure).toBeInstanceOf(Error);
      if (result === 'missing-account') {
        expect((failure as Error).message).toMatch(/missing.*gh auth login/);
        expect(existsSync(join(root, 'pushes'))).toBe(false);
      } else if (result === 'push-failure') {
        expect((failure as Error).message).toContain('fixture rejected push: [REDACTED]');
        expect((failure as Error).message).not.toContain('fixture-account-a-value');
      } else {
        expect((failure as Error).message).toBe('Remote claim base push timed out');
        const pid = Number(readFileSync(join(root, 'push-pid'), 'utf8'));
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        expect(await host.inspect()).toMatchObject({ available: true, tasks: [{ taskName: task.name }] });
      }
      expect(runner.listTaskStateItems().find((record) => record.name === task.name)?.status).toBe('pending');
      return;
    }
    const reply = await host.remote(claim);
    if (reply.kind !== 'claim' || reply.assignment === null) throw new Error('Expected remote assignment');
    expect(JSON.stringify(reply)).not.toContain('fixture-account-a-value');
    expect(fixtureGit('--git-dir', origin, 'rev-parse', goal.branch)).toBe(reply.assignment.originalSha);

    assignFixtureAccount('missing');
    const assignment = executionIdentity(reply.assignment);
    expect(await host.remote({ kind: 'renew', assignment, now: Date.now(), leaseExpiresAt: Date.now() + 60_000 }))
      .toMatchObject({ kind: 'updated', record: { status: 'running' } });
    await host.remote({ kind: 'fail', assignment, reason: 'fixture interruption' });
    runner.requeueTask(task.name, ['failed']);
    expect(await host.remote({ ...claim, requestId: 'retry-claim' }))
      .toMatchObject({ kind: 'claim', assignment: { taskName: task.name } });
    expect(readFileSync(join(root, 'pushes'), 'utf8')).toBe('push\n');
  } finally { await host.close(); }
}, 45_000);

it('uses the selected token through real Git credential resolution for direct and safe Git environments', async () => {
  for (const account of ['account-a', 'account-b']) await withGithubAccount(account, async () => {
    for (const env of [buildChildProcessEnv(), await buildSafeGitEnvironment(root, { allowGitHooks: false, allowGitFilters: false })]) {
      const credential = execFileSync('git', ['credential', 'fill'], { cwd: root, env, encoding: 'utf8',
        input: 'protocol=https\nhost=github.com\n\n', stdio: ['pipe', 'pipe', 'pipe'] });
      expect(credential).toContain(`password=fixture-${account}-value`);
      const configArgs = Object.entries(env).filter(([key]) => key.startsWith('GIT_CONFIG_VALUE_')).map(([, value]) => value);
      expect(configArgs.join('\n')).not.toContain(`fixture-${account}-value`);
      for (const remote of ['git@github.com:owner/repo.git', 'ssh://git@github.com/owner/repo.git',
        'ssh://git@github.com:22/owner/repo.git', 'ssh://git@github.com:443/owner/repo.git',
        'ssh://git@ssh.github.com:443/owner/repo.git', 'git+ssh://git@github.com/owner/repo.git',
        'ssh+git://git@github.com/owner/repo.git']) {
        let message = '';
        try { execFileSync('git', ['-c', 'protocol.allow=never', 'ls-remote', remote], { cwd: root, env, stdio: 'pipe' }); }
        catch (error) { message = String(error); }
        expect(message).toContain("transport 'https' not allowed");
      }
    }
  });
  expect(process.env.GH_TOKEN).toBe('ambient-fixture-value');
});

it('does not write the assigned token to runtime preparation files or mutate parent authentication', async () => {
  const before = { ...process.env };
  try {
    await withGithubAccount('account-a', async () => {
      const prepared = prepareRuntimeEnvironment(root, { prepare: ['node'] });
      expect(prepared).toBeDefined();
      const source = readFileSync(prepared!.envFile, 'utf8');
      expect(source).not.toContain('fixture-account-a-value');
      expect(source).not.toContain('GH_TOKEN'); expect(prepared!.injectedEnv).not.toHaveProperty('GH_TOKEN');
    });
  } finally {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(before, key)) delete process.env[key];
    Object.assign(process.env, before);
  }
  expect(process.env.GH_TOKEN).toBe('ambient-fixture-value');
});

it('does not invoke Git when the named account is unavailable', async () => {
  const action = vi.fn(async () => execFileSync('git', ['credential', 'fill'], { cwd: root }));
  await expect(withGithubAccount('missing', action)).rejects.toThrow('gh auth login');
  expect(action).not.toHaveBeenCalled();
});

it('rejects preparation output containing an assigned token before creating env.sh', async () => {
  const script = join(root, 'prepare.sh');
  writeFileSync(script, 'printf "RESULT=%s\\n" "$GH_TOKEN"\n');
  await withGithubAccount('account-a', async () => {
    expect(() => prepareRuntimeEnvironment(root, { prepare: [script] })).toThrow('must not persist execution credentials');
    expect(existsSync(join(root, '.takt', '.runtime', 'env.sh'))).toBe(false);
  });
});

it('creates, saves and injects an ordinary runtime path emitted by a prepare script', async () => {
  const before = { ...process.env };
  const script = join(root, 'prepare-path.sh');
  const ordinary = join(root, '.takt', '.runtime', 'ordinary');
  writeFileSync(script, 'printf "RESULT=%s/ordinary\\n" "$TAKT_RUNTIME_ROOT"\n');
  try {
    await withGithubAccount(undefined, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const prepared = prepareRuntimeEnvironment(root, { prepare: [script] });
        expect(existsSync(ordinary)).toBe(true);
        expect(prepared!.injectedEnv.RESULT).toBe(ordinary);
        expect(readFileSync(prepared!.envFile, 'utf8')).toContain(`export RESULT='${ordinary}'`);
        expect(process.env.RESULT).toBe(ordinary);
        expect(process.env.GH_TOKEN).toBe(before.GH_TOKEN);
        expect(process.env.GITHUB_TOKEN).toBe(before.GITHUB_TOKEN);
      }
    });
  } finally {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(before, key)) delete process.env[key];
    Object.assign(process.env, before);
  }
});

it.each((['GH_TOKEN', 'GITHUB_TOKEN'] as const).flatMap((key) => [false, true].map((existing) => ({ key, existing }))))(
  'rejects an inherited $key in a runtime directory name before creation (existing: $existing)', async ({ key, existing }) => {
    const before = { ...process.env };
    const script = join(root, 'prepare-path.sh');
    const runtimeRoot = join(root, '.takt', '.runtime');
    const envFile = join(runtimeRoot, 'env.sh');
    const ordinary = join(runtimeRoot, 'ordinary');
    const secretPath = join(runtimeRoot, process.env[key]!);
    try {
      await withGithubAccount(undefined, async () => {
        if (existing) {
          writeFileSync(script, 'printf "RESULT=%s/ordinary\\n" "$TAKT_RUNTIME_ROOT"\n');
          prepareRuntimeEnvironment(root, { prepare: [script] });
          expect(existsSync(ordinary)).toBe(true);
        } else expect(existsSync(runtimeRoot)).toBe(false);
        const previousFile = existing ? readFileSync(envFile, 'utf8') : undefined;
        const previousEnv = { ...process.env };
        writeFileSync(script, `test "$GH_TOKEN" = 'ambient-fixture-value' && test "$GITHUB_TOKEN" = 'other-ambient-fixture' || exit 9\nprintf 'RESULT=%s/%s\\n' "$TAKT_RUNTIME_ROOT" "$${key}"\n`);
        let failure: unknown;
        try { prepareRuntimeEnvironment(root, { prepare: [script] }); }
        catch (error) { failure = error; }
        expect(existsSync(secretPath)).toBe(false);
        expect(failure).toBeInstanceOf(Error);
        const message = (failure as Error).message;
        expect(message).toBe('Runtime preparation must not persist execution credentials');
        expect(message).not.toContain(previousEnv.GH_TOKEN!);
        expect(message).not.toContain(previousEnv.GITHUB_TOKEN!);
        expect(process.env).toEqual(previousEnv);
        if (existing) {
          expect(existsSync(ordinary)).toBe(true);
          expect(readFileSync(envFile, 'utf8')).toBe(previousFile);
        } else {
          expect(existsSync(runtimeRoot)).toBe(false);
          expect(existsSync(envFile)).toBe(false);
        }
      });
    } finally {
      for (const key of Object.keys(process.env)) if (!Object.hasOwn(before, key)) delete process.env[key];
      Object.assign(process.env, before);
    }
  },
);

it.each(['GH_TOKEN', 'GITHUB_TOKEN'] as const)('rejects inherited %s in preparation output before writing or injecting it', async (key) => {
  const before = { ...process.env };
  const script = join(root, 'prepare.sh');
  const envFile = join(root, '.takt', '.runtime', 'env.sh');
  try {
    await withGithubAccount(undefined, async () => {
      for (const existing of [false, true]) {
        if (existing) {
          writeFileSync(script, 'printf "RESULT=ordinary\\n"\n');
          prepareRuntimeEnvironment(root, { prepare: [script] });
        }
        const previousFile = existing ? readFileSync(envFile, 'utf8') : undefined;
        const previousEnv = { ...process.env };
        for (const outputKey of ['RESULT', key]) {
          writeFileSync(script, `test "$GH_TOKEN" = 'ambient-fixture-value' && test "$GITHUB_TOKEN" = 'other-ambient-fixture' || exit 9\nprintf '${outputKey}=%s\\n' "$${key}"\n`);
          expect(() => prepareRuntimeEnvironment(root, { prepare: [script] })).toThrow('Runtime preparation must not persist execution credentials');
          expect(process.env).toEqual(previousEnv);
          if (existing) expect(readFileSync(envFile, 'utf8')).toBe(previousFile);
          else expect(existsSync(envFile)).toBe(false);
        }
      }
    });
  } finally {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(before, key)) delete process.env[key];
    Object.assign(process.env, before);
  }
});

it.each((['GH_TOKEN', 'GITHUB_TOKEN'] as const).flatMap((key) => ['', 'export '].map((prefix) => ({ key, prefix }))))(
  'redacts inherited $key in invalid stdout keys while retaining diagnostics (prefix: $prefix)', async ({ key, prefix }) => {
    const script = join(root, 'prepare-invalid-key.sh');
    const before = { ...process.env };
    await withGithubAccount(undefined, async () => {
      for (const value of ['ordinary', `$${key}`]) {
        writeFileSync(script, `test "$GH_TOKEN" = 'ambient-fixture-value' && test "$GITHUB_TOKEN" = 'other-ambient-fixture' || exit 9\nprintf '${prefix}BAD KEY %s=value\\n' "${value}"\nexit 0\n`);
        let failure: unknown;
        try { prepareRuntimeEnvironment(root, { prepare: [script] }); }
        catch (error) { failure = error; }
        expect(failure).toBeInstanceOf(Error);
        const message = (failure as Error).message;
        expect(message).toMatch(/invalid environment variable name/i);
        expect(message).toContain(`BAD KEY ${value === 'ordinary' ? 'ordinary' : '[REDACTED]'}`);
        const properties = JSON.stringify(Object.getOwnPropertyDescriptors(failure));
        for (const token of [before.GH_TOKEN!, before.GITHUB_TOKEN!]) {
          expect(message).not.toContain(token);
          expect(properties).not.toContain(token);
        }
        expect((failure as Error).cause).toBeUndefined();
        expect(existsSync(join(root, '.takt', '.runtime', 'env.sh'))).toBe(false);
        expect(process.env).toEqual(before);
      }
    });
  },
);

it.each(['GH_TOKEN', 'GITHUB_TOKEN'] as const)('redacts inherited %s in a failed prepare while retaining safe diagnostics', async (key) => {
  const script = join(root, 'prepare-failure.sh');
  const before = { ...process.env };
  await withGithubAccount(undefined, async () => {
    for (const value of ['ordinary', `$${key}`]) {
      writeFileSync(script, `test "$GH_TOKEN" = 'ambient-fixture-value' && test "$GITHUB_TOKEN" = 'other-ambient-fixture' || exit 9\nprintf 'diagnostic %s\\n' "${value}" >&2\nexit 7\n`);
      let failure: unknown;
      try { prepareRuntimeEnvironment(root, { prepare: [script] }); }
      catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      expect(message).toContain(script);
      expect(message).toContain(value === 'ordinary' ? 'diagnostic ordinary' : 'diagnostic [REDACTED]');
      expect(message).not.toContain('ambient-fixture-value');
      expect(message).not.toContain('other-ambient-fixture');
      expect((failure as Error).cause).toBeUndefined();
      expect(existsSync(join(root, '.takt', '.runtime', 'env.sh'))).toBe(false);
      expect(process.env).toEqual(before);
    }
  });
});

it.each(['inherited', 'missing', 'empty'] as const)('preserves non-secret multi-script preparation with %s authentication', async (authentication) => {
  if (authentication !== 'inherited') {
    vi.stubEnv('GH_TOKEN', authentication === 'empty' ? '' : undefined);
    vi.stubEnv('GITHUB_TOKEN', authentication === 'empty' ? '' : undefined);
  }
  const before = { ...process.env };
  const first = join(root, 'prepare-first.sh');
  const second = join(root, 'prepare-second.sh');
  writeFileSync(first, 'printf "RESULT=ordinary\\n"\n');
  writeFileSync(second, 'printf "COPIED=%s\\n" "$RESULT"\n');
  try {
    const prepared = await withGithubAccount(undefined, async () => prepareRuntimeEnvironment(root, { prepare: [first, second] }));
    expect(prepared!.injectedEnv).toMatchObject({ RESULT: 'ordinary', COPIED: 'ordinary' });
    expect(readFileSync(prepared!.envFile, 'utf8')).toContain("export COPIED='ordinary'");
    expect(process.env.COPIED).toBe('ordinary');
    expect(process.env.GH_TOKEN).toBe(before.GH_TOKEN);
    expect(process.env.GITHUB_TOKEN).toBe(before.GITHUB_TOKEN);
  } finally {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(before, key)) delete process.env[key];
    Object.assign(process.env, before);
  }
});

async function createFixtureGoalPublication(managerSettings = '', summaryEnabled = true) {
  const git = (args: string[], input?: string) => execFileSync('git', args, { cwd: root, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const tree = git(['mktree'], '');
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test'];
  const initial = git([...author, 'commit-tree', tree, '-m', 'Initial']);
  git(['update-ref', 'refs/heads/main', initial]);
  mkdirSync(join(root, '.takt'));
  writeFileSync(join(root, '.takt', 'config.yaml'),
    'provider: mock\nvcs_provider: github\nbranch_name_strategy: romaji\nmanager:\n  main_merge: approve\n  auto_run: false\n'
    + managerSettings + (summaryEnabled ? '' : 'pr_summary:\n  enabled: false\n'));
  const remote = join(root, '.takt', 'origin.git'); git(['init', '--bare', '--quiet', remote]);
  git(['remote', 'add', 'origin', remote]); git(['push', 'origin', 'main']);
  const goal = await registerFixtureGoal(root);
  const blob = git(['hash-object', '-w', '--stdin'], 'Result\n');
  const changedTree = git(['mktree'], `100644 blob ${blob}\tresult.txt\n`);
  const sha = git([...author, 'commit-tree', changedTree, '-p', initial, '-m', 'Result']);
  git(['update-ref', `refs/heads/${goal.branch}`, sha]);
  return { git, remote, goal, sha };
}

it.each([false, true])('uses the assigned account at the HTTP goal publication boundary (unavailable: %s)', async (unavailable) => {
  const { git, remote, goal, sha } = await createFixtureGoalPublication();
  const config = getGlobalConfigDir();
  writeFileSync(join(config, 'config.yaml'), `daemon:\n  manager_github_accounts:\n    ${conversationId({ kind: 'repository', repositoryDirectory: root })}: ${unavailable ? 'missing' : 'account-a'}\n`);
  const connection = await connectTestManagerMcp(root);
  try {
    const response = await connection.client.callTool({ name: 'takt_complete_goal', arguments: {
      cwd: root, goalId, expectedSha: sha, summary: 'Verified result', humanChecks: 'Inspect result.txt',
    } });
    const saved = await new GoalStore(root).get(goalId);
    if (unavailable) {
      expect(response.isError).toBe(true);
      expect(firstTextContent(response.content)).toContain('missing');
      expect(firstTextContent(response.content)).toContain('gh auth login');
      expect(saved.status).toBe('created'); expect(saved.pullRequest).toBeUndefined();
      expect(git(['ls-remote', remote, `refs/heads/${goal.branch}`])).toBe('');
    } else {
      expect(response.isError, firstTextContent(response.content)).not.toBe(true);
      expect(saved).toMatchObject({ status: 'awaiting_merge', pullRequest: { number: 9, url: 'https://github.com/owner/repo/pull/9' } });
      expect(git(['--git-dir', remote, 'rev-parse', goal.branch])).toBe(sha);
    }
    for (const record of [response, saved]) expect(JSON.stringify(record)).not.toContain('fixture-account-a-value');
    expect(process.env.GH_TOKEN).toBe('ambient-fixture-value');
  } finally { await connection.dispose(); }
});

type RepositoryPushScenario = 'matched' | 'mismatched' | 'unknown-login' | 'expired-socket' | 'https' | 'other-repository'
  | 'custom-helper' | 'changed-goal-branch' | 'unassigned' | 'existing-with-alias' | 'gh-repo-mismatch' | 'existing-url-mismatch'
  | 'existing-base-mismatch' | 'created-url-mismatch' | 'cleanup-failed' | 'mismatch-with-cleanup-failed';

interface RepositorySshCall {
  operation: 'config' | 'authenticate' | 'close' | 'observe' | 'push';
  socket?: string;
  args: string[];
  tokenKeys: string[];
  accountGitConfig: string[];
}

function writeRepositorySshFixture(
  remote: string, branch: string, scenario: RepositoryPushScenario, calls: string,
): void {
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(root, 'bin', 'git'), `#!${process.execPath}
const args = process.argv.slice(2);
const cp = require('node:child_process');
const lookup = args.findIndex((arg) => arg === 'ls-remote' || arg === 'fetch');
const origin = lookup < 0 ? -1 : args.indexOf('origin', lookup + 1);
if (origin >= 0) args[origin] = ${JSON.stringify(remote)};
if (process.env.TAKT_FIXTURE_FINISH_PR) {
  const fetch = args.indexOf('fetch');
  if (fetch >= 0) {
    const destination = args.findIndex((arg, index) => index > fetch &&
      ['origin', 'git@github.com:example/project.git', 'https://github.com/example/project.git'].includes(arg));
    if (destination >= 0) args[destination] = ${JSON.stringify(remote)};
  }
  const push = args.indexOf('push');
  if (push >= 0 && !args.includes('--receive-pack=git-receive-pack')) {
    const url = cp.execFileSync(${JSON.stringify(git)}, ['ls-remote', '--get-url', args[push + 1]], { encoding: 'utf8' }).trim();
    require('node:fs').appendFileSync(${JSON.stringify(join(root, 'https-push-calls'))}, url + '\\n');
    process.stderr.write('fixture OAuth credential cannot update a workflow file');
    process.exit(97);
  }
}
if (args.includes('push') && ${scenario === 'unassigned'}) {
  const credentials = cp.spawnSync(${JSON.stringify(git)}, ['credential', 'fill'], {
    input: 'protocol=https\\nhost=github.com\\n\\n', encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const fixtureCredential = credentials.status === 0 && /^password=fixture-account-a-value$/m.test(credentials.stdout);
  require('node:fs').writeFileSync(${JSON.stringify(join(root, 'git-credential-observed'))}, String(fixtureCredential));
}
const result = cp.spawnSync(${JSON.stringify(git)}, args, { stdio: 'inherit' });
process.exit(result.status === null ? 255 : result.status);
`, { mode: 0o700 });
  const socketServer = `
const server = require('node:net').createServer((client) => client.on('end', () => server.close()));
server.listen(process.argv[1]);
setTimeout(() => server.close(), 20_000).unref();
`;
  writeFileSync(join(root, 'bin', 'ssh'), `#!${process.execPath}
const fs = require('node:fs');
const cp = require('node:child_process');
const net = require('node:net');
const args = process.argv.slice(2);
const scenario = ${JSON.stringify(scenario)};
const socket = args.includes('-S') ? args[args.indexOf('-S') + 1] : undefined;
const command = args.at(-1);
const operation = args.includes('-G') ? 'config' : args.includes('-M') ? 'authenticate'
  : args.includes('-O') ? 'close' : command.startsWith('git-upload-pack ') ? 'observe' : 'push';
const config = Array.from({ length: Number(process.env.GIT_CONFIG_COUNT || 0) }, (_, index) => process.env['GIT_CONFIG_KEY_' + index]);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ operation, socket, args,
  tokenKeys: Object.keys(process.env).filter((key) => ['GH_TOKEN', 'GITHUB_TOKEN', 'TAKT_REMOTE_GIT_TOKEN'].includes(key)),
  accountGitConfig: config.filter((key) => /^credential\\.|^url\\./.test(key)),
}) + '\\n');

if (operation === 'config') {
  process.stdout.write('hostname github.com\\nport 22\\nuser git\\n');
} else if (operation === 'authenticate') {
  const master = cp.spawn(process.execPath, ['-e', ${JSON.stringify(socketServer)}, socket], { detached: true, stdio: 'ignore' });
  master.unref();
  const deadline = Date.now() + 4000;
  setInterval(() => {
    if (fs.existsSync(socket)) {
      if (scenario === 'changed-goal-branch') {
        const changed = cp.spawnSync(${JSON.stringify(git)}, ['update-ref', ${JSON.stringify('refs/heads/' + branch)}, 'main']);
        if (changed.status !== 0) process.exit(255);
      }
      if (scenario === 'matched') {
        const changed = cp.spawnSync(${JSON.stringify(git)}, ['remote', 'set-url', '--push', 'origin', 'git@github-fixture:example/other.git']);
        if (changed.status !== 0) process.exit(255);
      }
      if (scenario !== 'unknown-login') {
        const login = scenario === 'mismatched' || scenario === 'mismatch-with-cleanup-failed' ? 'account-b' : 'ACCOUNT-A';
        process.stderr.write("Hi " + login + "! You've successfully authenticated, but GitHub does not provide shell access.\\n");
      }
      process.exit(1);
    }
    if (Date.now() >= deadline) process.exit(255);
  }, 10);
} else if (operation === 'close') {
  if (fs.existsSync(socket)) {
    const client = net.createConnection(socket, () => client.end());
    client.on('error', () => process.exit(255));
  }
} else {
  if (scenario === 'expired-socket') {
    if (args.includes('-oProxyCommand=false')) process.exit(255);
  } else if (!fs.statSync(socket).isSocket() || command !== (operation === 'observe'
    ? "git-upload-pack 'example/project.git'" : "git-receive-pack 'example/project.git'")) {
    process.exit(255);
  }
  if (operation === 'observe' && process.env.TAKT_FIXTURE_FAIL_REF === '1') process.exit(1);
  const received = cp.spawnSync(${JSON.stringify(git)}, [
    operation === 'observe' ? 'upload-pack' : 'receive-pack', ${JSON.stringify(remote)},
  ], { stdio: 'inherit' });
  process.exit(received.status === null ? 255 : received.status);
}
`, { mode: 0o700 });
}

it.runIf(process.platform !== 'win32').each<RepositoryPushScenario>([
  'matched', 'mismatched', 'unknown-login', 'expired-socket', 'https', 'other-repository', 'custom-helper', 'changed-goal-branch', 'unassigned',
  'existing-with-alias', 'gh-repo-mismatch', 'existing-url-mismatch', 'existing-base-mismatch', 'created-url-mismatch',
  'cleanup-failed', 'mismatch-with-cleanup-failed',
])(
  'uses the repository push transport at the goal publication boundary (%s)', async (scenario) => {
    const { git, remote, goal, sha } = await createFixtureGoalPublication('  goal_pr_push_auth: repository\n', scenario === 'existing-with-alias');
    const baseSha = git(['--git-dir', remote, 'rev-parse', 'main']);
    if (scenario === 'existing-with-alias') {
      git(['--git-dir', remote, 'update-ref', `refs/heads/${goal.branch}`, baseSha]);
    }
    if (scenario === 'unassigned') {
      vi.stubEnv('GH_TOKEN', 'fixture-account-a-value');
      git(['config', 'credential.helper', '!gh auth git-credential']);
    } else {
      assignFixtureAccount('account-a');
      git(['remote', 'set-url', 'origin', scenario === 'existing-with-alias'
        ? 'git@github-fixture:Example/Project.git' : 'https://github.com/Example/Project.git']);
      const pushUrl = scenario === 'matched' ? 'git@url-fixture:example/project.git'
        : scenario === 'https' ? 'https://github.com/example/project.git'
        : `git@github-fixture:example/${scenario === 'other-repository' ? 'another-project' : 'project'}.git`;
      git(['remote', 'set-url', '--push', 'origin', pushUrl]);
      if (scenario === 'matched') {
        git(['config', 'url.git@github-fixture:example/project.git.insteadOf', pushUrl]);
        git(['config', 'url.git@github-fixture:example/other.git.insteadOf', 'git@github-fixture:example/project.git']);
        git(['config', 'url.git@github-fixture:example/other-.pushInsteadOf', 'takt-goal-pr-']);
      }
      if (scenario === 'custom-helper') git(['config', 'remote.origin.vcs', 'ssh']);
    }
    const sshCalls = join(root, 'ssh-calls');
    const ghCalls = join(root, 'gh-calls');
    vi.stubEnv('TAKT_FIXTURE_GH_CALLS', ghCalls);
    vi.stubEnv('TAKT_FIXTURE_GH_DEFAULT_REPO', scenario === 'unassigned' ? undefined : 'github.com/example/other');
    vi.stubEnv('GH_REPO', scenario === 'gh-repo-mismatch' ? 'example/other' : undefined);
    const expectedRepo = 'github.com/example/project';
    const expectedPr = `https://${expectedRepo}/pull/9`;
    const releaseNote = '<!-- This is an auto-generated comment: release notes by coderabbit.ai -->\nFixture note\n<!-- end of auto-generated comment: release notes by coderabbit.ai -->';
    if (scenario === 'existing-with-alias' || scenario === 'existing-url-mismatch' || scenario === 'existing-base-mismatch') {
      const listedUrl = scenario === 'existing-url-mismatch' ? 'https://github.com:8443/example/project/pull/9' : expectedPr;
      vi.stubEnv('TAKT_FIXTURE_PR_LIST_URL', listedUrl);
      vi.stubEnv('TAKT_FIXTURE_PR_DETAILS', JSON.stringify({
        url: expectedPr, headRefName: goal.branch,
        headRefOid: scenario === 'existing-with-alias' ? baseSha : sha, baseRefOid: baseSha,
        ...(scenario === 'existing-with-alias' ? { fixtureRemote: remote } : {}),
        baseRefName: scenario === 'existing-base-mismatch' ? 'other-base' : 'main', isCrossRepository: false,
        body: 'Before\n<!-- takt:goal-pr:start -->\nOld evidence\n<!-- takt:goal-pr:end -->\n' + releaseNote + '\nAfter',
      }));
      if (scenario === 'existing-with-alias') vi.stubEnv('TAKT_FIXTURE_PR_BODY_PATH', join(root, 'pr-body'));
    }
    if (scenario === 'created-url-mismatch') vi.stubEnv('TAKT_FIXTURE_CREATE_PR_URL', 'https://github.com/example/other/pull/9');
    vi.stubEnv('TAKT_REMOTE_GIT_TOKEN', 'unrelated-fixture-credential');
    vi.stubEnv('GIT_SSH', undefined);
    vi.stubEnv('GIT_SSH_COMMAND', undefined);
    vi.stubEnv('GIT_SSH_VARIANT', undefined);
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file:ssh');
    writeRepositorySshFixture(remote, goal.branch, scenario, sshCalls);

    const connection = await connectTestManagerMcp(root);
    const cleanupFails = scenario === 'cleanup-failed' || scenario === 'mismatch-with-cleanup-failed';
    const remove = vi.mocked(rm).getMockImplementation()!;
    let failedCleanupDirectory: string | undefined;
    if (cleanupFails) {
      vi.mocked(rm).mockImplementation(async (path, options) => {
        if (typeof path === 'string' && basename(path).startsWith('takt-ssh-')) {
          failedCleanupDirectory = path;
          throw Object.assign(new Error('Fixture SSH cleanup denied'), { code: 'EACCES' });
        }
        await remove(path, options);
      });
    }
    try {
      const response = await connection.client.callTool({ name: 'takt_complete_goal', arguments: {
        cwd: root, goalId, expectedSha: sha, summary: 'Verified result', humanChecks: 'Inspect result.txt',
      } });
      const saved = await new GoalStore(root).get(goalId);
      const ref = git(['ls-remote', remote, `refs/heads/${goal.branch}`]);
      const records = <T>(path: string): T[] => existsSync(path)
        ? readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as T) : [];
      const ssh = records<RepositorySshCall>(sshCalls);
      const gh = records<{ subcommand: string; hasAssignedToken: boolean; repo?: string; url?: string; body?: string; fields?: string }>(ghCalls);
      if (scenario === 'changed-goal-branch') {
        expect(response.isError).toBe(true);
        expect(saved.status).toBe('created');
      } else if (scenario === 'existing-base-mismatch') {
        expect(response.isError).toBe(true);
      } else {
        expect(response.isError, firstTextContent(response.content)).not.toBe(true);
      }
      const published = scenario === 'matched' || scenario === 'unassigned'
        || scenario === 'existing-with-alias' || scenario === 'cleanup-failed';
      const received = published || scenario === 'existing-url-mismatch'
        || scenario === 'existing-base-mismatch' || scenario === 'created-url-mismatch';
      if (published) {
        expect(saved.pullRequest?.number).toBe(9);
      } else {
        expect(saved.pullRequest).toBeUndefined();
      }
      expect(ref).toBe(received ? `${sha}\trefs/heads/${goal.branch}` : '');
      if (scenario === 'existing-with-alias') {
        expect(saved.pullRequest?.url).toBe(expectedPr);
        const firstEdit = gh.findIndex(({ subcommand }) => subcommand === 'edit');
        expect(gh.slice(0, firstEdit).filter(({ fields }) => fields?.includes('isCrossRepository'))).toHaveLength(2);
        expect(gh.slice(0, firstEdit + 1).map(({ subcommand, hasAssignedToken, url }) => ({ subcommand, hasAssignedToken, url }))).toEqual([
          { subcommand: 'list', hasAssignedToken: true },
          { subcommand: 'view', hasAssignedToken: true, url: expectedPr },
          { subcommand: 'list', hasAssignedToken: true },
          { subcommand: 'view', hasAssignedToken: true, url: expectedPr },
          { subcommand: 'view', hasAssignedToken: true, url: expectedPr },
          { subcommand: 'edit', hasAssignedToken: true, url: expectedPr },
        ]);
        expect(gh.filter(({ subcommand }) => subcommand === 'list').map(({ repo }) => repo)).toEqual([expectedRepo, expectedRepo]);
        expect(gh[firstEdit]?.body).toContain('Before\n<!-- takt:goal-pr:start -->');
        expect(gh[firstEdit]?.body).toContain('Verified result');
        expect(gh[firstEdit]?.body).toContain('<!-- takt:goal-pr:end -->\n' + releaseNote + '\nAfter');
        expect(gh[firstEdit]?.body).not.toContain('Old evidence');
        const summaryCalls = gh.slice(firstEdit + 1);
        expect(summaryCalls.map(({ subcommand }) => subcommand)).toEqual(['view', 'view', 'view', 'view', 'view', 'edit']);
        expect(summaryCalls.every(({ hasAssignedToken, url }) => hasAssignedToken && url === expectedPr)).toBe(true);
        expect(summaryCalls.at(-1)?.body).toContain('<!-- takt:pr-summary:start -->');
        expect(summaryCalls.at(-1)?.body).toContain('Verified result');
        const directory = join(root, '.takt', 'summaries');
        const pages = readdirSync(directory).filter((name) => name.endsWith('.html'));
        expect(pages).toHaveLength(1);
        expect(readFileSync(join(directory, pages[0]!), 'utf8')).toContain(sha);
      } else if (scenario === 'existing-base-mismatch') {
        expect(gh.map(({ subcommand }) => subcommand)).toEqual(['list', 'view']);
        expect(gh[0]?.repo).toBe(expectedRepo);
        expect(gh[1]?.url).toBe(expectedPr);
        expect(firstTextContent(response.content)).toContain('Existing PR does not match the goal head and integration branch');
        expect(saved.workLog.at(-1)?.summary).toMatch(/Goal PR body read failed/);
      } else if (received) {
        const expectedCalls = scenario === 'existing-url-mismatch' ? ['list'] : ['list', 'create'];
        expect(gh.map(({ subcommand }) => subcommand)).toEqual(expectedCalls);
        for (const call of gh) {
          expect(call.hasAssignedToken).toBe(true);
          expect(call.repo).toBe(scenario === 'unassigned' ? undefined : expectedRepo);
        }
        if (scenario === 'unassigned') {
          expect(readFileSync(join(root, 'git-credential-observed'), 'utf8')).toBe('true');
        } else if (published) {
          expect(saved.pullRequest?.url).toBe(expectedPr);
        } else {
          expect(saved.workLog.at(-1)?.summary).toMatch(/verified goal PR target/);
        }
      } else {
        expect(gh).toEqual([]);
        const diagnosis = saved.workLog.at(-1)?.summary;
        if (scenario === 'mismatched' || scenario === 'mismatch-with-cleanup-failed') expect(diagnosis).toMatch(/account-b.*account-a/);
        else if (scenario === 'https') expect(diagnosis).toMatch(/HTTPS/);
        else if (scenario === 'other-repository') expect(diagnosis).toMatch(/same GitHub repository/);
        else if (scenario === 'custom-helper') expect(diagnosis).toMatch(/origin remote helper/);
        else if (scenario === 'gh-repo-mismatch') expect(diagnosis).toMatch(/GH_REPO/);
        else if (scenario !== 'changed-goal-branch') expect(diagnosis).toMatch(/Goal PR push failed/);
      }
      if (scenario === 'https' || scenario === 'other-repository' || scenario === 'custom-helper'
        || scenario === 'unassigned' || scenario === 'gh-repo-mismatch') {
        expect(ssh).toEqual([]);
        return;
      }
      const attemptedPush = received || scenario === 'expired-socket';
      expect(ssh.map(({ operation }) => operation)).toEqual(attemptedPush
        ? ['config', 'authenticate', 'push', 'close'] : ['config', 'authenticate', 'close']);
      for (const call of ssh) {
        expect(call.tokenKeys).toEqual([]);
        expect(call.accountGitConfig).toEqual([]);
      }
      const authenticated = ssh.find(({ operation }) => operation === 'authenticate')!;
      expect(authenticated.args).toContain('git@github-fixture');
      if (attemptedPush) {
        const push = ssh.find(({ operation }) => operation === 'push')!;
        expect(push.socket).toBe(authenticated.socket);
        expect(push.args).toContain('-oProxyCommand=false');
        expect(push.args.at(-1)).toBe("git-receive-pack 'example/project.git'");
      }
      if (cleanupFails) {
        expect(failedCleanupDirectory).toBeDefined();
        expect(existsSync(failedCleanupDirectory!)).toBe(true);
      } else {
        expect(existsSync(authenticated.socket!)).toBe(false);
      }
    } finally {
      if (cleanupFails) vi.mocked(rm).mockImplementation(remove);
      if (failedCleanupDirectory !== undefined) rmSync(failedCleanupDirectory, { recursive: true, force: true });
      await connection.dispose();
    }
  },
);

it.runIf(process.platform !== 'win32').each([
  ['resubmission', 'deadline', true, 'none'], ['preparation retry', 'deadline', true, 'none'],
  ['preparation retry', 'delayed', true, 'none'], ['resubmission', 'base', true, 'none'],
  ['resubmission', 'head', true, 'none'], ['resubmission', 'number', true, 'none'],
  ['resubmission', 'repository', true, 'none'], ['resubmission', 'fork', true, 'none'],
  ['resubmission', 'third SHA', true, 'none'], ['resubmission', 'delayed', false, 'none'],
  ['preparation retry', 'delayed', false, 'none'], ['resubmission', 'stale base', false, 'none'],
  ['preparation retry', 'number', false, 'none'], ['resubmission', 'repository', false, 'none'],
  ['resubmission', 'head', false, 'none'], ['resubmission', 'fork', false, 'none'],
  ['resubmission', 'delayed', true, 'details'], ['preparation retry', 'delayed', true, 'details'],
  ['preparation retry', 'deadline', true, 'details'], ['resubmission', 'third SHA', true, 'details'],
  ['preparation retry', 'number', true, 'details'],
  ['resubmission', 'delayed', true, 'list'], ['resubmission', 'deadline', true, 'list'],
  ['resubmission', 'third SHA', true, 'list'], ['resubmission', 'number', true, 'list'],
  ['resubmission', 'stale SHA', true, 'ref'], ['preparation retry', 'stale SHA', true, 'ref'],
  ['resubmission', 'current SHA', true, 'ref'], ['preparation retry', 'current SHA', true, 'ref'],
  ['resubmission', 'stale base', true, 'ref'],
] as const)('checks repository-authenticated goal %s with %s (summary enabled: %s, pre-push failure: %s)',
async (phase, response, summaryEnabled, prePushFailure) => {
  const { git, remote, goal, sha } = await createFixtureGoalPublication('  goal_pr_push_auth: repository\n', summaryEnabled);
  const oldHead = git(['rev-parse', 'main']);
  git(['--git-dir', remote, 'update-ref', `refs/heads/${goal.branch}`, oldHead]);
  git(['remote', 'set-url', 'origin', 'git@github-fixture:example/project.git']);
  assignFixtureAccount('account-a');
  vi.stubEnv('GH_REPO', undefined);
  vi.stubEnv('GIT_SSH', undefined);
  vi.stubEnv('GIT_SSH_COMMAND', undefined);
  vi.stubEnv('GIT_SSH_VARIANT', undefined);
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file:ssh');
  const sshCalls = join(root, 'ssh-calls');
  const ghCalls = join(root, 'gh-calls');
  const bodyPath = join(root, 'pr-body');
  const pullRequest = { url: 'https://github.com/example/project/pull/9', number: 9 };
  const hasPublishedSummary = summaryEnabled || phase === 'resubmission';
  const oldSummary = '<!-- takt:pr-summary:start -->\nOld summary\n<!-- takt:pr-summary:end -->';
  const bodySuffix = hasPublishedSummary ? `\nAfter\n${oldSummary}` : '\nAfter';
  const oldBody = 'Before\n<!-- takt:goal-pr:start -->\nOld verification\n<!-- takt:goal-pr:end -->' + bodySuffix;
  writeFileSync(bodyPath, oldBody);
  writeRepositorySshFixture(remote, goal.branch, 'existing-with-alias', sshCalls);
  vi.stubEnv('TAKT_FIXTURE_FAIL_REF', prePushFailure === 'ref' ? '1' : undefined);
  vi.stubEnv('TAKT_FIXTURE_GH_CALLS', ghCalls);
  vi.stubEnv('TAKT_FIXTURE_PR_LIST_URL', pullRequest.url);
  vi.stubEnv('TAKT_FIXTURE_PR_BODY_PATH', bodyPath);
  vi.stubEnv('TAKT_FIXTURE_PR_DETAILS', JSON.stringify({ url: pullRequest.url, headRefOid: oldHead, baseRefOid: oldHead,
    headRefName: goal.branch, baseRefName: 'main', isCrossRepository: false, fixtureRemote: remote, fixtureResponse: response,
    fixtureFailPrePushDetails: prePushFailure === 'details' || prePushFailure === 'ref',
    fixtureFailPrePushList: prePushFailure === 'list' }));
  const key = summaryKey('pr', pullRequest.url);
  const savedHtml = hasPublishedSummary ? `<h1>${oldHead}</h1>` : undefined;
  if (savedHtml !== undefined) {
    await withSummaryPublication(root, key, new AbortController().signal, (write) =>
      write(savedHtml, { head: oldHead, title: 'Old verification', published: true }));
  }
  const humanChecks = 'Inspect result.txt';
  await new GoalStore(root).update(goal.id, (current) => ({ ...current, status: 'awaiting_merge',
    pullRequest: phase === 'resubmission' ? pullRequest : undefined,
    completion: { goalBranch: goal.branch, goalSha: phase === 'resubmission' ? oldHead : sha, targetBranch: 'main',
      summary: 'Verified result', humanChecks, instructions: [], changeSummary: { filesChanged: 1, additions: 1, deletions: 0,
        files: [{ path: 'result.txt', additions: 1, deletions: 0 }], truncated: false, totalsTruncated: false } },
  }));
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const command = prCommand.runPrCommand;
  const commandSpy = vi.spyOn(prCommand, 'runPrCommand');
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
  if (response === 'deadline') {
    timeoutSpy.mockImplementation((ms) => ms === 90_000 ? deadline.signal : timeout(ms));
    let reads = 0;
    commandSpy.mockImplementation(async (...args) => {
      const result = await command(...args);
      const fields = args[0][4];
      if (fields?.includes('headRefOid') && fields.includes('isCrossRepository') && ++reads === 2) deadline.abort();
      return result;
    });
  }
  const connection = await connectTestManagerMcp(root);
  try {
    const result = await connection.client.callTool({ name: 'takt_complete_goal', arguments: {
      cwd: root, goalId: goal.id, expectedSha: sha, summary: 'Verified result', humanChecks,
    } });
    expect(git(['--git-dir', remote, 'rev-parse', goal.branch])).toBe(sha);
    expect(readFileSync(sshCalls, 'utf8').trim().split('\n').map((line) => JSON.parse(line).operation)
      .filter((operation) => operation === 'push')).toHaveLength(1);
    const updatesBody = response === 'delayed' || response === 'current SHA';
    const associatesPr = response === 'deadline' || updatesBody;
    const succeeds = associatesPr || response === 'stale SHA';
    expect(result.isError, firstTextContent(result.content)).toBe(succeeds ? undefined : true);
    const saved = await new GoalStore(root).get(goal.id);
    expect(saved).toMatchObject({ status: 'awaiting_merge', completion: { goalSha: sha } });
    expect(saved.pullRequest).toEqual(phase === 'resubmission' || associatesPr ? pullRequest : undefined);
    const commands = readFileSync(ghCalls, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(commands.filter(({ subcommand }) => subcommand === 'list')).toHaveLength(summaryEnabled ? 2 : 1);
    const edits = commands.filter(({ subcommand }) => subcommand === 'edit');
    const body = readFileSync(bodyPath, 'utf8');
    if (updatesBody) {
      expect(edits).toHaveLength(summaryEnabled ? 2 : 1);
      expect(edits[0]).toMatchObject({ url: pullRequest.url, hasAssignedToken: true });
      expect(body).toContain('Verified result');
    } else {
      expect(edits).toEqual([]);
      expect(body).toBe(oldBody);
    }
    if (!summaryEnabled) {
      expect(commands.map(({ subcommand }) => subcommand)).toEqual(succeeds ? ['list', 'view', 'edit'] : ['list', 'view']);
      expect(commands[1]).toMatchObject({ url: pullRequest.url, hasAssignedToken: true,
        fields: expect.stringContaining('isCrossRepository') });
      expect(body.slice(body.indexOf('<!-- takt:goal-pr:end -->') + '<!-- takt:goal-pr:end -->'.length)).toBe(bodySuffix);
    }
    if (summaryEnabled && updatesBody) {
      expect((await readSummaryPage(root, key))?.toString()).toContain(sha);
    } else {
      expect((await readSummaryPage(root, key))?.toString()).toBe(savedHtml);
    }
  } finally {
    commandSpy.mockRestore();
    timeoutSpy.mockRestore();
    await connection.dispose();
  }
});

it.runIf(process.platform !== 'win32').each(['prepare', 'merge'] as const)(
  'uses repository SSH to retry the saved goal PR %s after an OAuth push refusal', async (until) => {
    const { git, remote, goal, sha } = await createFixtureGoalPublication();
    git(['push', 'origin', `${sha}:refs/heads/${goal.branch}`]);
    const workflow = join(root, '.takt', 'workflows', 'finish.yaml');
    const repairsReview = until === 'merge';
    mkdirSync(join(root, '.takt', 'workflows'));
    writeFileSync(workflow, `name: finish
steps:
  - name: sync
    mode: system
    effects:
      - type: sync_with_root
        pr: 9
    rules:
      - condition: when(effect.sync.sync_with_root.success == true)
        next: publish
      - condition: when(true)
        next: ABORT
  - name: publish
    mode: system
    effects:
      - type: commit_and_push
        pr: 9
    rules:
      - condition: when(effect.publish.commit_and_push.success == true)
        next: ${repairsReview ? 'review' : 'COMPLETE'}
      - condition: when(true)
        next: push_failed
  - name: push_failed
    mode: system
    effects:
      - type: comment_pr
        pr: 9
        body: "Push failed: {effect:publish.commit_and_push.error}"
    rules:
      - condition: when(true)
        next: ABORT
${repairsReview ? `  - name: review
    mode: system
    effects:
      - type: caccia
        pr: 9
    rules:
      - condition: when(effect.review.caccia.outcome == "success")
        next: COMPLETE
      - condition: when(true)
        next: review_failed
  - name: review_failed
    mode: system
    effects:
      - type: comment_pr
        pr: 9
        body: "Review failed: {effect:review.caccia.error}"
    rules:
      - condition: when(true)
        next: ABORT
` : ''}
`);
    const configPath = join(root, '.takt', 'config.yaml');
    const config = readFileSync(configPath, 'utf8');
    const gitConfig = join(root, 'empty-gitconfig');
    git(['config', '--file', gitConfig, 'user.name', 'Fixture']);
    git(['config', '--file', gitConfig, 'user.email', 'fixture@example.test']);
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), 'name: Fixture\non: push\njobs: {}\n');
    git(['add', '.github/workflows/fixture.yml']);
    git(['commit', '-m', 'Add workflow on the base branch']);
    const base = git(['rev-parse', 'HEAD']);
    git(['push', 'origin', 'main']);
    const projectConfig = (repositoryAuth: boolean) => config + (repositoryAuth ? '  goal_pr_push_auth: repository\n' : '')
      + '\nmerge:\n  prepare_workflow: ./.takt/workflows/finish.yaml\n  workflow: ./.takt/workflows/finish.yaml\n'
      + (repairsReview ? '\ncaccia:\n  enabled: true\n  max_iterations: 1\n  wait_timeout_ms: 5000\n' : '');
    writeFileSync(configPath, projectConfig(false));
    invalidateAllResolvedConfigCache();
    const prUrl = 'https://github.com/example/project/pull/9';
    const published = await new GoalStore(root).update(goal.id, (current) => ({ ...current,
      status: 'awaiting_merge', pullRequest: { number: 9, url: prUrl },
      completion: { goalBranch: goal.branch, goalSha: sha, targetBranch: 'main', summary: 'Verified result',
        instructions: [], humanChecks: 'Inspect result.txt',
        changeSummary: { filesChanged: 1, additions: 1, deletions: 0, files: [], truncated: false, totalsTruncated: false } },
    }));
    git(['remote', 'set-url', 'origin', 'https://github.com/example/project.git']);
    const pushHost = repairsReview ? 'github-fixture' : 'github.com';
    const publishedPath = repairsReview ? 'Example/Project.git' : 'example/project.git';
    git(['remote', 'set-url', '--push', 'origin', `git@${pushHost}:example/project.git`]);
    const sshCalls = join(root, 'ssh-calls');
    const ghCalls = join(root, 'gh-calls');
    assignFixtureAccount('account-a');
    const resolved = repairsReview ? join(root, 'resolved-review') : undefined;
    vi.stubEnv('TAKT_FIXTURE_FINISH_PR', JSON.stringify({ remote, branch: goal.branch, resolved,
      repositorySshUrl: `git@github.com:${publishedPath}` }));
    vi.stubEnv('TAKT_FIXTURE_GH_CALLS', ghCalls);
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file:ssh');
    vi.stubEnv('GIT_SSH', undefined);
    vi.stubEnv('GIT_SSH_COMMAND', undefined);
    vi.stubEnv('GIT_SSH_VARIANT', undefined);
    writeRepositorySshFixture(remote, goal.branch, 'existing-with-alias', sshCalls);
    const managerId = conversationId({ kind: 'repository', repositoryDirectory: root });
    const assigned = <T>(action: () => Promise<T>) => withManagerGithubAccount(getGlobalConfigDir(), managerId, action);
    const signal = new AbortController().signal;
    const queued = await assigned(() => mergeGoalPr(root, published, until, signal));
    const runner = new TaskRunner(root);
    const run = async () => {
      const claim = runner.claimTask(queued.taskName, 'builtin');
      if (claim.kind !== 'claimed') throw new Error('Expected the saved goal PR task to be claimed');
      return assigned(() => executePersistedPrMergeTask(claim.task, runner, root, signal, { outputMode: 'silent' }));
    };
    const executeWorkflow = workflowExecutionApi.runWorkflowExecution;
    const workflowSpy = vi.spyOn(workflowExecutionApi, 'runWorkflowExecution').mockImplementation(async (request, context) => {
      if (request.workflowIdentifier !== 'caccia') return executeWorkflow(request, context);
      writeFileSync(join(request.cwd, 'review-fix.txt'), 'Caccia repair\n');
      const reportDirectory = join(root, 'review-report');
      mkdirSync(reportDirectory);
      writeFileSync(join(reportDirectory, 'caccia-decisions.json'), JSON.stringify({ outcome: 'complete', reason: '',
        decisions: [{ thread_id: 'fixture-thread', valid: true, reason: 'Fixed the result' }],
      }));
      return { success: true, reportDirectory };
    });

    try {
      const first = await run();
      expect(first).toMatchObject({ success: false });
      const failed = runner.listFailedTasks()[0]!;
      expect(failed.name).toBe(queued.taskName);
      expect(failed.data?.merge_clone_prepared).toBe(true);
      expect(git(['--git-dir', remote, 'rev-parse', goal.branch])).toBe(sha);
      expect(existsSync(join(root, 'https-push-calls')), readFileSync(ghCalls, 'utf8')).toBe(true);
      expect(readFileSync(join(root, 'https-push-calls'), 'utf8').trim()).toBe(`https://github.com/${publishedPath}`);
      expect(existsSync(sshCalls)).toBe(false);

      writeFileSync(configPath, projectConfig(true));
      runner.requeueTask(failed.name, ['failed']);
      const retried = await run();
      expect(retried, readFileSync(ghCalls, 'utf8')).toMatchObject({ success: true });
      const head = git(['--git-dir', remote, 'rev-parse', goal.branch]);
      expect(head).not.toBe(sha);
      git(['--git-dir', remote, 'merge-base', '--is-ancestor', base, head]);
      expect(git(['rev-parse', goal.branch])).toBe(head);
      expect(git(['--git-dir', remote, 'rev-parse', 'main'])).toBe(base);
      const ssh = readFileSync(sshCalls, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as RepositorySshCall);
      const operations = ['config', 'authenticate', 'observe', 'push', 'close'];
      expect(ssh.map((call) => call.operation)).toEqual(repairsReview
        ? [...operations, 'config', 'authenticate', 'push', 'close'] : operations);
      for (const [index, call] of ssh.entries()) {
        if (call.operation === 'authenticate') expect(call.args.at(-1)).toBe(`git@${pushHost}`);
        if (call.operation === 'observe') {
          expect(call.socket).toBe(ssh[index - 1]?.socket);
          expect(call.args.at(-1)).toBe("git-upload-pack 'example/project.git'");
        } else if (call.operation === 'push') {
          expect(call.socket).toBe(ssh[index - 1]?.socket);
          expect(call.args.at(-1)).toBe("git-receive-pack 'example/project.git'");
        }
      }
      for (const call of ssh) {
        expect(call.tokenKeys).toEqual([]);
        expect(call.accountGitConfig).toEqual([]);
      }
      const gh = readFileSync(ghCalls, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(gh.length).toBeGreaterThan(0);
      expect(gh.every((call) => call.url === prUrl && call.hasAssignedToken)).toBe(true);
      expect(gh.filter((call) => call.subcommand === 'comment')).toEqual([expect.objectContaining({
        body: expect.stringContaining('fixture OAuth credential cannot update a workflow file'),
      })]);
      if (resolved !== undefined) {
        expect(readFileSync(resolved, 'utf8')).toBe(head);
        expect(git(['--git-dir', remote, 'show', `${head}:review-fix.txt`])).toBe('Caccia repair');
        expect(runner.listAllTaskItems().find((item) => item.name === failed.name)?.data?.merge_pushed_head_sha).toBe(head);
      }
    } finally {
      workflowSpy.mockRestore();
    }
  }, 75_000,
);

it('uses the manager account in a real workflow command, Git helper and merge effect while redacting command output', async () => {
  mkdirSync(join(root, '.takt'));
  writeFileSync(join(root, '.takt', 'config.yaml'), 'provider: mock\nvcs_provider: github\nworkflow_system_commands:\n  custom_scripts: true\n');
  initGitProvider(root);
  const directory = getGlobalConfigDir();
  const id = conversationId({ kind: 'repository', repositoryDirectory: root });
  writeFileSync(join(directory, 'config.yaml'), `daemon:\n  manager_github_accounts:\n    ${id}: account-a\n`);
  const config = normalizeWorkflowConfig({ name: 'manager-auth', initial_step: 'operate', max_steps: 1, steps: [{
    name: 'operate', mode: 'system',
    system_inputs: [{ type: 'command', as: 'operation', timeout_ms: 5000,
      command: "gh pr create && printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill" }],
    effects: [{ type: 'merge_pr', pr: 9 }],
    rules: [{ condition: 'when(context.operate.operation.exit_code == 0)', next: 'COMPLETE' },
      { condition: 'when(true)', next: 'ABORT' }],
  }] }, root, undefined, undefined, undefined, undefined, undefined, undefined,
  { workflowSystemCommandsPolicy: { customScripts: true } });
  const engine = new WorkflowEngine(config, root, 'Operate as the manager account', { provider: 'mock', projectCwd: root,
    runPathsDirectory: join(root, 'runs'), reportDirName: 'manager-auth',
    systemStepServicesFactory: createDefaultSystemStepServices });
  const abortReasons: string[] = [];
  engine.on('workflow:abort', (_step, reason) => { abortReasons.push(reason); });
  const state = await withManagerGithubAccount(directory, id, () => engine.run());
  expect(state.status, abortReasons.join('\n')).toBe('completed');
  expect(state.effectResults.get('operate')).toMatchObject({ merge_pr: { success: true, failed: false } });
  const serialized = JSON.stringify(state.systemContexts.get('operate'));
  expect(serialized).toContain('https://github.com/owner/repo/pull/9');
  expect(serialized).toContain('[REDACTED]');
  expect(serialized).not.toContain('fixture-account-a-value');
  expect(process.env.GH_TOKEN).toBe('ambient-fixture-value');
});

it('uses assigned authentication in a command gate and redacts its returned output and saved log', async () => {
  const result = await withGithubAccount('account-a', () => runCommandQualityGate({ projectRoot: root,
    gate: { type: 'command', name: 'assigned-gh', command: 'gh pr create && printf "%s" "$GH_TOKEN"', runAt: 'before_report' },
  }));
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('Command gate failed');
  expect(result.stdout).toContain('https://github.com/owner/repo/pull/9');
  expect(result.stdout).toContain('[REDACTED]');
  expect(result.stdout).not.toContain('fixture-account-a-value');
  expect(result.evidence).toBeDefined();
  expect(readFileSync(join(root, result.evidence!.outputLogPath), 'utf8')).not.toContain('fixture-account-a-value');
});
