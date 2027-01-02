import { readdir, readFile } from 'node:fs/promises';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, vi } from 'vitest';
import { getGlobalConfigDir } from '../../infra/config/paths.js';
import { readDaemonOwner, isDaemonOwnerRunning, type DaemonOwner } from '../../infra/daemon/owner.js';
import { isConversationIpcReady } from '../../features/daemon/conversationReadiness.js';
import { ConversationStateStore } from '../../infra/daemon/conversationStateStore.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { UPDATE_NOTIFIER_DISABLED_ARG } from '../../shared/utils/updateNotifierProcess.js';
import { captureOwnedChild, terminateOwnedProcess } from './owned-process.js';
import type { ManagerGoalSummary } from '../../infra/goals/schema.js';
import type { GoalProposalRequest } from '../../shared/types/goal-proposal-request.js';
import type { ProposalReference } from '../../features/manager/conversationPort.js';

const built = (path: string): string => pathToFileURL(join(process.cwd(), 'dist', path)).href;
const require = createRequire(import.meta.url);

interface Observation {
  event: 'write' | 'provider_start' | 'provider_complete' | 'request' | 'response' | 'transfer' | 'submit' | 'submit_result' | 'submit_error';
  pid: number;
  conversationId?: string;
  revision?: number;
  running?: boolean;
  approvalState?: 'reserved' | 'registered' | 'dismissed' | null;
  agent?: string;
  images?: { id: string; path: string; digest: string }[];
  model?: string;
  summaryRequest?: boolean;
  proposalReference?: ProposalReference;
  goalProposalRequest?: GoalProposalRequest;
  requestProposalBatch?: boolean;
  method?: string;
  requestId?: string;
  transferId?: string;
  frameKind?: string;
  purpose?: 'snapshot' | 'output';
  command?: string;
  operationId?: string;
  connection?: 'connecting' | 'connected' | 'disconnected';
  readStatus?: 'reading' | 'complete' | 'incomplete';
  kind?: 'accepted' | 'error';
  code?: string;
}

interface ScreenObservation {
  frame: string;
  readStatus: 'reading' | 'complete' | 'incomplete';
}

export interface ManagerTuiProcess {
  child: ChildProcess;
  key(input: string): void;
  frame(): Promise<string>;
  observeFrames(): Promise<ScreenObservation[]>;
  ready(runningOperationId?: string | null): Promise<void>;
  approveSummary(revision: number): Promise<void>;
  continueSummary(revision: number, text: string): Promise<void>;
  exit(): Promise<void>;
}

type ManagerDaemonProposal = ManagerGoalSummary & { repositoryDirectory?: string };

interface ManagerDaemonResponse {
  message: string;
  summary: ManagerDaemonProposal | ManagerDaemonProposal[] | null;
  proposalAction?: { kind: 'redisplay' };
  content?: string;
}

