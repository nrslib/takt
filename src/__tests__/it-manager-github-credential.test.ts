import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { withGithubAccount } from '../infra/github/account.js';
import { buildSafeGitEnvironment } from '../infra/task/git-environment.js';
import { buildChildProcessEnv } from '../shared/utils/child-process-env.js';
import { prepareRuntimeEnvironment } from '../core/runtime/runtime-environment.js';
import { connectTestManagerMcp } from './helpers/manager-mcp.js';
import { registerFixtureGoal } from './helpers/registered-goal.js';
import { GoalStore } from '../infra/goals/store.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { conversationId } from '../infra/conversations/identity.js';
import { goalId } from './helpers/goal-fixtures.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { initGitProvider } from '../infra/git/index.js';
import { withManagerGithubAccount } from '../features/manager/githubAccount.js';
import { runCommandQualityGate } from '../core/workflow/quality-gates/commandGateRunner.js';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-manager-gh-credential-')));
  const bin = join(root, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'token') {
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) process.exit(90);
  if (args.at(-1) === 'missing') { process.stderr.write('untrusted-fixture-diagnostic'); process.exit(1); }
  process.stdout.write('fixture-' + args.at(-1) + '-value');
} else if (args[0] === 'auth' && args[1] === 'git-credential' && args[2] === 'get') {
  process.stdout.write('username=x-access-token\\npassword=' + process.env.GH_TOKEN + '\\n\\n');
} else if (args[0] === 'auth' && args[1] === 'status') {
  if (process.env.GH_TOKEN !== 'fixture-account-a-value') process.exit(92);
} else if (args[0] === 'pr' && args[1] === 'list') process.stdout.write('[]');
else if (args[0] === 'pr' && args[1] === 'create') {
  if (process.env.GH_TOKEN !== 'fixture-account-a-value') process.exit(93);
  process.stdout.write('https://github.com/owner/repo/pull/9');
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

it.each([false, true])('uses the assigned account at the HTTP goal publication boundary (unavailable: %s)', async (unavailable) => {
  const git = (args: string[], input?: string) => execFileSync('git', args, { cwd: root, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const tree = git(['mktree'], '');
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test'];
  const initial = git([...author, 'commit-tree', tree, '-m', 'Initial']);
  git(['update-ref', 'refs/heads/main', initial]);
  mkdirSync(join(root, '.takt'));
  writeFileSync(join(root, '.takt', 'config.yaml'), 'provider: mock\nvcs_provider: github\nbranch_name_strategy: romaji\nmanager:\n  main_merge: approve\n  auto_run: false\n');
  const remote = join(root, '.takt', 'origin.git'); git(['init', '--bare', '--quiet', remote]);
  git(['remote', 'add', 'origin', remote]); git(['push', 'origin', 'main']);
  const goal = await registerFixtureGoal(root);
  const blob = git(['hash-object', '-w', '--stdin'], 'Result\n');
  const changedTree = git(['mktree'], `100644 blob ${blob}\tresult.txt\n`);
  const sha = git([...author, 'commit-tree', changedTree, '-p', initial, '-m', 'Result']);
  git(['update-ref', `refs/heads/${goal.branch}`, sha]);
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
