import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getLabel } from '../shared/i18n/index.js';
import { expect, it, vi } from 'vitest';
import type { KnownBlock } from '@slack/types';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { readDaemonOwner } from '../infra/daemon/owner.js';
import { isConversationIpcReady } from '../features/daemon/conversationReadiness.js';
import { parseSlackGoalProposal, SLACK_GOAL_APPROVE } from '../features/manager/slackGoalProposal.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { GoalStore } from '../infra/goals/store.js';
import type { SlackThread } from '../infra/slack/client.js';
import { conversationRecord } from './helpers/conversation-fixtures.js';
import { captureOwnedChild, terminateOwnedProcess } from './helpers/owned-process.js';

it.each((['director', 'manager'] as const).flatMap((agent) =>
  (['connected', 'failed', 'stopped'] as const).map((outcome) => ({ agent, outcome }))))(
  'serves IPC while $agent Slack is pending and then $outcome', async ({ agent, outcome }) => {
    const directory = process.env.TAKT_CONFIG_DIR!;
    const repository = join(directory, 'repository');
    mkdirSync(join(repository, '.takt'), { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repository, stdio: 'pipe' });
    const slack = '  slack:\n    channel_id: C0123\n    allowed_user_ids: [U0AAA]\n';
    writeFileSync(join(repository, '.takt', 'config.yaml'), `provider: mock\nlanguage: en\n${agent === 'manager' ? 'manager:\n  slack:\n    channel_id: C0123\n' : ''}`);
    writeFileSync(join(directory, 'config.yaml'), `provider: mock\nlanguage: en\n${agent === 'director' ? `director:\n${slack}` : 'manager:\n  slack:\n    allowed_user_ids: [U0AAA]\n'}`);
    await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
    const moduleUrl = (path: string) => pathToFileURL(join(process.cwd(), 'dist', path)).href;
    const { ensureDaemon } = await import(moduleUrl('features/daemon/lifecycle.js')) as typeof import('../features/daemon/lifecycle.js');
    const fakeClient = `export function createSlackClient() {
      let release, receive;
      return {
        async start() {
          process.stdout.write('slack-pending\\n');
          await new Promise((resolve, reject) => {
            release = resolve;
            receive = () => {
              receive = undefined;
              process.stdin.pause();
              if (${JSON.stringify(outcome)} === 'failed') {
                process.stdout.write('slack-failed\\n');
                reject(new Error('Fake connection failure'));
              } else { process.stdout.write('slack-connected\\n'); resolve(); }
            };
            process.stdin.once('data', receive);
            process.stdin.resume();
          });
        },
        async postThreadMessage() { throw new Error('Unexpected reply'); },
        async updateMessage() { throw new Error('Unexpected inquiry update'); },
        async postMessage() { throw new Error('Unexpected notification'); },
        async openModal() { throw new Error('Unexpected modal'); },
        stopAccepting() {},
        async close() {
          if (receive !== undefined) process.stdin.off('data', receive);
          process.stdin.pause();
          release?.();
          process.stdout.write('slack-closed\\n');
        }
      };
    }`;
    const script = `import { registerHooks } from 'node:module';
      registerHooks({ load(url, context, next) {
        if (url === ${JSON.stringify(moduleUrl('infra/slack/client.js'))}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(fakeClient)} };
        return next(url, context);
      } });
      const { runDaemon } = await import(${JSON.stringify(moduleUrl('features/daemon/runDaemon.js'))});
      await runDaemon();
      process.stdout.write('finished\\n');`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: repository, env: { ...process.env, TAKT_SLACK_APP_TOKEN: 'xapp-test-1', TAKT_SLACK_BOT_TOKEN: 'xoxb-test-2' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const owned = await captureOwnedChild(child);
    try {
      await vi.waitFor(() => expect(stdout, stderr).toContain('slack-pending\n'), { timeout: 5_000 });
      const owner = (await readDaemonOwner(directory))!;
      expect(owner.pid).toBe(child.pid);
      // 所有者登録前の ensureDaemon は、このテストと無関係な追加起動を発生させる。
      await ensureDaemon();
      expect(child.exitCode, stderr).toBeNull();
      expect((await readDaemonOwner(directory))?.pid).toBe(owner.pid);
      expect(await isConversationIpcReady(directory, owner)).toBe(true);
      expect(stdout).not.toContain('slack-connected\n');
      expect(stdout).not.toContain('slack-closed\n');
      if (outcome === 'stopped') child.kill('SIGTERM');
      else {
        child.stdin.end('finish\n');
        await vi.waitFor(() => expect(stdout, stderr).toContain(`slack-${outcome}\n`), { timeout: 5_000 });
        expect(await isConversationIpcReady(directory, owner)).toBe(true);
        child.kill('SIGTERM');
      }
      await vi.waitFor(() => expect(child.exitCode, `${stdout}\n${stderr}`).toBe(0), { timeout: 15_000 });
      expect(stdout).toContain('finished\n');
      expect(stdout).toContain('slack-closed\n');
      expect((await readDaemonOwner(directory))).toBeUndefined();
      expect(await isConversationIpcReady(directory, owner)).toBe(false);
    } finally {
      if (owned !== undefined) await terminateOwnedProcess(owned, () => child.exitCode !== null || child.signalCode !== null);
    }
  },
);

it.each(['manager', 'director'] as const)('keeps Slack credentials out of %s provider children, replies, conversation storage and daemon logs', async (agent) => {
  const directory = process.env.TAKT_CONFIG_DIR!;
  const repository = join(directory, 'repository');
  mkdirSync(join(repository, '.takt'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repository, stdio: 'pipe' });
  const slackConfig = '  slack:\n    channel_id: C0123\n    allowed_user_ids: [U0AAA]\n';
  writeFileSync(join(repository, '.takt', 'config.yaml'), `provider: mock\nlanguage: ja\n${agent === 'manager' ? 'manager:\n  slack:\n    channel_id: C0123\n' : ''}`);
  writeFileSync(join(directory, 'config.yaml'), `provider: mock\nlanguage: ja\n${agent === 'director' ? `director:\n${slackConfig}` : 'manager:\n  slack:\n    allowed_user_ids: [U0AAA]\n'}`);
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  const moduleUrl = (path: string) => pathToFileURL(join(process.cwd(), 'dist', path)).href;
  const probe = `const keys = ['TAKT_SLACK_APP_TOKEN', 'TAKT_SLACK_BOT_TOKEN'];
    process.stdout.write(JSON.stringify({ credentials: keys.map(key => ({ key, present: Object.hasOwn(process.env, key),
      encoded: process.env[key] === undefined ? null : Buffer.from(process.env[key]).toString('base64') })),
      canary: process.env.PROVIDER_CANARY }));`;
  const fakePlan = `import { execFileSync } from 'node:child_process';
    export function ${agent === 'manager' ? 'createManagerConversationPlan' : 'createDirectorConversationPlan'}() { return {
      cwd: ${JSON.stringify(directory)}, systemPrompt: 'environment probe',
      ctx: { providerType: 'mock', lang: 'ja', provider: { setup() { return { async call() {
        const message = execFileSync(process.execPath, ['-e', ${JSON.stringify(probe)}], { encoding: 'utf8' });
        return { persona: ${JSON.stringify(agent)}, status: 'done', content: message, timestamp: new Date(),
          structuredOutput: { message, summary: null${agent === 'director' ? ', proposalAction: null' : ''} }, sessionId: 'probe-session' };
      } }; } } }, strategy: { systemPrompt: 'environment probe' }
    }; }`;
  const posted = join(directory, 'posts.jsonl');
  const fakeClient = `import { appendFileSync } from 'node:fs';
    export function createSlackClient(tokens) {
      if (tokens.appToken !== 'xapp-test-1' || tokens.botToken !== 'xoxb-test-2') throw new Error('Wrong Slack credentials');
      return {
        async start(receive) {
          setImmediate(() => void receive({ type: 'events_api', body: { team_id: 'T1', event: {
            type: 'message', channel: 'C0123', user: 'U0AAA', text: '子プロセスの環境を確認', ts: '1700000000.000001'
          } } }));
        },
        async postThreadMessage(thread, text) {
          appendFileSync(${JSON.stringify(posted)}, JSON.stringify({ thread, text }) + '\\n');
          process.stdout.write('reply-sent\\n');
          return { kind: 'delivered' };
        },
        async postMessage(channelId, text) {
          appendFileSync(${JSON.stringify(posted)}, JSON.stringify({ channelId, text }) + '\\n');
          process.stdout.write('reply-sent\\n');
          return { kind: 'delivered', parentTs: 'posted' };
        }, async updateMessage() { throw new Error('Unexpected inquiry update'); }, stopAccepting() {}, async close() {}
      };
    }`;
  const preloadDirectory = mkdtempSync(join(tmpdir(), 'takt-slack-probe-'));
  const preload = join(preloadDirectory, 'hooks.mjs');
  writeFileSync(preload, `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      if (url === ${JSON.stringify(moduleUrl('infra/slack/client.js'))}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(fakeClient)} };
      if (url === ${JSON.stringify(moduleUrl(`features/${agent}/conversationPlan.js`))}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(fakePlan)} };
      return next(url, context);
    } });
    `, { mode: 0o600 });
  const script = `const { runDaemon } = await import(${JSON.stringify(moduleUrl('features/daemon/runDaemon.js'))});
    await runDaemon();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repository, env: { ...process.env, TAKT_SLACK_APP_TOKEN: 'xapp-test-1', TAKT_SLACK_BOT_TOKEN: 'xoxb-test-2', PROVIDER_CANARY: 'kept',
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const owner = await captureOwnedChild(child);
  const heading = getLabel('director.slackStatuses.result', 'ja') + '\n\n';
  const hint = '\n\n' + getLabel('director.slackProposalHint', 'ja');
  const replyBody = (text: string): string => agent === 'director' && text.startsWith(heading) && text.endsWith(hint)
    ? text.slice(heading.length, -hint.length) : text;
  try {
    await vi.waitFor(() => {
      const replies = existsSync(posted) ? readFileSync(posted, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { text: string }) : [];
      expect(replies.some(({ text }) => replyBody(text).startsWith('{')), stderr).toBe(true);
    }, { timeout: 30_000 });
    child.kill('SIGTERM');
    await vi.waitFor(() => expect(child.exitCode, stderr).toBe(0), { timeout: 15_000 });
    const posts = readFileSync(posted, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as {
      thread?: { channelId: string; parentTs: string }; channelId?: string; text: string;
    });
    expect(posts).toHaveLength(2);
    expect(posts[0]!.thread).toMatchObject({ channelId: 'C0123', parentTs: '1700000000.000001' });
    if (agent === 'director') {
      expect(posts[0]!.text.split('\n')[0]).toBe(getLabel('director.slackStatuses.accepted', 'ja'));
      expect(posts[1]!.text.startsWith(heading)).toBe(true);
      expect(posts[1]!.channelId).toBe('C0123');
      expect(posts[1]!.thread).toBeUndefined();
    } else {
      expect(posts[0]!.text).toBe('受け付けて保存しました。');
      expect(posts[1]!.thread).toMatchObject({ channelId: 'C0123', parentTs: '1700000000.000001' });
    }
    expect(JSON.parse(replyBody(posts[1]!.text))).toEqual({
      credentials: ['TAKT_SLACK_APP_TOKEN', 'TAKT_SLACK_BOT_TOKEN'].map((key) => ({ key, present: false, encoded: null })), canary: 'kept',
    });
    const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    expect(files.some(({ parentPath, name }) => parentPath.endsWith('/daemon-logs') && name.endsWith('.json'))).toBe(true);
    expect(files.some(({ name }) => name.startsWith(`${agent}-`) && name.endsWith('.json'))).toBe(true);
    const outputs = [stdout, stderr, ...files.map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))];
    for (const output of outputs) for (const token of ['xapp-test-1', 'xoxb-test-2']) {
      expect(output).not.toContain(token);
      expect(output).not.toContain(Buffer.from(token).toString('base64'));
    }
  } finally {
    try { if (owner !== undefined) await terminateOwnedProcess(owner, () => child.exitCode !== null || child.signalCode !== null); }
    finally { rmSync(preloadDirectory, { recursive: true, force: true }); }
  }
});

it('saves a Manager batch from a Slack thread and posts approvals for the new proposals', async () => {
  const directory = process.env.TAKT_CONFIG_DIR!;
  const repositoryPath = join(directory, 'manager-repository');
  mkdirSync(join(repositoryPath, '.takt'), { recursive: true });
  const repository = realpathSync(repositoryPath);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repository, stdio: 'pipe' });
  const thread = { channelId: 'C0123', parentTs: '1700000000.000001' };
  writeFileSync(join(repository, '.takt', 'config.yaml'), `provider: mock\nlanguage: en\nmanager:\n  slack:\n    channel_id: ${thread.channelId}\n`);
  writeFileSync(join(directory, 'config.yaml'), 'provider: mock\nlanguage: en\nmanager:\n  auto_run: false\n  slack:\n    allowed_user_ids: [U0AAA]\n');
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });

  const existing = conversationRecord(repository);
  const store = new ConversationStateStore(directory);
  await store.create(existing);
  const summaries = ['Export scheduled reports', 'Search archived reports'].map((objective) => ({
    objective, acceptanceCriteria: ['The report is available'], compatibility: 'Not applicable', outOfScope: [], constraints: [],
  }));
  const scenario = join(directory, 'batch-scenario.json');
  writeFileSync(scenario, JSON.stringify([{ persona: 'manager', content: '', structured_output: {
    message: 'Two proposals are ready.', summary: summaries, proposalAction: { kind: 'create_batch' },
  } }]));
  const requests = join(directory, 'batch-requests.jsonl');
  const posts = join(directory, 'batch-posts.jsonl');
  writeFileSync(posts, '');
  const event = { type: 'events_api', body: { team_id: 'T1', event: {
    type: 'message', channel: thread.channelId, user: 'U0AAA', text: 'make-goals',
    ts: '1700000000.000002', thread_ts: thread.parentTs,
  } } };
  const fakeClient = `import { appendFileSync } from 'node:fs';
    export function createSlackClient() { return {
      async start(receive) { await receive(${JSON.stringify(event)}); },
      async postThreadMessage({ channelId, parentTs }, _text, blocks) {
        appendFileSync(${JSON.stringify(posts)}, JSON.stringify({ thread: { channelId, parentTs }, blocks }) + '\\n');
        return { kind: 'delivered' };
      },
      stopAccepting() {}, async close() {},
    }; }`;
  const slackUrl = pathToFileURL(join(process.cwd(), 'dist/infra/slack/client.js')).href;
  const mockProviderUrl = pathToFileURL(join(process.cwd(), 'dist/infra/providers/mock.js')).href;
  const daemonUrl = pathToFileURL(join(process.cwd(), 'dist/features/daemon/runDaemon.js')).href;
  const preload = join(directory, 'batch-test-hooks.mjs');
  // daemon が起動するターン実行プロセスでも、モデル入力の作成モードだけを観測する。
  writeFileSync(preload, `import { registerHooks } from 'node:module';
    import { appendFileSync } from 'node:fs';
    import { MockProvider } from ${JSON.stringify(mockProviderUrl)};
    const setup = MockProvider.prototype.setup;
    MockProvider.prototype.setup = function(config) {
      const agent = setup.call(this, config);
      if (config.name !== 'manager') return agent;
      return { ...agent, call(prompt, options) {
        const line = prompt.split('\\n').findLast((value) => value.startsWith('{"speaker":'));
        const { requestProposal, requestProposalBatch, goalProposalRequest } = JSON.parse(line);
        appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ requestProposal, requestProposalBatch, goalProposalRequest }) + '\\n');
        return agent.call(prompt, options);
      } };
    };
    registerHooks({ load(url, context, next) {
      if (url === ${JSON.stringify(slackUrl)}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(fakeClient)} };
      return next(url, context);
    } });
  `, { mode: 0o600 });
  const script = `const { runDaemon } = await import(${JSON.stringify(daemonUrl)}); await runDaemon();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repository, env: { ...process.env, TAKT_SLACK_APP_TOKEN: 'xapp-test-1', TAKT_SLACK_BOT_TOKEN: 'xoxb-test-2',
      TAKT_MOCK_SCENARIO: scenario, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.resume();
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const owner = await captureOwnedChild(child);
  try {
    await vi.waitFor(async () => {
      expect(child.exitCode, stderr).toBeNull();
      const saved = (await store.read(existing.id))?.record;
      expect(saved).toMatchObject({ assignment: existing.assignment, approvals: [], running: null });
      expect(saved?.proposals, stderr).toEqual([
        ...existing.proposals,
        ...summaries.map((summary) => expect.objectContaining({ repositoryDirectory: repository, summary })),
      ]);
      expect(new Set(saved?.proposals.map(({ proposalId }) => proposalId)).size).toBe(3);
      const delivered = readFileSync(posts, 'utf8').trim().split('\n').filter(Boolean)
        .map((line) => JSON.parse(line) as { thread: SlackThread; blocks?: KnownBlock[] });
      const approvals = delivered.flatMap(({ thread, blocks }) => (blocks ?? []).flatMap((block) =>
        block.type === 'actions' ? block.elements.flatMap((element) =>
          element.type === 'button' && element.action_id === SLACK_GOAL_APPROVE && element.value !== undefined
            ? [{ thread, reference: parseSlackGoalProposal(element.value) }] : []) : []));
      expect(approvals).toEqual(saved?.proposals.slice(existing.proposals.length).map(({ proposalId, revision }) => ({
        thread, reference: { conversationId: existing.id, proposalId, revision },
      })));
    }, { timeout: 30000 });
    expect(readFileSync(requests, 'utf8').trim().split('\n').map((line) => JSON.parse(line)))
      .toEqual([{ requestProposal: true, requestProposalBatch: true, goalProposalRequest: { mode: 'batch' } }]);
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
    child.kill('SIGTERM');
    await vi.waitFor(() => expect(child.exitCode, stderr).toBe(0), { timeout: 15000 });
  } finally {
    if (owner !== undefined) await terminateOwnedProcess(owner, () => child.exitCode !== null || child.signalCode !== null);
  }
});

