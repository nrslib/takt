import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';

vi.mock('../features/pipeline/steps.js', () => ({
  resolveTaskContent: () => ({ task: 'Publish development' }),
  resolveExecutionContext: (cwd: string) => ({ execCwd: cwd, branch: 'feature/pr', baseBranch: 'main', isWorktree: false }),
  runWorkflow: vi.fn().mockResolvedValue({ success: true, workflowHasCaccia: false }),
  commitAndPush: vi.fn().mockResolvedValue(true), buildCommitMessage: () => 'Development',
}));
vi.mock('../infra/task/index.js', async (original) => ({
  ...await original<typeof import('../infra/task/index.js')>(),
  autoCommitAndPush: vi.fn().mockResolvedValue({
    success: true,
    commitHash: 'development-commit',
    publishedHead: 'd'.repeat(40),
  }),
}));
vi.mock('../infra/task/git.js', async (original) => ({
  ...await original<typeof import('../infra/task/git.js')>(), pushBranch: vi.fn(),
}));
vi.mock('../shared/prompt/index.js', async (original) => ({
  ...await original<typeof import('../shared/prompt/index.js')>(),
  confirmWithCancel: vi.fn(async () => ({ kind: 'value', value: true })),
}));
vi.mock('../features/tasks/execute/workflowExecutionApi.js', () => ({ runWorkflowExecution: vi.fn() }));
vi.mock('../shared/utils/index.js', async (original) => ({
  ...await original<typeof import('../shared/utils/index.js')>(), getSlackWebhookUrl: () => undefined,
}));

import { pushBranch, stageAndCommit } from '../infra/task/git.js';
import { resolveCacciaSettings, runCaccia } from '../features/caccia/index.js';
import { createPullRequestForTask } from '../features/tasks/list/taskPullRequestActions.js';
import { executePipeline } from '../features/pipeline/execute.js';
import { runWorkflow, commitAndPush } from '../features/pipeline/steps.js';
import { autoCommitAndPush } from '../infra/task/index.js';
import { postExecutionFlow } from '../features/tasks/execute/postExecution.js';
import { runWorkflowExecution } from '../features/tasks/execute/workflowExecutionApi.js';
import { invalidateAllResolvedConfigCache, resolveConfigValue } from '../infra/config/index.js';
import { initGitProvider } from '../infra/git/index.js';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';
import * as githubPr from '../infra/github/pr.js';
import { TaskRunner } from '../infra/task/index.js';
import * as prCloneGit from '../infra/workflow/system/pr-clone-git.js';
import { executePersistedPrMergeTask } from '../features/merge/index.js';
import { setMockScenario, resetScenario } from '../infra/mock/index.js';
import { WorkflowEngine } from '../core/workflow/engine/WorkflowEngine.js';
import { getLabel } from '../shared/i18n/index.js';
import { stripAnsi } from '../shared/utils/text.js';
import { GoalStore } from '../infra/goals/store.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { listSummaryPages, readSummaryMetadata, readSummaryPage, summaryKey } from '../infra/pr-summary/store.js';
import { summaryPrTarget } from '../infra/pr-summary/target.js';

const fakeGlab = `#!/usr/bin/env node
import fs from 'node:fs';
const state = JSON.parse(fs.readFileSync(process.env.TAKT_TEST_PUBLISHED_PR_STATE, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(state.log, JSON.stringify(args) + String.fromCharCode(10));
if (args[0] === 'auth') process.exit(0);
if (args[0] === 'mr' && args[1] === 'list') {
  console.log(JSON.stringify(state.existing ? [{iid:123,web_url:state.url}] : [])); process.exit(0);
}
if (args[0] === 'mr' && args[1] === 'create' && !args.includes('--repo')) {
  console.log(state.url); process.exit(0);
}
if (args[0] === 'mr' && args[1] === 'note' && args[2] === '123') process.exit(0);
process.exit(1);
`;

const fakeGh = `#!/usr/bin/env node
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const path = process.env.TAKT_TEST_PUBLISHED_PR_STATE;
const state = JSON.parse(fs.readFileSync(path, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(state.log, JSON.stringify(args) + String.fromCharCode(10));
const send = value => console.log(JSON.stringify(value));
const save = () => fs.writeFileSync(path, JSON.stringify(state));
if (args[0] === 'auth' || args[0] === '--version') process.exit(0);
if (args[0] === 'run' && args[1] === 'list') { send([]); process.exit(0); }
if (args[0] === 'pr' && args[1] === 'create') {
  if (state.rejectCreate) process.exit(1);
  if (state.observeSummary) { state.existing = true; state.body = args[args.indexOf('--body') + 1]; save(); }
  console.log(state.url); process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'edit' && state.observeSummary && args[2] === state.url) {
  if (state.candidateToVerify) {
    execFileSync('git', ['cat-file', '-e', state.candidateToVerify.sha + '^{commit}'],
      {cwd:state.candidateToVerify.directory,stdio:'pipe'});
  }
  state.body = args[args.indexOf('--body') + 1]; save(); process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'list') {
  send(state.existing ? [{number:123,url:state.url}] : []); process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'comment') {
  if (args.includes('@coderabbitai review')) state.requested = true;
  save(); process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'merge') {
  state.merged = true; save(); process.exit(0);
}
const repo = args[0] === 'pr'
  ? (args[2] === state.url ? state.repo : 'source')
  : (args.find(arg => arg.startsWith('repo='))?.slice(5) ?? state.repo);
const head = execFileSync('git', ['--git-dir',state.remotes[repo], 'rev-parse','refs/heads/feature/pr'], {encoding:'utf8'}).trim();
if (args[0] === 'pr' && args[1] === 'view') {
  if (state.failTarget && args[2] === state.url) process.exit(1);
  const fields = args[args.indexOf('--json')+1];
  if (fields.includes('statusCheckRollup') && state.failStatusOnce) {
    state.failStatusOnce = false; save(); process.exit(1);
  }
  if (fields === 'url,headRefOid') { state.headReads = (state.headReads ?? 0)+1; save(); }
  const afterFix = state.originalHead && state.originalHead !== head;
  if (fields === 'url,headRefOid' && state.detailLagHead && state.detailLagHead !== head) {
    const oldHead = state.detailLagHead;
    state.detailLagHead = undefined; save(); send({url:state.url,headRefOid:oldHead}); process.exit(0);
  }
  if (fields === 'url,headRefOid' && afterFix && state.delayOnce) {
    state.delayOnce = false; save(); send({url:state.url,headRefOid:state.originalHead}); process.exit(0);
  }
  if (fields === 'url,headRefOid' && afterFix && state.reportedHeadAfterFix) {
    send({url:state.url,headRefOid:state.reportedHeadAfterFix}); process.exit(0);
  }
  const url = state.mismatch || (state.effectMismatch && state.headReads >= 3 && fields === 'url,headRefOid')
    ? state.sourceUrl : (args[2] === state.url ? state.url : state.sourceUrl);
  if (state.observeSummary && fields === 'body') send({body:state.body ?? ''});
  else if (state.observeSummary && fields.includes('baseRefOid')) {
    if (state.mirrorHeadForSummary) {
      execFileSync('git', ['fetch', '--no-write-fetch-head', state.remotes[repo], head], {stdio:'pipe'});
    }
    if (state.rejectSummaryAfterPush && state.summaryOriginalHead !== head) process.exit(1);
    const delayedHead = state.delaySummaryOnce && state.summaryOriginalHead !== head ? state.summaryOriginalHead : undefined;
    if (delayedHead) { state.delaySummaryOnce = false; save(); }
    send({url, headRefOid:delayedHead ?? (afterFix && state.delayOnce ? state.originalHead : head), headRefName:'feature/pr',
      baseRefName:'main', baseRefOid:execFileSync('git', ['--git-dir',state.remotes[repo], 'rev-parse','refs/heads/main'], {encoding:'utf8'}).trim()});
  }
  else if (fields.includes('statusCheckRollup')) send({number:123,url,headRefOid:head,state:state.merged?'MERGED':'OPEN',
    mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',reviewDecision:'APPROVED',statusCheckRollup:[
      {__typename:'StatusContext',context:'test',state:'SUCCESS'}]});
  else if (fields.includes('baseRefName') && !fields.includes('title')) send({url,baseRefName:'main',isCrossRepository:false});
  else if (fields.includes('title')) send({number:123,url,title:'Published PR',body:'Review this PR',
    headRefName:'feature/pr',baseRefName:'main',comments:[],reviews:[],files:[{path:'README.md'}]});
  else send({url,headRefOid:head});
  process.exit(0);
}
const query = args.find(arg => arg.startsWith('query=')) ?? '';
const page = nodes => ({pageInfo:{hasNextPage:false,endCursor:null},nodes});
if (args[1]?.startsWith('repos/')) {
  send({statuses:[]});
} else if (query.includes('resolveReviewThread')) {
  const id = args.find(arg => arg.startsWith('threadId=')).slice(9);
  state.resolved.push(id); save(); send({data:{resolveReviewThread:{thread:{id,isResolved:true}}}});
} else if (query.includes('headRepository {')) {
  const detailHead = state.detailThirdHead && state.initialDetailHead !== head ? state.detailThirdHead : head;
  send({data:{repository:{pullRequest:{number:123,title:'Published PR',body:'Review this PR',headRefName:'feature/pr',headRefOid:detailHead,
    baseRefName:'main',headRepository:{sshUrl:'git@'+state.hostname+':acme/'+repo+'.git'}}}}});
} else {
  let data;
  if (query.includes('reviews(')) data = {reviews:page(state.rateLimited && !state.requested ? []
    : [{author:{login:'coderabbitai'},state:'COMMENTED',submittedAt:'2026-10-23T00:00:00Z',commit:{oid:head}}])};
  else if (query.includes('reviewThreads(')) {
    const detailed = query.includes('isResolved');
    const nodes = state.resolved.includes('thread-'+repo) ? [] : [{id:'thread-'+repo,isResolved:false,isOutdated:false,
      comments:page([{author:{login:'coderabbitai'},body:'Fix the published repository',path:'README.md',line:1,
        url:state.url+'#discussion_r1'}])}];
    data = {headRefOid:head,reviewThreads:page(detailed ? nodes : [])};
  } else data = {comments:page(state.rateLimited && !state.requested ? [{author:{login:'coderabbitai'},
    updatedAt:new Date(Date.now()-1000).toISOString(),
    body:'<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->'+String.fromCharCode(10)
      +'> ## Rate limit exceeded'+String.fromCharCode(10)+'between '+head+' and '+head+String.fromCharCode(10)
      +'**Next review available in:** **0 seconds**'+String.fromCharCode(10)
      +'<!-- end of auto-generated comment: rate limited by coderabbit.ai -->'}] : [])};
  send({data:{repository:{pullRequest:data}}});
}
`;