export function managerDaemonFixture(language: 'ja' | 'en', replies?: readonly string[], activity = false) {
  const directory = getGlobalConfigDir();
  const repository = join(directory, 'team-a', 'takt3');
  const home = join(directory, 'home');
  mkdirSync(home);
  const createRepository = (path: string): string => {
    mkdirSync(path, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: path, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'initial'],
      { cwd: path, stdio: 'pipe' });
    return realpathSync(path);
  };
  createRepository(repository);
  writeFileSync(join(directory, 'config.yaml'), `provider: mock\nlanguage: ${language}\nmanager:\n  auto_run: false\n`);
  const observations = join(directory, 'observations.jsonl');
  writeFileSync(observations, '');
  const gate = join(directory, 'provider-release');
  const release = (): void => { writeFileSync(gate, 'release'); };
  const toolGate = join(directory, 'provider-use-tool');
  const useTool = (): void => { writeFileSync(toolGate, 'tool'); };
  const scenario = join(directory, 'scenario.json');
  const summary: ManagerGoalSummary = { objective: 'Export CSV from the daemon', outOfScope: ['Remote upload'],
    acceptanceCriteria: ['CSV is available'], compatibility: 'Preserve CSV column order', constraints: ['Keep the existing format'] };
  const responses = replies === undefined
    ? Array.from({ length: 8 }, () => ({ message: 'The daemon completed this request.', summary: { ...summary, repositoryDirectory: repository } }))
    : replies.map((message) => ({ message, summary: null }));
  const withRepository = (proposal: ManagerDaemonProposal) => ({
    ...proposal, repositoryDirectory: proposal.repositoryDirectory ?? repository,
  });
  const setResponses = (next: readonly ManagerDaemonResponse[]): void => writeFileSync(scenario, JSON.stringify(next.map(({ message, summary: responseSummary, proposalAction, content }) => ({
    persona: 'manager', content: content ?? '', structured_output: Array.isArray(responseSummary)
      ? { message, summary: responseSummary.map(withRepository), proposalAction: { kind: 'create_batch' } }
      : { message, summary: responseSummary === null ? null : withRepository(responseSummary), proposalAction },
  }))));
  setResponses(responses);
  const harness = join(directory, 'ink-harness.mjs');
  writeFileSync(harness, `
import { render } from ${JSON.stringify(pathToFileURL(require.resolve('ink-testing-library')).href)};
import { stripVTControlCharacters } from 'node:util';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { getLabel } from ${JSON.stringify(built('shared/i18n/index.js'))};
export async function mountInk(buildTree) {
  let settle, fail;
  const completed = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
  const tree = buildTree({ settle, fail });
  const client = tree.props.client;
  let firstCompleteAt;
  let readComplete;
  const initialRead = new Promise((resolve) => { readComplete = resolve; });
  const checkRead = () => {
    if (firstCompleteAt === undefined && client.getSnapshot().readStatus === 'complete') {
      firstCompleteAt = Date.now(); readComplete();
    }
  };
  const unsubscribeRead = client.subscribe(checkRead);
  checkRead();
  const record = (value) => appendFileSync(${JSON.stringify(observations)}, JSON.stringify({ ...value, pid: process.pid, at: Date.now() }) + '\\n');
  const submit = client.submit;
  client.submit = async function(...args) {
    const [command] = args;
    const snapshot = this.getSnapshot();
    const operation = { command: command.kind, revision: command.revision };
    record({ event: 'submit', ...operation, connection: snapshot.connection, readStatus: snapshot.readStatus,
      running: snapshot.state?.running != null });
    try {
      const result = await submit.apply(this, args);
      record({ event: 'submit_result', ...operation, kind: result.kind,
        ...(result.kind === 'error' ? { code: result.code } : {}) });
      return result;
    } catch (error) {
      record({ event: 'submit_error', ...operation });
      throw error;
    }
  };
  const app = render(tree);
  Object.defineProperties(app.stdout, {
    columns: { configurable: true, value: 80 },
    rows: { configurable: true, value: 24 },
  });
  app.stdout.emit('resize');
  const receive = (message) => {
    if (message.kind === 'key') app.stdin.write(message.input);
    if (message.kind === 'frame') process.send({ kind: 'frame', id: message.id, frame: app.lastFrame() ?? '' });
    if (message.kind === 'observe_frames') {
      void (async () => {
        await initialRead;
        await delay(Math.max(0, firstCompleteAt + 2000 - Date.now()));
        const samples = [];
        for (let index = 0; index < 30; index++) {
          await delay(100);
          samples.push({ frame: app.lastFrame() ?? '', readStatus: client.getSnapshot().readStatus });
        }
        process.send({ kind: 'observe_frames', id: message.id, samples });
      })();
    }
    if (message.kind === 'ready') {
      const state = client.getSnapshot();
      process.send({ kind: 'ready', id: message.id, ready: state.connection === 'connected' && state.readStatus === 'complete'
        && (!Object.hasOwn(message, 'runningOperationId') || (state.state?.running?.operationId ?? null) === message.runningOperationId) });
    }
    if (message.kind === 'approve_summary' || message.kind === 'continue_summary') {
      const snapshot = client.getSnapshot();
      const pending = snapshot.state?.proposals[0];
      const normalize = (text) => stripVTControlCharacters(text).replace(/\\s+/gu, '');
      const frame = normalize(app.lastFrame() ?? '');
      const label = (key) => normalize(getLabel(key, ${JSON.stringify(language)}));
      const inputSent = snapshot.connection === 'connected' && snapshot.readStatus === 'complete'
        && snapshot.state?.running === null && snapshot.state.revision === message.revision
        && pending?.revision === message.revision && frame.includes(normalize(pending.summary.objective))
        && frame.includes(label('manager.summaryInputHint'))
        && !frame.includes(label('manager.conversation.reading')) && !frame.includes(label('manager.conversation.incomplete'));
      // 確認と入力の間に親子通信や周期更新を挟まない。
      if (inputSent) {
        if (message.kind === 'approve_summary') {
          app.stdin.write('\\x1b[A');
          app.stdin.write('\\r');
          app.stdin.write('\\r');
        } else app.stdin.write(message.text);
      }
      process.send({ kind: message.kind, id: message.id, inputSent });
    }
  };
  process.on('message', receive);
  process.send({ kind: 'mounted' });
  try { return await completed; }
  finally { process.off('message', receive); unsubscribeRead(); app.unmount(); }
}
`);
  const preload = join(directory, 'observe.mjs');
  // 本文と capability を避け、操作と一括作成のメタデータだけを記録する。
  writeFileSync(preload, `
import { registerHooks } from 'node:module';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Socket } from 'node:net';
import { ConversationStateStore } from ${JSON.stringify(built('infra/daemon/conversationStateStore.js'))};
import { MockProvider } from ${JSON.stringify(built('infra/providers/mock.js'))};
const record = (value) => appendFileSync(${JSON.stringify(observations)}, JSON.stringify({ ...value, pid: process.pid, at: Date.now() }) + '\\n');
const save = ConversationStateStore.prototype.write;
ConversationStateStore.prototype.write = async function(stored, signal) {
  const result = await save.call(this, stored, signal);
  const value = stored.record;
  record({ event: 'write', conversationId: value.id, revision: value.revision, running: value.running !== null,
    approvalState: value.approvals.at(-1)?.state ?? null });
  return result;
};
const setup = MockProvider.prototype.setup;
MockProvider.prototype.setup = function(config) {
  const agent = setup.call(this, config);
  return { ...agent, call: async (prompt, options) => {
    const imageMetadata = /Image attachments: (\\[.*\\])/u.exec(prompt)?.[1];
    const images = options.imageAttachments ?? (imageMetadata === undefined ? [] : JSON.parse(imageMetadata));
    record({ event: 'provider_start', agent: config.name, model: options.model,
      images: images.map(({ id, path }) => ({ id, path, digest: createHash('sha256').update(readFileSync(path)).digest('hex') })),
      summaryRequest: prompt.includes('"requestProposal":true') });
    const deadline = Date.now() + 60000;
    const showActivity = ${JSON.stringify(activity)} && config.name === 'manager';
    if (showActivity) options.onStream?.({ type: 'thinking', data: { thinking: 'private-reasoning-marker' } });
    let toolShown = false;
    while (!existsSync(${JSON.stringify(gate)})) {
      if (options.abortSignal?.aborted) throw options.abortSignal.reason;
      if (Date.now() >= deadline) throw new Error('Test provider was not released');
      if (showActivity && !toolShown && existsSync(${JSON.stringify(toolGate)})) {
        toolShown = true;
        options.onStream?.({ type: 'text', data: { text: 'コードを読んで' } });
        options.onStream?.({ type: 'text', data: { text: 'いるところです。' } });
        options.onStream?.({ type: 'tool_use', data: { id: 'activity-tool', tool: 'Bash', input: {
          description: '見回りの予定のコードを読む', command: 'private-input-marker',
        } } });
      }
      await delay(20);
    }
    if (showActivity && toolShown) {
      options.onStream?.({ type: 'tool_result', data: { id: 'activity-tool', content: 'private-result-marker', isError: false } });
      options.onStream?.({ type: 'text', data: { text: '調べがつきました。' } });
    }
    const result = await agent.call(prompt, options);
    const handlesProposals = config.name === 'manager' && options.outputSchema?.required?.includes('proposalAction');
    const input = handlesProposals ? JSON.parse(prompt.split('\\n').findLast((line) => line.startsWith('{"speaker":'))) : undefined;
    record({ event: 'provider_complete', agent: config.name, ...(input?.goalProposalRequest?.mode === 'batch' ? {
      goalProposalRequest: input.goalProposalRequest, requestProposalBatch: input.requestProposalBatch,
    } : {}) });
    if (input !== undefined && !Array.isArray(result.structuredOutput?.summary)
      && result.structuredOutput?.proposalAction?.kind !== 'redisplay') {
      const summary = input.requestProposal === true ? result.structuredOutput.summary : null;
      const pending = input.proposals[0];
      return { ...result, structuredOutput: { ...result.structuredOutput, summary,
        proposalAction: summary === null ? null : pending === undefined ? { kind: 'create' }
          : { kind: 'revise', proposalId: pending.proposalId, revision: pending.revision } } };
    }
    return result;
  } };
};
const write = Socket.prototype.write;
Socket.prototype.write = function(chunk, ...args) {
  let value;
  try { value = JSON.parse(String(chunk)); } catch { /* 通信以外の標準出力も Socket を使う。 */ }
  if (value?.type === 'request' && value.protocolVersion === 1) record({ event: 'request', method: value.method, requestId: value.requestId,
    conversationId: value.params?.conversationId, command: value.params?.command?.kind, revision: value.params?.command?.revision,
    operationId: value.params?.command?.operationId, proposalReference: value.params?.command?.proposalReference });
  if (value?.type === 'response') record({ event: 'response', requestId: value.requestId,
    conversationId: value.result?.read?.conversationId, transferId: value.result?.read?.transferId,
    kind: value.result?.kind, code: value.error?.code });
  if (value?.type === 'event' && ['transfer_start', 'transfer_end', 'transfer_error'].includes(value.output?.kind)) {
    record({ event: 'transfer', conversationId: value.conversationId, transferId: value.output.transferId,
      frameKind: value.output.kind, purpose: value.output.purpose });
  }
  return write.call(this, chunk, ...args);
};
registerHooks({ resolve(specifier, context, nextResolve) {
  const resolved = nextResolve(specifier, context);
  return resolved.url === ${JSON.stringify(built('features/tui/inkMount.js'))}
    ? { url: ${JSON.stringify(pathToFileURL(harness).href)}, shortCircuit: true } : resolved;
} });
`);
  const clients: Array<{ child: ChildProcess; owned: Awaited<ReturnType<typeof captureOwnedChild>> }> = [];
  const launchCli = async (args: readonly string[]) => {
    const cli = join(process.cwd(), 'dist/app/cli/index.js');
    const terminal = join(directory, 'cli-terminal.mjs');
    writeFileSync(terminal, `
Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
`);
    const child = spawn(process.execPath, ['--import', pathToFileURL(terminal).href, cli, UPDATE_NOTIFIER_DISABLED_ARG, ...args], {
      cwd: repository, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
      HOME: home, TAKT_CONFIG_DIR: directory, TAKT_MOCK_SCENARIO: scenario,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, TAKT_NO_TTY: '',
    } });
    let output = '';
    child.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr!.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    const closed = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, output: stripVTControlCharacters(output) }));
    });
    clients.push({ child, owned: await captureOwnedChild(child) });
    return { child, closed };
  };
  const runCli = async (args: readonly string[]) => {
    const cli = await launchCli(args);
    await vi.waitFor(() => expect(cli.child.exitCode ?? cli.child.signalCode).not.toBeNull(), { timeout: 30000 });
    return cli.closed;
  };
  const startDaemon = async (resident: boolean): Promise<DaemonOwner> => {
    const cli = await launchCli(['daemon', ...(resident ? ['--resident'] : [])]);
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (cli.child.exitCode !== null || cli.child.signalCode !== null) {
        const { code, output } = await cli.closed;
        throw new Error(`Daemon CLI exited before readiness (${code}): ${output}`);
      }
      const owner = await readDaemonOwner(directory);
      if (owner !== undefined && await isConversationIpcReady(directory, owner)) return owner;
      await delay(50);
    }
    throw new Error('Daemon CLI readiness was not confirmed');
  };
  const readObservations = (): Observation[] => readFileSync(observations, 'utf8').trim().split('\n')
    .filter(Boolean).map((line) => JSON.parse(line) as Observation);
  const state = async (path = repository) => {
    const assignment = { kind: 'repository' as const, repositoryDirectory: path };
    const id = conversationId(assignment);
    const record = (await new ConversationStateStore(directory).read(id))?.record;
    if (record === undefined) return undefined;
    let turn: { operationId: string; generation: number } | null = null;
    const events = join(directory, 'daemon-events');
    let names: string[];
    try { names = await readdir(events); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; names = []; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const value = JSON.parse(await readFile(join(events, name), 'utf8')) as {
        state: string; event: { conversationId: string }; turn?: { operationId: string; generation: number };
      };
      if (value.state === 'running' && value.event.conversationId === id) turn = value.turn!;
    }
    return { ...record, turn };
  };
  const start = async (path: string, model: string | undefined): Promise<ManagerTuiProcess> => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, '--input-type=module', '-e', `
Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
const { runManager } = await import(${JSON.stringify(built('features/manager/runManager.js'))});
try { await runManager(${JSON.stringify({ cwd: path, agentOverrides: { provider: 'mock', model } })}); }
catch (error) { process.send({ kind: 'failure', message: String(error) }); process.exitCode = 1; }
finally { process.disconnect(); }
`], { cwd: path, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env,
      HOME: home, TAKT_CONFIG_DIR: directory, TAKT_MOCK_SCENARIO: scenario,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, TAKT_NO_TTY: '',
    } });
    const messages: Array<{ kind: string; id?: number; frame?: string; samples?: ScreenObservation[]; message?: string; ready?: boolean; inputSent?: boolean }> = [];
    let errors = '';
    child.stdout!.resume();
    child.stderr!.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
    child.on('message', (message) => { messages.push(message as typeof messages[number]); });
    const owned = await captureOwnedChild(child);
    clients.push({ child, owned });
    let id = 0;
    try {
      // 起動全体にはdaemon確認・認証・openが含まれ、それぞれのIPC期限とは異なる。
      await vi.waitFor(() => {
        expect(messages.find((message) => message.kind === 'failure')?.message, errors).toBeUndefined();
        expect(messages.some((message) => message.kind === 'mounted'), errors).toBe(true);
      }, { timeout: 30000 });
    } catch (cause) {
      throw new Error(`TUI startup failed: ${JSON.stringify({ pid: child.pid, exitCode: child.exitCode,
        signalCode: child.signalCode, errors, owner: await readDaemonOwner(directory), observations: readObservations() })}`, { cause });
    }
    const key = (input: string): void => { child.send({ kind: 'key', input }); };
    const frame = async (): Promise<string> => {
      const request = ++id;
      child.send({ kind: 'frame', id: request });
      await vi.waitFor(() => expect(messages.some((message) => message.id === request), errors).toBe(true), { timeout: 30000 });
      const index = messages.findIndex((message) => message.id === request);
      return messages.splice(index, 1)[0]!.frame!;
    };
    const exit = async (): Promise<void> => {
      key('\x03');
      await vi.waitFor(() => expect(child.exitCode, errors).toBe(0), { timeout: 30000 });
    };
    const observeFrames = async (): Promise<ScreenObservation[]> => {
      const request = ++id;
      child.send({ kind: 'observe_frames', id: request });
      await vi.waitFor(() => expect(messages.some((message) => message.id === request), errors).toBe(true), { timeout: 30000 });
      const index = messages.findIndex((message) => message.id === request);
      return messages.splice(index, 1)[0]!.samples!;
    };
    const ready = async (runningOperationId?: string | null): Promise<void> => {
      await vi.waitFor(async () => {
        const request = ++id;
        child.send({ kind: 'ready', id: request, ...(runningOperationId === undefined ? {} : { runningOperationId }) });
        await vi.waitFor(() => expect(messages.some((message) => message.id === request), errors).toBe(true), { timeout: 30000 });
        const index = messages.findIndex((message) => message.id === request);
        expect(messages.splice(index, 1)[0]!.ready).toBe(true);
      }, { timeout: 30000 });
    };
    const inputSummary = async (operation: { kind: 'approve_summary'; revision: number }
      | { kind: 'continue_summary'; revision: number; text: string }): Promise<void> => {
      let request: number | undefined;
      await vi.waitFor(() => {
        if (request === undefined) {
          request = ++id;
          child.send({ ...operation, id: request });
        }
        const index = messages.findIndex((message) => message.id === request);
        expect(index, errors).toBeGreaterThanOrEqual(0);
        const response = messages.splice(index, 1)[0]!;
        request = undefined;
        expect(response.inputSent, errors).toBe(true);
      }, { timeout: 30000 });
    };
    return { child, key, frame, observeFrames, ready,
      approveSummary: (revision) => inputSummary({ kind: 'approve_summary', revision }),
      continueSummary: (revision, text) => inputSummary({ kind: 'continue_summary', revision, text }),
      exit };
  };
  const cleanup = async (): Promise<void> => {
    release();
    for (const { child, owned } of clients) {
      if (owned !== undefined) await terminateOwnedProcess(owned, () => child.exitCode !== null || child.signalCode !== null);
    }
    const owner = await readDaemonOwner(directory);
    if (owner !== undefined) await terminateOwnedProcess({ pid: owner.pid, identity: owner.identity }, () => false);
  };
  return { directory, repository, summary, start, startDaemon, runCli, release, useTool, state, readObservations, cleanup, createRepository, setResponses };
}

export async function expectDaemonSurvivesIdle(directory: string, owner: DaemonOwner): Promise<void> {
  const started = Date.now();
  // 認証接続を保持すると通常 daemon も生存するため、観測中は socket を開かない。
  await vi.waitFor(async () => {
    expect(await readDaemonOwner(directory)).toEqual(owner);
    expect(await isDaemonOwnerRunning(owner, { signal: new AbortController().signal, timeoutMs: 5000 })).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
  }, { timeout: 5000 });
}

export async function waitForManager(tui: ManagerTuiProcess, text: string): Promise<void> {
  // provider実行と保存を含む表示完了の待機は、個々のIPC要求期限とは別に扱う。
  await vi.waitFor(async () => {
    const frame = await tui.frame();
    expect(frame).toContain(text);
    if (text === 'Discuss your goal' || text === 'ゴールを相談してください') expect(frame).not.toMatch(/Working|処理中/u);
  }, { timeout: 30000 });
}

export async function submitManagerText(tui: ManagerTuiProcess, text: string): Promise<void> {
  await tui.ready();
  tui.key(text);
  await waitForManager(tui, text);
  tui.key('\r');
}