it.each(['enabled', 'no configuration', 'no app token', 'no bot token', 'duplicate channel'] as const)(
  'preserves real daemon lifetime and releases ownership with Slack %s', async (mode) => {
    const directory = process.env.TAKT_CONFIG_DIR!;
    const repository = join(directory, 'repository');
    mkdirSync(join(repository, '.takt'), { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repository, stdio: 'pipe' });
    const config = `provider: mock\nlanguage: ja\n${mode === 'no configuration' ? '' : 'manager:\n  slack:\n    channel_id: C0123\n'}`;
    writeFileSync(join(repository, '.takt', 'config.yaml'), config);
    writeFileSync(join(directory, 'config.yaml'), 'manager:\n  slack:\n    allowed_user_ids: [U0AAA]\n');
    await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
    let second: string | undefined;
    if (mode === 'duplicate channel') {
      second = join(directory, 'second');
      mkdirSync(join(second, '.takt'), { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: second, stdio: 'pipe' });
      writeFileSync(join(second, '.takt', 'config.yaml'), config);
      await registerProject({ globalConfigDirectory: directory, projectDirectory: second, command: 'manager', managerUsed: true });
    }
    const slackUrl = pathToFileURL(join(process.cwd(), 'dist/infra/slack/client.js')).href;
    const daemonUrl = pathToFileURL(join(process.cwd(), 'dist/features/daemon/runDaemon.js')).href;
    // Replace only the network client; owner election, configuration and shutdown remain real.
    const fakeClient = `export function createSlackClient() { return {
      async start() { process.stdout.write('slack-open\\n'); },
      async postThreadMessage() { throw new Error('Unexpected Slack post'); },
      async updateMessage() { throw new Error('Unexpected inquiry update'); },
      stopAccepting() {}, async close() { process.stdout.write('slack-close\\n'); }
    }; }`;
    const script = `import { registerHooks } from 'node:module';
      registerHooks({ load(url, context, next) {
        if (url === ${JSON.stringify(slackUrl)}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(fakeClient)} };
        return next(url, context);
      } });
      const { runDaemon } = await import(${JSON.stringify(daemonUrl)});
      await runDaemon(); process.stdout.write('finished\\n');`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: repository, env: { ...process.env,
        TAKT_SLACK_APP_TOKEN: mode === 'no app token' ? '' : 'xapp-test-1',
        TAKT_SLACK_BOT_TOKEN: mode === 'no bot token' ? '' : 'xoxb-test-2',
      }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const exited = new Promise<number | null>((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
    const owner = await captureOwnedChild(child);
    try {
      let started = await readDaemonOwner(directory);
      await vi.waitFor(async () => {
        started = await readDaemonOwner(directory);
        expect(started).toBeDefined();
        expect(await isConversationIpcReady(directory, started!)).toBe(true);
      }, { timeout: 15_000 });
      if (mode === 'enabled') await vi.waitFor(() => expect(stdout, stderr).toContain('slack-open\n'));
      if (mode === 'duplicate channel') await vi.waitFor(() => expect(stderr).toContain('C0123'), { timeout: 15_000 });
      expect(child.exitCode).toBeNull();
      expect(started?.pid).toBe(child.pid);
      child.kill('SIGTERM');
      await vi.waitFor(() => expect(child.exitCode, stderr).toBe(0), { timeout: 15_000 });
      expect(await exited).toBe(0);
      expect((await readDaemonOwner(directory))).toBeUndefined();
      expect(stdout.trim().split('\n')).toEqual(mode === 'enabled' ? ['slack-open', 'slack-close', 'finished'] : ['finished']);
      const log = readdirSync(join(directory, 'daemon-logs')).map((name) => readFileSync(join(directory, 'daemon-logs', name), 'utf8')).join('\n');
      if (mode === 'duplicate channel') {
        expect(stderr).toContain('C0123'); expect(stderr).toContain(repository); expect(stderr).toContain(second!);
      }
      for (const output of [stdout, stderr, log]) for (const token of ['xapp-test-1', 'xoxb-test-2']) expect(output).not.toContain(token);
    } finally {
      if (owner !== undefined) await terminateOwnedProcess(owner, () => child.exitCode !== null || child.signalCode !== null);
    }
  },
);