describe('Published PR identity through production Caccia', () => {
  let root: string;
  let project: string;
  let statePath: string;
  let remotes: Record<string, string>;
  let clonePaths: string[];
  let mergeStarts: string[];
  let fixStarted: (() => void) | undefined;
  let finishFix: Promise<void> | undefined;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  }

  beforeEach(() => {
    vi.mocked(runWorkflow).mockResolvedValue({ success: true, workflowHasCaccia: false });
    vi.mocked(commitAndPush).mockResolvedValue(true);
    vi.mocked(autoCommitAndPush).mockResolvedValue({
      success: true,
      commitHash: 'development-commit',
      publishedHead: 'd'.repeat(40),
      message: 'Committed',
    });
    root = mkdtempSync(join(tmpdir(), 'takt-published-caccia-'));
    project = join(root, 'project'); statePath = join(root, 'state.json'); remotes = {}; clonePaths = []; mergeStarts = [];
    fixStarted = undefined; finishFix = undefined;
    vi.stubEnv('TAKT_CONFIG_DIR', join(root, 'config'));
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    writeFileSync(join(root, 'gitconfig'), '[user]\n name = Caccia Test\n email = caccia@example.test\n');
    for (const repo of ['source', 'target']) {
      remotes[repo] = join(root, repo + '.git');
      git(root, 'init', '--bare', remotes[repo]!);
      const author = join(root, repo + '-author');
      git(root, 'init', '--initial-branch=main', author);
      writeFileSync(join(author, 'README.md'), repo + '\n');
      writeFileSync(join(author, '.gitignore'), '.takt/\n');
      git(author, 'add', '.'); git(author, 'commit', '-m', repo);
      git(author, 'push', remotes[repo]!, 'HEAD:refs/heads/feature/pr');
      git(author, 'push', remotes[repo]!, 'HEAD:refs/heads/main');
    }
    git(root, 'clone', '--branch', 'feature/pr', remotes.source!, project);
    const bin = join(root, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), fakeGh, { mode: 0o755 });
    writeFileSync(join(bin, 'glab'), fakeGlab, { mode: 0o755 });
    vi.stubEnv('PATH', bin + delimiter + process.env.PATH);
    vi.stubEnv('TAKT_TEST_PUBLISHED_PR_STATE', statePath);
    vi.mocked(runWorkflowExecution).mockReset().mockImplementation(async (request, context) => {
      if (request.cacciaExecutionSource === 'merge') {
        mergeStarts.push(request.cwd);
        const state = JSON.parse(readFileSync(statePath, 'utf8')) as { repo: string };
        expect(git(request.cwd, 'config', '--get', 'remote.origin.url')).toBe(request.prExecutionContext!.headRepositoryUrl);
        expect(git(request.cwd, 'config', '--get', 'remote.base.url')).toBe(request.prExecutionContext!.headRepositoryUrl);
        expect(git(request.cwd, 'rev-parse', request.prContext!.baseDiffRef!))
          .toBe(git(root, '--git-dir', remotes[state.repo]!, 'rev-parse', 'refs/heads/main'));
        const actual = await vi.importActual<typeof import('../features/tasks/execute/workflowExecutionApi.js')>(
          '../features/tasks/execute/workflowExecutionApi.js');
        return actual.runWorkflowExecution({ ...request, agentOverrides: { provider: 'mock' }, outputMode: 'silent' }, context);
      }
      clonePaths.push(request.cwd);
      fixStarted?.();
      await finishFix;
      writeFileSync(join(request.cwd, 'fixed.txt'), 'published PR fix\n');
      const report = join(root, 'report'); mkdirSync(report, { recursive: true });
      const state = JSON.parse(readFileSync(statePath, 'utf8')) as { repo: string };
      writeFileSync(join(report, 'caccia-decisions.json'), JSON.stringify({ outcome: 'complete', reason: '', decisions: [
        { thread_id: 'thread-' + state.repo, valid: true, reason: 'Corrected' },
      ] }));
      return { success: true, reportDirectory: report };
    });
  });

  afterEach(() => {
    for (const path of clonePaths) expect(existsSync(path)).toBe(false);
    vi.restoreAllMocks();
    vi.unstubAllEnvs(); invalidateAllResolvedConfigCache();
    resetScenario();
    rmSync(root, { recursive: true, force: true });
  });

  function configure(hostname: string, provider: 'github' | 'gitlab', repo: string, existing = false,
    failure?: 'failTarget' | 'mismatch', enabled = true) {
    mkdirSync(join(project, '.takt'), { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'), stringify({ vcs_provider: provider,
      language: 'en', caccia: { enabled, wait_timeout_ms: 5000, max_iterations: 1 } }));
    invalidateAllResolvedConfigCache(); initGitProvider(project);
    const url = 'https://' + hostname + '/acme/' + repo
      + (provider === 'github' ? '/pull/123' : '/-/merge_requests/123');
    const state = { hostname, url, sourceUrl: 'https://' + hostname + '/acme/source/pull/123',
      repo, remotes, existing, resolved: [], log: join(root, 'requests.jsonl'), [failure ?? 'none']: true };
    writeFileSync(statePath, JSON.stringify(state));
    for (const name of ['source', 'target']) {
      for (const prefix of ['https://' + hostname + '/acme/', 'git@' + hostname + ':acme/']) {
        git(root, 'config', '--file', join(root, 'gitconfig'), '--add', 'url.file://' + remotes[name] + '.insteadOf', prefix + name + '.git');
      }
    }
    git(project, 'remote', 'set-url', 'origin', 'https://' + hostname + '/acme/source.git');
    return url;
  }

  function requests(): string[][] {
    return readFileSync(join(root, 'requests.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
  }

  async function publish(entry: 'create' | 'update' | 'pipeline', repo?: string, outputMode: 'terminal' | 'silent' = 'silent') {
    if (entry === 'pipeline') return executePipeline({ cwd: project, task: 'Publish development', workflow: 'development',
      repo, autoPr: true, outputMode });
    return postExecutionFlow({ projectCwd: project, execCwd: project, task: 'Publish development', branch: 'feature/pr',
      shouldCreatePr: true, draftPr: false, repo, workflowHasCaccia: false, outputMode });
  }

  function summaryFixture(enabled: boolean) {
    vi.stubEnv('TAKT_PROVIDER', 'mock');
    const url = configure('github.com', 'github', 'source', false, undefined, enabled);
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...state, observeSummary: true }));
    return url;
  }

  function scopeSummaryRemoteRewriteToCacciaClone() {
    const globalConfig = join(root, 'gitconfig');
    const cloneConfig = join(root, 'caccia-gitconfig');
    const rewrite = `url.file://${remotes.source!}.insteadOf`;
    git(root, 'config', '--file', globalConfig, '--unset-all', rewrite);
    git(root, 'config', '--file', cloneConfig, rewrite, 'https://github.com/acme/source.git');
    git(root, 'config', '--file', globalConfig, 'includeIf.gitdir:**/takt-caccia-123-*/.git.path', cloneConfig);
  }

  async function advanceBranch(worktree: string, name: string) {
    writeFileSync(join(worktree, name), `Verification for ${name}\n`);
    const commit = await stageAndCommit(worktree, name);
    if (commit === undefined) throw new Error(`Fixture did not commit ${name}`);
    return git(worktree, 'rev-parse', 'HEAD');
  }

  async function readSummaryArtifact(head: string, files: readonly string[]) {
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { url: string; body: string };
    const key = summaryKey('pr', summaryPrTarget(state.url).key);
    expect((await listSummaryPages(project)).pages.map((page) => page.key)).toEqual([key]);
    expect(await readSummaryMetadata(project, key)).toMatchObject({ published: true, head });
    const page = await readSummaryPage(project, key);
    if (page === undefined) throw new Error('Expected the published summary page');
    const html = page.toString('utf8');
    expect(html).toContain(head);
    for (const file of files) expect(html).toContain(file);
    expect(state.body.match(/<!-- takt:pr-summary:start -->/gu)).toHaveLength(1);
    return { key, html, body: state.body };
  }

  function markPublishedSummaryOutdated() {
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { body: string };
    const start = '<!-- takt:pr-summary:start -->';
    expect(state.body).toContain(start);
    state.body = state.body.replace(start, `${start}\nOutdated published result`);
    writeFileSync(statePath, JSON.stringify(state));
  }

  it.each(['automatic', 'pipeline'] as const)('publishes the whole diff and reuses one summary through %s PR publication', async (entry) => {
    const url = summaryFixture(false);
    await advanceBranch(project, 'earlier-result.txt');
    const head = await advanceBranch(project, 'latest-result.txt');
    git(project, 'push', remotes.source!, 'HEAD:refs/heads/feature/pr');
    async function publishResult() {
      if (entry === 'pipeline') {
        expect(await publish('pipeline')).toBe(0);
        return;
      }
      vi.mocked(autoCommitAndPush).mockResolvedValue({ success: true, commitHash: head, publishedHead: head, message: 'Committed' });
      const result = await postExecutionFlow({ projectCwd: project, execCwd: project, task: 'Publish development',
        branch: 'feature/pr', baseBranch: 'main', shouldCreatePr: true, draftPr: false, outputMode: 'silent',
        summaryRun: { task: 'Publish development' } });
      expect(result).toEqual({ prUrl: url });
    }

    await publishResult();
    const first = await readSummaryArtifact(head, ['earlier-result.txt', 'latest-result.txt']);
    expect(first.html).toContain('No test result evidence recorded');
    if (entry === 'automatic') {
      await publishResult();
      expect((await readSummaryArtifact(head, ['earlier-result.txt', 'latest-result.txt'])).key).toBe(first.key);
    }
    expect(requests().filter((args) => args[0] === 'pr' && args[1] === 'create')).toHaveLength(1);
    expect(requests().filter((args) => args[0] === 'pr' && args[1] === 'edit').every((args) => args[2] === url)).toBe(true);
  });

  it('creates no summary when pipeline PR creation fails', async () => {
    summaryFixture(false);
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...state, rejectCreate: true }));

    expect(await publish('pipeline')).not.toBe(0);
    expect(requests().filter((args) => args[0] === 'pr' && args[1] === 'create')).toHaveLength(1);
    expect(existsSync(join(project, '.takt', 'summaries'))).toBe(false);
    expect(requests().some((args) => args[0] === 'pr' && args[1] === 'edit')).toBe(false);
  });

  it.each([true, false])('selects the source of a PR review task summary when the saved goal matches=%s', async (matches) => {
    const url = summaryFixture(false);
    const remote = remotes.source!;
    const oldHead = await advanceBranch(project, 'review-original.txt');
    git(project, 'push', remote, 'HEAD:refs/heads/feature/pr');
    expect(await publish('pipeline')).toBe(0);
    const criterion = 'The goal result is visible';
    const integratedEvidence = 'Verified the integrated goal result';
    const goal = await new GoalStore(project).create({ ...goalRecord(), acceptanceCriteria: [criterion], branch: 'feature/pr',
      pullRequest: matches ? { url, number: 123 } : { url: url.replace('/123', '/124'), number: 124 } });
    const runner = new TaskRunner(project);
    const queued = runner.addTask('Verify the goal result', { workflow: 'default', worktree: false, goal_id: goal.id,
      goal_purpose: 'Verify the goal result' });
    const claimed = runner.claimTask(queued.name, 'builtin');
    if (claimed.kind !== 'claimed') throw new Error('Expected a claimed goal task');
    const task = runner.updateRunningTaskExecution(queued.name, { runSlug: 'integrated-review', branch: goal.branch });
    const time = new Date().toISOString();
    runner.completeTask({ task, success: true, branch: goal.branch,
      completion: { success: true, interrupted: false, branch: goal.branch, sha: oldHead },
      response: '', executionLog: [], startedAt: time, completedAt: time });
    const writeReport = (runSlug: string, requirement: string, evidence: string) => {
      const runDirectory = join(project, '.takt', 'runs', runSlug);
      const reportDirectory = join(runDirectory, 'reports');
      mkdirSync(reportDirectory, { recursive: true });
      writeFileSync(join(reportDirectory, 'summary.md'), `## 要件充足\n- ${requirement}：充足。${evidence}\n`);
      return { runDirectory, reportDirectory, task: requirement };
    };
    writeReport('integrated-review', criterion, integratedEvidence);
    const reviewEvidence = 'Verified the current review task';
    const summaryRun = writeReport('current-review', 'The review change is verified', reviewEvidence);
    const head = await advanceBranch(project, 'review-updated.txt');
    const pushUrl = git(project, 'remote', 'get-url', '--push', 'origin');
    vi.spyOn(GitHubProvider.prototype, 'fetchPrDetails').mockResolvedValue({ number: 123, prUrl: url, headSha: oldHead,
      headBranch: 'feature/pr', baseBranch: 'main', sameRepository: true, headRepositoryUrl: pushUrl, headRepositoryPushUrls: [pushUrl] });
    vi.mocked(autoCommitAndPush).mockResolvedValueOnce({ success: true, publishedHead: head, message: 'Committed' });
    vi.mocked(pushBranch).mockImplementationOnce(() => { git(project, 'push', remote, 'HEAD:refs/heads/feature/pr'); });
    const result = await postExecutionFlow({ projectCwd: project, execCwd: project, task: summaryRun.task, branch: 'feature/pr',
      shouldCreatePr: false, shouldPublishBranchToOrigin: true, draftPr: false, outputMode: 'silent', summaryRun,
      prContext: { source: 'pr_review', prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', baseBranchSource: 'pull_request' } });

    expect(result).toEqual({});
    const artifact = await readSummaryArtifact(head, ['review-original.txt', 'review-updated.txt']);
    for (const output of [artifact.html, artifact.body]) {
      expect(output).toContain(matches ? integratedEvidence : reviewEvidence);
      expect(output).not.toContain(matches ? reviewEvidence : integratedEvidence);
    }
  });

  it.each(['same PR', 'different PR'] as const)('handles an automatic origin push when it selects the %s', async (scenario) => {
    const url = summaryFixture(false);
    const remote = remotes.source!;
    const oldHead = await advanceBranch(project, 'automatic-original.txt');
    git(project, 'push', remote, 'HEAD:refs/heads/feature/pr');
    expect(await publish('pipeline')).toBe(0);
    const before = await readSummaryArtifact(oldHead, ['automatic-original.txt']);
    markPublishedSummaryOutdated();
    const head = await advanceBranch(project, 'automatic-update.txt');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    const otherUrl = url.replace('/123', '/124');
    writeFileSync(statePath, JSON.stringify({ ...state, summaryOriginalHead: oldHead, delaySummaryOnce: true,
      ...(scenario === 'different PR' ? { sourceUrl: otherUrl } : {}) }));
    if (scenario === 'different PR') {
      vi.spyOn(GitHubProvider.prototype, 'findExistingPr').mockImplementation(() =>
        git(remote, 'rev-parse', 'refs/heads/feature/pr') === oldHead
          ? { number: 123, url } : { number: 124, url: otherUrl });
    }
    vi.mocked(autoCommitAndPush).mockResolvedValueOnce({ success: true, publishedHead: head, message: 'Committed' });
    vi.mocked(pushBranch).mockImplementationOnce(() => { git(project, 'push', remote, 'HEAD:refs/heads/feature/pr'); });

    const result = await postExecutionFlow({ projectCwd: project, execCwd: project, task: 'Update an existing PR',
      branch: 'feature/pr', shouldCreatePr: true, draftPr: false, outputMode: 'silent',
      summaryRun: { task: 'Update an existing PR' } });

    const selectedUrl = scenario === 'same PR' ? url : otherUrl;
    expect(result).toEqual({ prUrl: selectedUrl });
    expect(git(remote, 'rev-parse', 'refs/heads/feature/pr')).toBe(head);
    expect(requests().filter((args) => args[1] === 'create')).toHaveLength(1);
    expect(requests().some((args) => args[1] === 'comment' && args[2] === (scenario === 'same PR' ? '123' : '124'))).toBe(true);
    if (scenario === 'different PR') {
      const unchanged = await readSummaryArtifact(oldHead, ['automatic-original.txt']);
      expect(unchanged.html).toBe(before.html);
      expect(unchanged.body).toContain('Outdated published result');
    } else {
      const updated = await readSummaryArtifact(head, ['automatic-original.txt', 'automatic-update.txt']);
      expect(updated.key).toBe(before.key);
      expect(updated.body).not.toContain('Outdated published result');
    }
  });

  it.each(['unchanged', 'delayed', 'different PR', 'summary unavailable'] as const)('reuses an existing PR after a manual publication retry with %s', async (scenario) => {
    const url = summaryFixture(false);
    const worktree = join(root, 'manual-clone');
    git(root, 'clone', '--branch', 'feature/pr', remotes.source!, worktree);
    git(project, 'switch', '--create', 'main', 'origin/main');
    await advanceBranch(worktree, 'earlier-manual.txt');
    const originalHead = await advanceBranch(worktree, 'latest-manual.txt');
    const runner = new TaskRunner(project);
    const record = runner.addTask('Publish manual changes', { branch: 'feature/pr', base_branch: 'main',
      worktree_path: worktree, worktree: true });
    const task = runner.claimTask(record.name, 'builtin');
    if (task.kind !== 'claimed') throw new Error('Expected the manual publication fixture to be claimed');
    const now = new Date().toISOString();
    runner.prFailTask({ task: task.task, success: true, response: '', executionLog: [],
      worktreePath: worktree, branch: 'feature/pr', startedAt: now, completedAt: now }, 'Fixture publication previously failed');
    const failed = runner.listAllTaskItems().find(({ name }) => name === record.name)!;
    expect(failed.kind).toBe('pr_failed');

    vi.spyOn(TaskRunner.prototype, 'completePublishedTask').mockImplementationOnce(() => {
      throw new Error('Fixture publication state not saved');
    });
    expect(await createPullRequestForTask(project, failed)).toBe(false);
    const first = await readSummaryArtifact(originalHead, ['earlier-manual.txt', 'latest-manual.txt']);
    const retry = runner.listAllTaskItems().find(({ name }) => name === record.name)!;
    expect(retry.kind).toBe('pr_failed');
    const advanced = scenario !== 'unchanged';
    const head = advanced ? await advanceBranch(worktree, 'retry-result.txt') : originalHead;
    const { source } = remotes;
    const otherUrl = url.replace('/123', '/124');
    if (advanced) {
      markPublishedSummaryOutdated();
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      writeFileSync(statePath, JSON.stringify({ ...state, summaryOriginalHead: originalHead, delaySummaryOnce: true,
        ...(scenario === 'different PR' ? { sourceUrl: otherUrl } : {}) }));
    }
    if (scenario === 'different PR') {
      vi.spyOn(GitHubProvider.prototype, 'findExistingPr').mockImplementation(() =>
        git(root, '--git-dir', source!, 'rev-parse', 'refs/heads/feature/pr') === originalHead
          ? { number: 123, url } : { number: 124, url: otherUrl });
    }
    if (scenario === 'summary unavailable') {
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      writeFileSync(statePath, JSON.stringify({ ...state, rejectSummaryAfterPush: true }));
    }
    expect(await createPullRequestForTask(project, retry)).toBe(true);

    const selectedUrl = scenario === 'different PR' ? otherUrl : url;
    expect(runner.listAllTaskItems().find(({ name }) => name === record.name)).toMatchObject({ kind: 'completed', prUrl: selectedUrl });
    expect(git(root, '--git-dir', source!, 'rev-parse', 'refs/heads/feature/pr')).toBe(head);
    expect(requests().filter((args) => args[0] === 'pr' && args[1] === 'create')).toHaveLength(1);
    if (scenario === 'different PR' || scenario === 'summary unavailable') {
      expect((await readSummaryArtifact(originalHead, ['latest-manual.txt'])).html).toBe(first.html);
      expect(requests().filter((args) => args[1] === 'edit')).toHaveLength(1);
      if (scenario === 'different PR') {
        expect(requests().filter((args) => args[1] === 'view' && args[2] === otherUrl)).toHaveLength(1);
      }
    } else {
      const files = advanced ? ['earlier-manual.txt', 'latest-manual.txt', 'retry-result.txt'] : ['earlier-manual.txt', 'latest-manual.txt'];
      const updated = await readSummaryArtifact(head, files);
      expect(updated.key).toBe(first.key);
      expect(updated.body).toBe(first.body);
    }
  });

  it.each(['linked', 'standalone'] as const)('updates the same public summary after a delayed %s Caccia push', async (entry) => {
    const url = summaryFixture(entry === 'linked');
    const originalHead = await advanceBranch(project, 'published-result.txt');
    git(project, 'push', remotes.source!, 'HEAD:refs/heads/feature/pr');
    if (entry === 'standalone') {
      expect(await publish('pipeline')).toBe(0);
      scopeSummaryRemoteRewriteToCacciaClone();
    }

    let release!: () => void;
    finishFix = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { fixStarted = resolve; });
    const publishing = entry === 'linked'
      ? publish('pipeline')
      : runCaccia({ entry, prNumber: 123, projectCwd: project,
        settings: resolveCacciaSettings(resolveConfigValue(project, 'caccia')) }).then((result) => result.exitCode);
    let original: Awaited<ReturnType<typeof readSummaryArtifact>>;
    try {
      await Promise.race([started, publishing.then(() => { throw new Error('Publication ended before Caccia'); })]);
      original = await readSummaryArtifact(originalHead, ['published-result.txt']);
      markPublishedSummaryOutdated();
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      writeFileSync(statePath, JSON.stringify({ ...state, originalHead, delayOnce: true,
        summaryOriginalHead: originalHead, delaySummaryOnce: true }));
    } finally {
      release();
      await publishing;
    }
    expect(await publishing).toBe(0);
    const fixedHead = git(root, '--git-dir', remotes.source!, 'rev-parse', 'refs/heads/feature/pr');
    expect(fixedHead).not.toBe(originalHead);
    const updated = await readSummaryArtifact(fixedHead, ['published-result.txt', 'fixed.txt']);
    expect(updated.key).toBe(original.key);
    expect(updated.body).toBe(original.body);
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(state.delayOnce).toBe(false);
    expect(state.delaySummaryOnce).toBe(false);
    expect(state.resolved).toEqual(['thread-source']);
    expect(requests().filter((args) => args[0] === 'pr' && args[1] === 'edit').map((args) => args[2])).toEqual([url, url]);
  });

  it.each(['head in project', 'head only in Caccia', 'non-ancestor', 'candidate in project only', 'missing candidate'] as const)(
    'publishes goal evidence from the Caccia clone with %s', async (scenario) => {
      const url = summaryFixture(false);
      const originalHead = await advanceBranch(project, 'published-result.txt');
      git(project, 'push', remotes.source!, 'HEAD:refs/heads/feature/pr');
      expect(await publish('pipeline')).toBe(0);
      const original = await readSummaryArtifact(originalHead, ['published-result.txt']);
      markPublishedSummaryOutdated();
      scopeSummaryRemoteRewriteToCacciaClone();

      const criterion = 'The published outcome is visible';
      const goal = { ...goalRecord(), objective: 'Refresh the goal result', acceptanceCriteria: [criterion],
        branch: 'feature/pr', pullRequest: { url, number: 123 } };
      await new GoalStore(project).create(goal);
      let candidate = originalHead;
      if (scenario === 'non-ancestor' || scenario === 'candidate in project only') {
        const base = 'refs/remotes/origin/main';
        candidate = git(project, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', 'Unmerged task');
        if (scenario === 'non-ancestor') {
          git(project, 'update-ref', 'refs/heads/unmerged-task', candidate);
        }
      }
      if (scenario === 'missing candidate') candidate = 'c'.repeat(40);
      const runner = new TaskRunner(project);
      const queued = runner.addTask('Record verification', { workflow: 'default', worktree: false,
        goal_id: goal.id, goal_purpose: 'Verify the result' });
      const claim = runner.claimTask(queued.name, 'builtin');
      if (claim.kind !== 'claimed') throw new Error('Expected a claimed verification task');
      const runSlug = 'goal-evidence';
      const task = runner.updateRunningTaskExecution(queued.name, { runSlug, branch: goal.branch });
      const time = new Date().toISOString();
      runner.completeTask({ task, success: true, branch: goal.branch,
        completion: { success: true, interrupted: false, branch: goal.branch, sha: candidate },
        response: '', executionLog: [], startedAt: time, completedAt: time });
      const reports = join(project, '.takt', 'runs', runSlug, 'reports');
      mkdirSync(reports, { recursive: true });
      const evidence = 'Verified the published outcome';
      writeFileSync(join(reports, 'summary.md'), `## 要件充足\n- ${criterion}：充足。${evidence}\n`);

      let release!: () => void;
      finishFix = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { fixStarted = resolve; });
      const running = runCaccia({ entry: 'standalone', prNumber: 123, projectCwd: project,
        settings: resolveCacciaSettings(resolveConfigValue(project, 'caccia')) });
      try {
        await Promise.race([started, running.then(() => { throw new Error('Caccia stopped before the fix'); })]);
        if (scenario === 'candidate in project only' || scenario === 'missing candidate') {
          expect(() => git(clonePaths[0]!, 'cat-file', '-e', `${candidate}^{commit}`)).toThrow();
        } else {
          expect(git(clonePaths[0]!, 'rev-parse', `${candidate}^{commit}`)).toBe(candidate);
        }
        if (scenario === 'head in project' || scenario === 'candidate in project only') {
          const state = JSON.parse(readFileSync(statePath, 'utf8'));
          writeFileSync(statePath, JSON.stringify({ ...state, mirrorHeadForSummary: scenario === 'head in project',
            candidateToVerify: scenario === 'candidate in project only' ? { sha: candidate, directory: clonePaths[0] } : undefined }));
        }
      } finally {
        release();
        await running;
      }
      expect(await running).toMatchObject({ exitCode: 0 });
      const head = git(root, '--git-dir', remotes.source!, 'rev-parse', 'refs/heads/feature/pr');
      expect(head).not.toBe(originalHead);
      if (scenario === 'head in project') {
        expect(git(project, 'rev-parse', `${head}^{commit}`)).toBe(head);
      } else {
        expect(() => git(project, 'cat-file', '-e', `${head}^{commit}`)).toThrow();
      }
      const artifact = await readSummaryArtifact(head, ['published-result.txt', 'fixed.txt']);
      expect(artifact.key).toBe(original.key);
      expect(artifact.html).toContain(goal.objective);
      const hasIntegratedEvidence = scenario === 'head in project' || scenario === 'head only in Caccia';
      if (hasIntegratedEvidence) {
        for (const content of [artifact.html, artifact.body]) {
          expect(content).toContain(criterion);
          expect(content).toContain(evidence);
        }
      } else {
        const unverified = 'Not verified by the available reports';
        expect(artifact.html).toContain(`<th scope="row">${criterion}</th><td>${unverified}</td>`);
        expect(artifact.body).toContain(`- ${criterion} — ${unverified}`);
        expect(artifact.html).not.toContain(evidence);
        expect(artifact.body).not.toContain(evidence);
      }
      if (scenario === 'missing candidate') {
        expect(artifact.html).toContain('+published PR fix');
        expect(artifact.html).toContain(`Could not verify whether run ${runSlug} was integrated: recorded commit is unavailable`);
        expect(artifact.body).not.toContain(runSlug);
      }
      expect(artifact.body).not.toContain('Outdated published result');
      expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual(['thread-source']);
    },
  );

  it.each(['unexpected head', 'deadline'] as const)('preserves the existing summary when Caccia stops at %s', async (reason) => {
    const url = summaryFixture(false);
    const originalHead = await advanceBranch(project, 'published-result.txt');
    git(project, 'push', remotes.source!, 'HEAD:refs/heads/feature/pr');
    expect(await publish('pipeline')).toBe(0);
    const original = await readSummaryArtifact(originalHead, ['published-result.txt']);

    const deadline = reason === 'deadline';
    const reportedHeadAfterFix = deadline ? originalHead : git(project, 'rev-parse', 'HEAD^');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...state, originalHead, delayOnce: true, reportedHeadAfterFix }));

    if (deadline) {
      const fetchHead = githubPr.fetchCacciaPullRequestHeadSha;
      let pollingReads = 0;
      vi.spyOn(githubPr, 'fetchCacciaPullRequestHeadSha').mockImplementation(async (...args) => {
        const head = await fetchHead(...args);
        const deadlineAt = args[3];
        if (deadlineAt !== undefined && ++pollingReads === 2) {
          vi.spyOn(Date, 'now').mockReturnValue(deadlineAt);
        }
        return head;
      });
    } else {
      scopeSummaryRemoteRewriteToCacciaClone();
    }
    const settings = { ...resolveCacciaSettings(resolveConfigValue(project, 'caccia')), enabled: true };
    const execution = deadline
      ? runCaccia({ entry: 'linked', prUrl: url, projectCwd: project, settings, outputMode: 'silent' })
      : runCaccia({ entry: 'standalone', prNumber: 123, projectCwd: project, settings });
    await expect(execution).rejects.toThrow(deadline ? /Timed out waiting/u : /head changed/u);

    expect(git(root, '--git-dir', remotes.source!, 'rev-parse', 'refs/heads/feature/pr')).not.toBe(originalHead);
    expect(await readSummaryArtifact(originalHead, ['published-result.txt'])).toEqual(original);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual([]);
    expect(requests().filter((args) => args[0] === 'pr' && args[1] === 'edit').map((args) => args[2])).toEqual([url]);
  });

  it.each(['immediate', 'missing report', 'delayed', 'different branch', 'third head', 'deadline', 'disabled', 'summary unavailable',
    'detail lookup lag', 'detail lookup third head'] as const)('manually publishes a failed finishing task with %s PR details', async (scenario) => {
    const url = summaryFixture(false);
    const remote = remotes.source!;
    const useDetailApi = scenario === 'detail lookup lag' || scenario === 'detail lookup third head';
    const immediate = scenario === 'immediate' || scenario === 'missing report';
    const originalHead = await advanceBranch(project, 'original-manual-result.txt');
    git(project, 'push', remote, 'HEAD:refs/heads/feature/pr');
    const previousRun = join(project, '.takt', 'runs', 'previous-manual-finish');
    const previousReports = join(previousRun, 'reports');
    mkdirSync(previousReports, { recursive: true });
    writeFileSync(join(previousReports, 'summary.md'), '## 要件充足\n- Older check：未充足。Evidence from the previous run');
    vi.mocked(runWorkflow).mockResolvedValueOnce({ success: true, workflowHasCaccia: false,
      runDirectory: previousRun, reportDirectory: previousReports });
    expect(await publish('pipeline')).toBe(0);
    const original = await readSummaryArtifact(originalHead, ['original-manual-result.txt']);
    expect(original.body).toContain('Evidence from the previous run');
    markPublishedSummaryOutdated();
    const before = await readSummaryArtifact(originalHead, ['original-manual-result.txt']);

    const clone = join(root, 'takt-worktrees', 'manual-finish');
    const identityUrl = useDetailApi ? 'https://github.com/acme/source.git' : `file://${remote}`;
    mkdirSync(join(root, 'takt-worktrees'));
    git(root, 'clone', '--branch', 'feature/pr', remote, clone);
    git(clone, 'remote', 'add', 'base', identityUrl);
    git(clone, 'remote', 'set-url', 'origin', identityUrl);
    if (useDetailApi) git(root, 'config', '--file', join(root, 'gitconfig'), '--unset-all', `url.file://${remote}.insteadOf`);
    const createCloneGit = prCloneGit.createPrCloneGitOperations;
    const pushes: string[] = [];
    vi.spyOn(prCloneGit, 'createPrCloneGitOperations').mockImplementation(async (options) => {
      const gitOperations = await createCloneGit(useDetailApi
        ? { ...options, headRepositoryPushUrls: [`file://${remote}`] } : options);
      const push = gitOperations.operations.push;
      gitOperations.operations.push = async (refspec) => {
        pushes.push(refspec);
        await push(refspec);
      };
      return gitOperations;
    });
    const details = { number: 123, prUrl: url, headBranch: 'feature/pr', baseBranch: 'main', sameRepository: true,
      headRepositoryUrl: identityUrl, headRepositoryPushUrls: [identityUrl] };
    let postPushReads = 0;
    const deadline = new AbortController();
    if (scenario === 'deadline') {
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => ms === 90_000 ? deadline.signal : realTimeout(ms));
    }
    if (!useDetailApi) vi.spyOn(GitHubProvider.prototype, 'fetchPrDetails').mockImplementation(async () => {
      const headSha = git(root, '--git-dir', remote, 'rev-parse', 'refs/heads/feature/pr');
      if (headSha === originalHead) return { ...details, headSha };
      postPushReads += 1;
      if (scenario === 'different branch') return { ...details, headBranch: 'other', headSha: originalHead };
      if (scenario === 'deadline') {
        if (postPushReads === 2) deadline.abort(new DOMException('Timed out waiting for PR head', 'TimeoutError'));
        return { ...details, headSha: originalHead };
      }
      if (!immediate && postPushReads === 1) return { ...details, headSha: originalHead };
      return { ...details, headSha: scenario === 'third head' ? 'b'.repeat(40) : headSha };
    });
    if (scenario === 'disabled') {
      const path = join(project, '.takt', 'config.yaml');
      writeFileSync(path, readFileSync(path, 'utf8') + '\npr_summary:\n  enabled: false\n');
      invalidateAllResolvedConfigCache();
    }
    const runner = new TaskRunner(project);
    const started = runner.startPrMergeTask({ ...details, prNumber: details.number, headSha: originalHead,
      workflow: 'development', method: 'squash', worktreePath: clone, threatCheckMaxDiffBytes: 1_000_000 });
    const runSlug = 'selected-manual-finish';
    const running = runner.updateRunningTaskExecution(started.name, {
      runSlug, worktreePath: clone, branch: 'feature/pr', executionId: started.executionId,
    });
    const currentRun = join(project, '.takt', 'runs', runSlug);
    const taskContext = join(currentRun, 'context', 'task');
    const objective = 'Verify the selected finishing task';
    const evidence = 'Evidence from the selected finishing run';
    mkdirSync(taskContext, { recursive: true });
    writeFileSync(join(taskContext, 'order.md'), objective);
    if (scenario === 'immediate') {
      mkdirSync(join(currentRun, 'reports'), { recursive: true });
      writeFileSync(join(currentRun, 'reports', 'summary.md'), `## 要件充足\n- Check the manual push：充足。${evidence}`);
    }
    const now = new Date().toISOString();
    runner.failTask({ task: running, success: false, response: 'Fixture finishing interrupted', executionLog: [],
      worktreePath: clone, branch: 'feature/pr', startedAt: now, completedAt: now });
    const updatedHead = await advanceBranch(clone, 'manual-finishing-result.txt');
    const failed = runner.listAllTaskItems().find(({ name }) => name === running.name)!;
    expect(failed.runSlug).toBe(runSlug);
    if (useDetailApi) {
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      // The CLI reports the old head once while GraphQL already reports the pushed head.
      writeFileSync(statePath, JSON.stringify({ ...state, detailLagHead: originalHead, initialDetailHead: originalHead,
        detailThirdHead: scenario === 'detail lookup third head' ? 'b'.repeat(40) : undefined }));
    }
    if (scenario === 'delayed') {
      // The summary API can still return the old head after fetchPrDetails has caught up.
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      writeFileSync(statePath, JSON.stringify({ ...state, summaryOriginalHead: originalHead, delaySummaryOnce: true }));
    }
    if (scenario === 'summary unavailable') {
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      writeFileSync(statePath, JSON.stringify({ ...state, summaryOriginalHead: originalHead, rejectSummaryAfterPush: true }));
    }

    const published = await createPullRequestForTask(project, failed);
    expect(git(root, '--git-dir', remote, 'rev-parse', 'refs/heads/feature/pr')).toBe(updatedHead);
    expect(pushes).toEqual([`${updatedHead}:refs/heads/feature/pr`]);
    const confirmed = immediate || scenario === 'delayed' || scenario === 'disabled'
      || scenario === 'summary unavailable' || scenario === 'detail lookup lag';
    expect(published).toBe(confirmed);
    if (useDetailApi) expect(JSON.parse(readFileSync(statePath, 'utf8')).detailLagHead).toBeUndefined();
    else expect(postPushReads).toBe(immediate || scenario === 'different branch' ? 1 : 2);
    if (!confirmed || scenario === 'disabled' || scenario === 'summary unavailable') {
      expect(await readSummaryArtifact(originalHead, ['original-manual-result.txt'])).toEqual(before);
      expect(requests().filter((args) => args[0] === 'pr' && args[1] === 'edit').map((args) => args[2])).toEqual([url]);
      return;
    }
    if (scenario === 'delayed') {
      expect(JSON.parse(readFileSync(statePath, 'utf8')).delaySummaryOnce).toBe(false);
    }
    const updated = await readSummaryArtifact(updatedHead, ['original-manual-result.txt', 'manual-finishing-result.txt']);
    expect(updated.key).toBe(original.key);
    expect(updated.html).toContain(objective);
    if (scenario === 'immediate') {
      expect(updated.html).toContain(`充足 · ${evidence}`);
      expect(updated.body).toContain(`充足 · ${evidence}`);
    } else {
      expect(updated.body).toContain('No acceptance results recorded.');
    }
    expect(updated.html).not.toContain('Evidence from the previous run');
    expect(updated.body).not.toContain('Evidence from the previous run');
    if (scenario === 'immediate') {
      expect(await createPullRequestForTask(project, failed)).toBe(true);
      expect(await readSummaryArtifact(updatedHead, ['original-manual-result.txt', 'manual-finishing-result.txt'])).toEqual(updated);
    }
    expect(requests().filter((args) => args[0] === 'pr' && args[1] === 'edit').map((args) => args[2])).toEqual([url, url]);
  });

  function configureMerge(effect: boolean, autoStart = true) {
    const workflow = join(project, '.takt', 'merge.yaml');
    writeFileSync(workflow, stringify({ name: 'published-merge', initial_step: 'inspect', max_steps: 5,
      steps: [{ name: 'inspect', instruction: 'type: caccia',
        rules: [{ condition: 'when(true)', next: 'review' }] },
      { name: 'review', kind: 'system', system_inputs: [
        { type: 'pr_status', source: 'current_pr', as: 'status' },
        { type: 'pr_context', source: 'current_branch', as: 'pull_request' },
      ], ...(effect ? { effects: [{ type: 'caccia', pr: 123 }] } : {}),
      rules: [...(effect ? [{ condition: 'when(effect.review.caccia.success == false)', next: 'ABORT' }] : []),
        { condition: 'when(true)', next: 'finish' }] },
      { name: 'finish', kind: 'system', effects: [
        { type: 'comment_pr', pr: 123, body: 'Reviewed published PR' },
        { type: 'merge_pr', pr: 123 },
      ], rules: [{ condition: 'when(true)', next: 'COMPLETE' }] }] }));
    writeFileSync(join(project, '.takt', 'config.yaml'), stringify({ vcs_provider: 'github',
      caccia: { enabled: true, wait_timeout_ms: 5000, max_iterations: 1 },
      merge: { auto_start: autoStart, workflow } }));
    invalidateAllResolvedConfigCache();
    setMockScenario([{ status: 'done', content: 'Reviewed' }]);
  }

  const mergeCases = (['create', 'update', 'pipeline'] as const).flatMap((entry) =>
    (['github.com', 'ghe.example.test'] as const).flatMap((host) =>
      [true, false].map((effect) => ({ entry, host, effect }))));
  it.each(mergeCases)('$entry runs the published $host PR with merge effect=$effect', async ({ entry, host, effect }) => {
    const url = configure(host, 'github', 'target', entry === 'update');
    configureMerge(effect);
    const events = vi.spyOn(WorkflowEngine.prototype, 'emit');
    const sourceHead = git(root, '--git-dir', remotes.source!, 'rev-parse', 'refs/heads/feature/pr');
    let release!: () => void;
    const started = new Promise<void>((resolve) => { fixStarted = resolve; });
    finishFix = new Promise<void>((resolve) => { release = resolve; });
    const publishing = publish(entry, host + '/acme/target');
    await Promise.race([started, publishing.then(() => { throw new Error('Publication ended before Caccia fix started'); })]);
    expect(mergeStarts).toHaveLength(effect ? 1 : 0);
    release();
    await publishing;
    expect(mergeStarts, JSON.stringify(requests())).toHaveLength(1);
    expect(clonePaths).toHaveLength(1);
    expect(events.mock.calls.some(([event, step]) => event === 'step:start' && step.name === 'finish')).toBe(true);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual(['thread-target']);
    expect(requests().filter((args) => args[1] === 'view').every((args) => args[2] === url)).toBe(true);
    expect(requests().filter((args) => args[1] === 'merge')).toEqual([
      ['pr', 'merge', url, '--squash', '--delete-branch', '--match-head-commit',
        git(root, '--git-dir', remotes.target!, 'rev-parse', 'refs/heads/feature/pr')],
    ]);
    expect(requests().some((args) => args[1] === 'comment' && args[2] === url && args.includes('Reviewed published PR'))).toBe(true);
    for (const args of requests().filter((args) => args[0] === 'api')) expect(args.slice(-2)).toEqual(['--hostname', host]);
    expect(git(root, '--git-dir', remotes.source!, 'rev-parse', 'refs/heads/feature/pr')).toBe(sourceHead);
    expect(git(root, '--git-dir', remotes.target!, 'show', 'refs/heads/feature/pr:fixed.txt')).toBe('published PR fix');
    const saved = new TaskRunner(project).listAllTaskItems().find((task) => task.data?.merge_task);
    expect(saved).toMatchObject({ kind: 'completed', prUrl: url });
  });

  it('keeps post-PR Caccia when automatic merge is disabled despite the selected effect', async () => {
    configure('ghe.example.test', 'github', 'target');
    configureMerge(true, false);
    await publish('pipeline', 'ghe.example.test/acme/target');
    expect(mergeStarts).toEqual([]);
    expect(clonePaths).toHaveLength(1);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual(['thread-target']);
  });

  it.each(['failTarget', 'mismatch', 'effectMismatch'] as const)('stops the automatic merge target after %s', async (failure) => {
    const url = configure('ghe.example.test', 'github', 'target');
    configureMerge(true);
    const before = Object.fromEntries(Object.entries(remotes).map(([name, path]) =>
      [name, git(root, '--git-dir', path, 'rev-parse', 'refs/heads/feature/pr')]));
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...state, [failure]: true }));
    await publish('pipeline', 'ghe.example.test/acme/target');
    expect(clonePaths).toEqual([]);
    expect(mergeStarts).toHaveLength(failure === 'effectMismatch' ? 1 : 0);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual([]);
    expect(requests().filter((args) => args[1] === 'merge')).toEqual([]);
    expect(requests().filter((args) => args[1] === 'view').every((args) => args[2] === url)).toBe(true);
    for (const [name, path] of Object.entries(remotes)) {
      expect(git(root, '--git-dir', path, 'rev-parse', 'refs/heads/feature/pr')).toBe(before[name]);
    }
  });

  it.each([false, true])('restores the saved published target and rejects a mismatched response=%s', async (mismatch) => {
    const url = configure('ghe.example.test', 'github', 'target');
    configureMerge(true);
    const initialState = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...initialState, failStatusOnce: true }));
    await publish('pipeline', 'ghe.example.test/acme/target');
    const runner = new TaskRunner(project);
    const failed = runner.listFailedTasks()[0]!;
    expect(failed.prUrl).toBe(url);
    expect(readFileSync(join(project, '.takt', 'tasks.yaml'), 'utf8')).toContain(url);
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...state, mismatch }));
    runner.requeueTask(failed.name, ['failed']);
    const restoredRunner = new TaskRunner(project);
    const restored = restoredRunner.claimNextTasks(1)[0]!;
    expect(restored.prUrl).toBe(url);
    mergeStarts = [];
    setMockScenario([{ status: 'done', content: 'Reviewed' }]);
    const resumed = executePersistedPrMergeTask(restored, restoredRunner, project);
    if (mismatch) {
      await expect(resumed).rejects.toThrow('different pull request');
      expect(mergeStarts).toEqual([]);
      expect(clonePaths).toEqual([]);
      expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual([]);
    } else {
      const result = await resumed;
      expect(result, JSON.stringify(await vi.mocked(runWorkflowExecution).mock.results.at(-1)?.value)).toMatchObject({ success: true, merged: true, outcome: 'merged' });
      expect(mergeStarts).toHaveLength(1);
      expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual(['thread-target']);
    }
  });

  const gitlabCases = (['create', 'update', 'pipeline'] as const).flatMap((entry) =>
    [true, false].map((enabled) => ({ entry, enabled })));
  it.each(gitlabCases)('$entry preserves a published GitLab MR with Caccia enabled=$enabled', async ({ entry, enabled }) => {
    const url = configure('gitlab.com', 'gitlab', 'target', entry === 'update', undefined, enabled);
    const screen: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { screen.push(args.join(' ')); });
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { screen.push(args.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { screen.push(args.join(' ')); });

    expect(await publish(entry, undefined, 'terminal')).toEqual(entry === 'pipeline' ? 0 : { prUrl: url });

    expect(runWorkflowExecution).not.toHaveBeenCalled();
    expect(clonePaths).toEqual([]);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual([]);
    const calls = requests();
    expect(calls.filter((args) => args[0] === 'pr' || args[0] === 'api')).toEqual([]);
    expect(calls.filter((args) => args[0] === 'mr' && args[1] === (entry === 'update' ? 'note' : 'create'))).toHaveLength(1);
    const skipped = getLabel('caccia.skipped', 'en', { reason: 'GitHub is not the configured or detected provider' });
    expect(screen.map(stripAnsi).filter((line) => line.includes(skipped))).toHaveLength(enabled ? 1 : 0);
  });

  it('preserves the published MR result when the GitHub provider rejects its URL', async () => {
    configure('gitlab.com', 'github', 'target', true);
    const prUrl = 'https://gitlab.com/acme/target/-/merge_requests/123';
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...state, url: prUrl }));

    expect(await publish('update')).toEqual({ prUrl });

    expect(runWorkflowExecution).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual([]);
    expect(requests().filter((args) => args[1] === 'comment')).toHaveLength(1);
    expect(requests().filter((args) => args[1] === 'view' || args[0] === 'api')).toEqual([]);
  });

  it.each(['target', 'source'])('keeps the published %s PR identity through fetch, push and Resolve', async (repo) => {
    const url = configure('github.com', 'github', repo);
    const before = Object.fromEntries(Object.entries(remotes).map(([name, path]) => [name, git(root, '--git-dir', path, 'rev-parse', 'refs/heads/feature/pr')]));
    expect(await publish('pipeline', 'acme/' + repo)).toBe(0);
    expect(runWorkflowExecution).toHaveBeenCalledOnce();
    expect(git(root, '--git-dir', remotes[repo]!, 'show', 'refs/heads/feature/pr:fixed.txt')).toBe('published PR fix');
    const other = repo === 'target' ? 'source' : 'target';
    expect(git(root, '--git-dir', remotes[other]!, 'rev-parse', 'refs/heads/feature/pr')).toBe(before[other]);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual(['thread-' + repo]);
    const calls = requests();
    expect(calls.find((args) => args[1] === 'create')).toContain('acme/' + repo);
    for (const args of calls.filter((args) => args[0] === 'pr' && args[1] === 'view')) expect(args[2]).toBe(url);
    for (const args of calls.filter((args) => args.includes('graphql') && args.some((arg) => arg.startsWith('repo=')))) expect(args).toContain('repo=' + repo);
    expect(calls.some((args) => args[1]?.startsWith('repos/acme/' + repo + '/commits/'))).toBe(true);
  });

  it.each(['failTarget', 'mismatch'] as const)('does not fall back to the source PR after %s', async (failure) => {
    const url = configure('github.com', 'github', 'target', false, failure);
    const before = git(root, '--git-dir', remotes.source!, 'rev-parse', 'refs/heads/feature/pr');
    expect(await publish('pipeline', 'acme/target')).toBe(0);
    expect(runWorkflowExecution).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual([]);
    expect(git(root, '--git-dir', remotes.source!, 'rev-parse', 'refs/heads/feature/pr')).toBe(before);
    const viewedTargets = new Set(requests().filter((args) => args[1] === 'view').map((args) => args[2]));
    expect(viewedTargets).toEqual(new Set([url]));
  });

  it.each(['target', 'source'])('requests the rate-limited review on the published %s PR before fixing its head', async (repo) => {
    const url = configure('github.com', 'github', repo);
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    writeFileSync(statePath, JSON.stringify({ ...state, rateLimited: true }));
    expect(await publish('pipeline', 'acme/' + repo)).toBe(0);
    expect(runWorkflowExecution).toHaveBeenCalledOnce();
    expect(requests().filter((args) => args[1] === 'comment')).toEqual([
      ['pr', 'comment', url, '--body', '@coderabbitai review'],
    ]);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).resolved).toEqual(['thread-' + repo]);
  });
});
