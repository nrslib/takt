import { RED_PIXEL_PNG, TIMED_RECORDING } from './helpers/summary-media-fixture.js';
import { summaryBrowserFixture } from './helpers/summary-browser.js';
import * as agentUsecases from '../agents/agent-usecases.js';
import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { DirectorView } from '../features/director/DirectorView.js';
import { directorNotificationTargetPrefix } from '../features/director/notificationDisplay.js';
import { ManagerView } from '../features/manager/ManagerView.js';
import * as directorNoticeDisplay from '../features/director/notificationDisplay.js';
import type { AssistantCliOverrides } from '../core/config/provider-resolution.js';
import type { TurnResult } from '../core/daemon/messages.js';
import { buildRunPaths, buildRunPathsFromRunsDirectory } from '../core/workflow/run/run-paths.js';
import { displayedConversationMessage } from '../shared/conversations/message-attachment.js';
import { MAX_INLINE_IMAGE_BYTES } from '../shared/types/image-attachments.js';
import { GoalProposalRequestSchema, type GoalProposalRequest } from '../shared/types/goal-proposal-request.js';
import { makeGoalRequest } from '../features/manager/goalProposalRequest.js';
import { stripAnsi } from '../shared/utils/text.js';
import { appendFile, mkdir, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import type { Worker as ThreadWorker, WorkerOptions } from 'node:worker_threads';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { isMap, parseDocument, stringify } from 'yaml';
import { z } from 'zod/v4';
import { DirectorInquiryReminders } from '../features/daemon/directorInquiryReminders.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { FileDaemonWatchSource } from '../features/daemon/watchSource.js';
import { WatchObservations } from '../features/daemon/watchers/observations.js';
import { FileWatchRecords } from '../infra/daemon/watchRecords.js';
import * as privateFiles from '../infra/daemon/privateFile.js';
import { createConversationIpcServer } from '../features/daemon/conversationIpcServer.js';
import { connectConversationIpc, DIRECTOR_HELLO_ID } from '../features/daemon/conversationReadiness.js';
import * as conversationReadiness from '../features/daemon/conversationReadiness.js';
import * as daemonLifecycle from '../features/daemon/lifecycle.js';
import * as conversationFrames from '../features/daemon/conversationFrames.js';
import { ConversationRequestSchema } from '../features/daemon/conversationRequests.js';
import { TaskDispatcher } from '../features/daemon/taskDispatcher.js';
import * as proposalFormalVerification from '../features/manager/proposalFormalVerification.js';
import { getLabel } from '../shared/i18n/index.js';
import { ConversationReadMetadataSchema } from '../features/manager/conversationTransferReceiver.js';
import { ConversationIpcClient } from '../features/manager/conversationIpcClient.js';
import type { ConversationRuntime, PreparedConversationRuntime } from '../features/manager/conversationRuntime.js';
import { createManagerTurnExecutor } from '../features/manager/turnExecutor.js';
import { RunMetaManager } from '../features/tasks/execute/runMeta.js';
import { prepareWorkflowExecutionBundle, publishWorkflowExecutionBundle } from '../features/tasks/execute/workflowExecutionBundle.js';
import { summaryKey } from '../infra/pr-summary/store.js';
import { createWebUiServer, listenWebUiServer } from '../features/web-ui/server.js';
import { DirectorConversations } from '../features/web-ui/director-conversations.js';
import { DirectorDashboard } from '../features/web-ui/director-dashboard.js';
import { settingsFields } from '../features/web-ui/settings-fields.js';
import * as runStore from '../features/web-ui/run-store.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { createWorkspace, removeWorkspaceRepository } from '../infra/config/global/workspaceRegistry.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { invalidateGlobalConfigCache, loadGlobalConfig, saveGlobalConfig } from '../infra/config/global/globalConfig.js';
import { updateSettingsYaml } from '../infra/config/settingsYaml.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ConversationActorSchema, ConversationAgentOverridesSchema, ConversationAssignmentSchema, ConversationIdSchema,
  PortBindingSchema } from '../infra/conversations/schema.js';
import { ConversationImageStore } from '../infra/conversations/imageAttachments.js';
import { answerInquiry, createInquiry } from '../infra/goals/inquiry.js';
import { StandaloneInquiryStore } from '../infra/goals/standalone-inquiries.js';
import { GoalStore } from '../infra/goals/store.js';
import { TaskStore } from '../infra/task/store.js';
import { TaskLifecycleService } from '../infra/task/taskLifecycleService.js';
import * as goalGit from '../infra/goals/git.js';
import * as goalGitCommand from '../infra/goals/git-command.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { readDaemonOwner, writeDaemonOwner, type DaemonOwner } from '../infra/daemon/owner.js';
import { readProcessOwner } from '../infra/daemon/process.js';
import { DaemonNotifications, managerResultNotificationId } from '../infra/daemon/notifications.js';
import { DirectorManagerStateStore } from '../infra/director/managerState.js';
import { conversationDaemon } from './helpers/conversation-daemon.js';
import { deferred, humanTurnText } from './helpers/daemon-turn.js';
import { saveCloneMeta } from '../infra/task/clone-meta.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { makeProvider } from './test-helpers.js';

const doubles = vi.hoisted(() => ({
  ensure: vi.fn(),
  workflowLockRelease: undefined as { path: string; failures: number } | undefined,
  pauseWorkflowReader: undefined as ((worker: ThreadWorker) => void) | undefined,
}));
vi.mock('node:worker_threads', async (original) => {
  const threads = await original<typeof import('node:worker_threads')>();
  const waitingWorker = new URL(`data:text/javascript,${encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.once('message', (code) => { throw Object.assign(new Error('Fixture workflow reader failure'), { code }); });
  `)}`);
  return { ...threads, Worker: class extends threads.Worker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      const pause = String(filename).endsWith('/run-workflow-reader-worker.js') ? doubles.pauseWorkflowReader : undefined;
      super(pause === undefined ? filename : waitingWorker, pause === undefined ? options : { ...options, execArgv: [] });
      pause?.(this);
    }
  } };
});
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async unlink(path: Parameters<typeof fs.unlink>[0]) {
      const fault = doubles.workflowLockRelease;
      if (fault !== undefined && fault.path === path && fault.failures > 0) {
        fault.failures--;
        throw Object.assign(new Error('Workflow lock release failed'), { code: 'EIO' });
      }
      await fs.unlink(path);
    },
  };
});
vi.mock('../features/daemon/lifecycle.js', async (original) => ({
  ...await original<typeof import('../features/daemon/lifecycle.js')>(), ensureDaemon: doubles.ensure,
}));
vi.mock('../infra/task/repositoryDirectory.js', async (original) => ({
  ...await original<typeof import('../infra/task/repositoryDirectory.js')>(),
  resolveGitRepositoryDirectory: (directory: string) => realpath(directory),
}));

let owner: DaemonOwner;
const director = { kind: 'daemon' } as const;
const receiptSchema = z.object({ target: z.string(), operationId: z.uuid(), eventId: z.uuid(), status: z.literal('pending') });
type State = Awaited<ReturnType<DirectorDashboard['read']>>;
type Workers = Awaited<ReturnType<DirectorDashboard['workers']>>;
type Logs = Awaited<ReturnType<DirectorDashboard['log']>>;
type Operation = Awaited<ReturnType<DirectorDashboard['operation']>>;
let directory: string;
let repository: string;
let alternateRepository: string;
let fixture: Awaited<ReturnType<typeof conversationDaemon>>;
let conversationRuntime: ConversationRuntime;
let ipc: Awaited<ReturnType<typeof createConversationIpcServer>>;
let http: Server;
let origin: string;
let token: string;
let clients: ConversationIpcClient[];
let dispatcher: TaskDispatcher;
let executionGate: Promise<void> | undefined;
let lastPrompt: string | undefined;
let remoteGeneration: string;
type TurnOutput = Awaited<ReturnType<PreparedConversationRuntime['executor']['execute']>>;
let executeDirectorEvent: PreparedConversationRuntime['executor']['execute'] | undefined;
type ProposalResponse = Pick<TurnOutput, 'summary' | 'proposalAction'> & Partial<Pick<TurnOutput, 'message'>>;
const proposalResponses = new Map<string, ProposalResponse>();
let nextProposalResponse: ProposalResponse | undefined;
let nextManagerProposalResponse: Record<string, unknown> | undefined;
const prompted = vi.fn<(text: string) => void>();
const proposalBatchMode = vi.fn<(flags: { modelMode?: true; promptMode?: true }) => void>();
const receivedImages = vi.fn<(images: Buffer[]) => void>();
const clipboardPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=', 'base64');
const executed = vi.fn<(model: string | undefined, sessionId: string | undefined) => void>();

beforeAll(async () => {
  const processOwner = await readProcessOwner(process.pid, { signal: new AbortController().signal, timeoutMs: 5_000 });
  if (processOwner === undefined) throw new Error('The fixture process identity is unavailable');
  owner = { pid: processOwner.pid, identity: { startTime: processOwner.startTime }, version: 'test', cliPath: '/test/cli.js' };
});

beforeEach(async () => {
  // ink-testing-library has no stdout.rows, so avoid synchronous terminal probes during redraws.
  vi.stubEnv('COLUMNS', '100');
  vi.stubEnv('LINES', '24');
  directory = getGlobalConfigDir();
  clients = [];
  executed.mockClear();
  prompted.mockClear();
  proposalBatchMode.mockClear();
  receivedImages.mockClear();
  proposalResponses.clear();
  nextProposalResponse = undefined;
  nextManagerProposalResponse = undefined;
  executionGate = undefined;
  lastPrompt = undefined;
  executeDirectorEvent = undefined;
  remoteGeneration = randomUUID();
  repository = join(directory, 'project');
  alternateRepository = join(directory, 'alternate');
  for (const path of [repository, alternateRepository]) {
    await mkdir(path);
    await registerProject({ globalConfigDirectory: directory, projectDirectory: path, command: 'manager', managerUsed: true });
  }
  const managerExecutor = createManagerTurnExecutor(repository, {
    ctx: { providerType: 'mock', lang: 'ja', model: undefined, provider: makeProvider({ setup: () => ({ async call() {
      const structuredOutput = nextManagerProposalResponse;
      nextManagerProposalResponse = undefined;
      if (structuredOutput === undefined) throw new Error('Missing Manager provider response');
      return { persona: 'manager', status: 'done', timestamp: new Date(), content: '', structuredOutput, sessionId: 'test' };
    } }) }) },
    strategy: { systemPrompt: 'manager' },
  });
  conversationRuntime = {
    resolve: async (_assignment, _signal, overrides) => ({
      provider: 'mock', model: overrides?.model ?? null, language: 'ja', contextKey: overrides?.model ?? 'test',
      executor: { async execute(input) {
        executed(overrides?.model, input.sessionId);
        lastPrompt = input.prompt;
        await executionGate;
        if (input.imageAttachments !== undefined) receivedImages(await Promise.all(input.imageAttachments.map(({ path }) => readFile(path))));
        if (input.eventTurn === true && executeDirectorEvent !== undefined) return executeDirectorEvent(input);
        if (nextManagerProposalResponse !== undefined) return managerExecutor.execute(input);
        const humanText = humanTurnText(promptWithoutImageList(input.prompt));
        prompted(humanText);
        const text = humanText.split('\n').at(-1);
        const draft = nextProposalResponse ?? proposalResponses.get(text ?? '');
        nextProposalResponse = undefined;
        let promptMode: true | undefined;
        const prompt = promptWithoutImageList(input.prompt);
        const promptBody = prompt.slice(prompt.lastIndexOf('\n\n') + 2);
        if (promptBody.startsWith('{')) {
          const body = JSON.parse(promptBody) as unknown;
          if (typeof body === 'object' && body !== null && !Array.isArray(body)
            && (body as Record<string, unknown>).requestProposalBatch === true) promptMode = true;
        }
        proposalBatchMode({ modelMode: input.directorProposalBatch, promptMode });
        return { message: `応答 ${text}`, summary: null, ...draft,
          sessionId: 'test', assignment: input.assignment };
      } },
    }),
    async close() {},
  };
  fixture = await conversationDaemon(directory, conversationRuntime);
  dispatcher = new TaskDispatcher({
    projects: async () => [repository],
    factory: { create: () => ({
      inspect: async () => ({ available: true, concurrency: 1, tasks: [{ taskName: 'active-task', mergeTask: false }] }),
      start: async () => ({ kind: 'started' }),
      setWaitingReasons: async () => ({ kind: 'updated' }), async close() {},
    }) },
    workers: [{ worker: { name: 'builtin', kind: 'builtin', concurrency: 1 }, async dispatch() {} }],
    wake() {},
    onError(error) { throw error; },
  });
  const inspectWorkers = async () => dispatcher.inspectWorkers([
    { name: 'remote', kind: 'remote', status: 'disconnected', registrationGeneration: remoteGeneration },
  ]);
  await writeDaemonOwner(directory, owner);
  ipc = await createConversationIpcServer(directory, owner, fixture.input, false, inspectWorkers);
  doubles.ensure.mockImplementation(async () => {
    const socket = await connectConversationIpc(directory, owner);
    if (socket === undefined) throw new Error('IPC is unavailable');
    return socket;
  });
  http = await createWebUiServer({
    globalConfigDirectory: directory,
    launch: async () => { throw new Error('Unexpected Viewer launch'); },
  });
  origin = await listenWebUiServer(http, 0);
  token = z.object({ token: z.string() }).parse(await (await fetch(`${origin}/api/session`)).json()).token;
});

afterEach(async () => {
  try {
    for (const client of clients ?? []) client.close();
    if (http !== undefined) {
      await new Promise<void>((resolve) => { http.close(() => resolve()); http.closeAllConnections(); });
    }
    await ipc?.close();
    await fixture?.close();
    await dispatcher?.close();
  } finally {
    vi.unstubAllEnvs();
  }
});

function manager(path: string): { kind: 'repository'; repositoryDirectory: string } {
  return { kind: 'repository', repositoryDirectory: path };
}

function api(path: string, command?: object, signal?: AbortSignal) {
  return fetch(`${origin}/api/director/${path}`, {
    ...(command === undefined ? {} : { method: 'POST', body: JSON.stringify(command) }),
    signal, headers: { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token },
  });
}

it('edits concurrency in a registered project without Git or a Manager', async () => {
  const base = `${origin}/api/settings`;
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const localFolder = join(directory, 'local-folder');
  await mkdir(localFolder);
  await registerProject({ globalConfigDirectory: directory, projectDirectory: localFolder, command: 'ui' });
  expect((await fetch(`${base}/projects`)).status).toBe(403);
  const { projects } = z.object({ projects: z.array(z.object({ id: z.string(), name: z.string() })) })
    .parse(await (await fetch(`${base}/projects`, { headers })).json());
  expect(projects.map(({ name }) => name).sort()).toEqual(['alternate', 'local-folder', 'project']);
  const url = (name: string) => `${base}/concurrency?project=${projects.find((repo) => repo.name === name)!.id}`;
  expect((await fetch(`${base}/concurrency`, { headers })).status).toBe(400);
  expect((await fetch(`${base}/concurrency?project=${'a'.repeat(64)}`, { headers })).status).toBe(400);
  const save = (name: string, body: object) => fetch(url(name), { method: 'POST', headers, body: JSON.stringify(body) });
  const globalPath = join(directory, 'config.yaml');
  const path = join(repository, '.takt', 'config.yaml');
  const localPath = join(localFolder, '.takt', 'config.yaml');
  const globalConfig = 'concurrency: 4\n';
  await expect((await fetch(url('project'), { headers })).json()).resolves.toEqual({ concurrency: null, inputConcurrency: 1 });
  await writeFile(globalPath, globalConfig);
  await expect((await fetch(url('project'), { headers })).json()).resolves.toEqual({ concurrency: null, inputConcurrency: 4 });
  const initial = '# Project limit\nconcurrency: 2 # custom limit\nprovider: mock\n';
  await mkdir(join(repository, '.takt'), { recursive: true });
  await writeFile(path, initial);
  await expect((await fetch(url('project'), { headers })).json()).resolves.toEqual({ concurrency: 2, inputConcurrency: 2 });
  for (const body of [{ concurrency: 0 }, { concurrency: 11 }, { concurrency: 1.5 }, { concurrency: '3' },
    { concurrency: 3, provider: 'claude-sdk' }]) {
    expect((await save('project', body)).status).toBe(400);
  }
  expect(await readFile(path, 'utf8')).toBe(initial);
  const saved = await save('project', { concurrency: 3 });
  expect(saved.status).toBe(200);
  await expect(saved.json()).resolves.toEqual({ concurrency: 3 });
  expect(await readFile(path, 'utf8')).toBe(initial.replace('concurrency: 2', 'concurrency: 3'));
  await expect((await fetch(url('local-folder'), { headers })).json()).resolves.toEqual({ concurrency: null, inputConcurrency: 4 });
  await expect((await save('local-folder', { concurrency: 1 })).json()).resolves.toEqual({ concurrency: 1 });
  expect(await readFile(localPath, 'utf8')).toBe('concurrency: 1\n');
  await expect((await fetch(url('alternate'), { headers })).json()).resolves.toEqual({ concurrency: null, inputConcurrency: 4 });
  await expect((await fetch(url('project'), { headers })).json()).resolves.toEqual({ concurrency: 3, inputConcurrency: 3 });
  expect(await readFile(globalPath, 'utf8')).toBe(globalConfig);
});

it('edits project YAML verbatim and rejects stale revisions, invalid config and links outside the project', async () => {
  const project = await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'ui' });
  const path = join(repository, '.takt', 'config.yaml');
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const url = `${origin}/api/settings/yaml?scope=project&file=config.yaml&project=${project.id}`;
  const read = async () => {
    const response = await fetch(url, { headers });
    expect(response.status).toBe(200);
    return z.object({ content: z.string(), revision: z.string() }).parse(await response.json());
  };
  const save = (edit: { content: string; revision: string }) => fetch(url, {
    method: 'POST', headers, body: JSON.stringify(edit),
  });
  expect((await fetch(url)).status).toBe(403);
  await expect(read()).resolves.toEqual({ content: '', revision: 'missing' });
  const initial = '# Local config\nprovider: mock\nconcurrency: 2\n';
  expect((await save({ content: initial, revision: 'missing' })).status).toBe(200);
  expect(await readFile(path, 'utf8')).toBe(initial);
  const current = await read();
  expect(current.content).toBe(initial);
  expect((await save({ ...current, content: 'concurrency: [\n' })).status).toBe(422);
  expect((await save({ ...current, content: 'concurrency: 11\n' })).status).toBe(422);
  const external = initial.replace('concurrency: 2', 'concurrency: 3');
  await writeFile(path, external);
  expect((await save({ ...current, content: 'concurrency: 4\n' })).status).toBe(409);
  expect(await readFile(path, 'utf8')).toBe(external);
  const latest = await read();
  const final = '# Keep whitespace\n\nconcurrency: 5  # custom\n';
  expect((await save({ ...latest, content: final })).status).toBe(200);
  expect(await readFile(path, 'utf8')).toBe(final);
  await expect((await fetch(`${origin}/api/settings/concurrency?project=${project.id}`, { headers })).json())
    .resolves.toEqual({ concurrency: 5, inputConcurrency: 5 });

  if (process.platform !== 'win32') {
    const outside = join(directory, 'outside.yaml');
    await writeFile(outside, '# unrelated\n');
    await rm(path);
    await symlink(outside, path);
    expect((await fetch(url, { headers })).status).toBe(422);
    expect((await save({ ...latest, content: final })).status).toBe(422);
    expect(await readFile(outside, 'utf8')).toBe('# unrelated\n');
  }
});

it('creates workflow YAML in the selected scope and keeps revisions independent', async () => {
  const project = await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'ui' });
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const editor = `${origin}/api/workflow-editor`;
  const global = `${editor}?scope=global`;
  const local = `${editor}?scope=project&project=${project.id}`;
  expect((await fetch(global)).status).toBe(403);
  await expect((await fetch(global, { headers })).json()).resolves.toEqual({ files: [] });
  const file = '&file=demo.yaml';
  const draft = z.object({ file: z.string(), revision: z.string(), content: z.string() })
    .parse(await (await fetch(global + file + '&draft=1', { headers })).json());
  expect(draft).toMatchObject({ file: 'demo.yaml', revision: 'missing' });
  const save = (scope: string, content: string, revision: string) => fetch(scope + file,
    { method: 'POST', headers, body: JSON.stringify({ content, revision }) });
  expect((await save(global, 'steps: []\n', draft.revision)).status).toBe(422);
  expect((await save(global, draft.content, draft.revision)).status).toBe(200);
  expect((await save(global, draft.content, draft.revision)).status).toBe(409);
  const localContents = '# Local rules\n' + draft.content;
  expect((await save(local, localContents, draft.revision)).status).toBe(200);
  const localPath = join(repository, '.takt', 'workflows', 'demo.yaml');
  const duplicate = parseDocument(localContents);
  const firstStep = duplicate.getIn(['steps', 0], true);
  if (!isMap(firstStep)) throw new Error('Expected a workflow step in the scaffold');
  duplicate.addIn(['steps'], firstStep.clone());
  const localRevision = createHash('sha256').update(localContents, 'utf8').digest('hex');
  const rejected = await save(local, duplicate.toString(), localRevision);
  expect(rejected.status).toBe(422);
  await expect(rejected.text()).resolves.toContain('ステップ名が重複しています。');
  await expect((await fetch(local + file, { headers })).json()).resolves.toMatchObject({ content: localContents });
  await expect((await fetch(global + file, { headers })).json()).resolves.toMatchObject({ content: draft.content });
  expect(await readFile(localPath, 'utf8')).toBe(localContents);
  expect((await fetch(global + '&file=../config.yaml', { headers })).status).toBe(400);
});

it.each(['YAML', 'fragment'] as const)('keeps each Workflow preview on the revision that exposed its child links when the %s changes', async (sourceKind) => {
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const workflows = join(directory, 'workflows');
  await mkdir(workflows);
  const root = `name: root
steps:
  - name: parent
    kind: workflow_call
    call: ./parent.yaml
    rules:
      - condition: ok
        next: COMPLETE
`;
  const parentFile = join(workflows, 'parent.yaml');
  const fragmentDirectory = join(directory, 'steps');
  const fragmentFile = join(fragmentDirectory, 'delegate.yaml');
  const call = (target: string) => ({ kind: 'workflow_call', call: `./${target}.yaml` });
  const parent = (target: string) => stringify({
    name: 'parent',
    subworkflow: { callable: true, returns: ['ok'] },
    steps: [{
      name: 'child',
      ...(sourceKind === 'fragment' ? { uses: 'delegate' } : call(target)),
      rules: [{ condition: 'ok', return: 'ok' }],
    }],
  });
  const leaf = (name: string) => `name: ${name}
subworkflow:
  callable: true
  returns: [ok]
steps:
  - name: ${name}-step
    rules:
      - condition: done
        return: ok
`;
  await writeFile(join(workflows, 'root.yaml'), root);
  await writeFile(parentFile, parent('first'));
  if (sourceKind === 'fragment') {
    await mkdir(fragmentDirectory);
    await writeFile(fragmentFile, stringify(call('first')));
  }
  await writeFile(join(workflows, 'first.yaml'), leaf('first'));
  await writeFile(join(workflows, 'second.yaml'), leaf('second'));
  const query = '?scope=global&file=root.yaml';
  const source = z.object({ content: z.string(), revision: z.string() })
    .parse(await (await fetch(`${origin}/api/workflow-editor${query}`, { headers })).json());
  const preview = (calls: string[], ancestorRevisions: string[]) => fetch(`${origin}/api/workflow-editor/call${query}`, {
    method: 'POST', headers, body: JSON.stringify({ content: source.content, calls, ancestorRevisions }),
  });
  const schema = z.object({ content: z.string(), revision: z.string(), steps: z.array(z.record(z.string(), z.unknown())) });
  const read = async (calls: string[], ancestors: string[]) => {
    const response = await preview(calls, ancestors);
    expect(response.status).toBe(200);
    return schema.parse(await response.json());
  };
  const initial = await read(['parent'], []);
  expect(initial.content).toBe(parent('first'));
  expect(initial.steps).toEqual([expect.objectContaining({ name: 'child', call: './first.yaml' })]);
  expect((await read(['parent', 'child'], [initial.revision])).content).toBe(leaf('first'));

  if (sourceKind === 'fragment') {
    await writeFile(fragmentFile, stringify(call('second')));
    expect(await readFile(parentFile, 'utf8')).toBe(initial.content);
  } else {
    await writeFile(parentFile, parent('second'));
  }
  const stale = await preview(['parent', 'child'], [initial.revision]);
  expect(stale.status).toBe(409);
  await expect(stale.json()).resolves.toMatchObject({ error: expect.stringContaining('読み直し') });

  const refreshed = await read(['parent'], []);
  expect(refreshed.content).toBe(parent('second'));
  expect(refreshed.steps).toEqual([expect.objectContaining({ name: 'child', call: './second.yaml' })]);
  const current = await read(['parent', 'child'], [refreshed.revision]);
  expect(current.content).toBe(leaf('second'));
  expect(current.steps).toEqual([expect.objectContaining({ name: 'second-step' })]);
});

it('validates Workflow chat proposals and keeps edits in the draft until saving', async () => {
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\n');
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const draftUrl = `${origin}/api/workflow-editor?scope=global&file=chat.yaml&draft=1`;
  const draft = z.object({ content: z.string(), revision: z.string() })
    .parse(await (await fetch(draftUrl, { headers })).json());
  const chatUrl = `${origin}/api/workflow-editor/chat?scope=global&file=chat.yaml`;
  const send = (headers: Record<string, string>) => fetch(chatUrl, { method: 'POST', headers,
    body: JSON.stringify({ content: draft.content, message: '説明を変えて', history: [], step: 'step1' }) });
  const edited = '# updated description\n' + draft.content;
  const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent');
  try {
    const reply = (content: string | null) => ({ persona: 'workflow-editor', status: 'done' as const, content: '', timestamp: new Date(),
      structuredOutput: { message: '変更案です。', content } });
    const invalidReturn = 'name: chat\nsteps:\n  - name: step1\n    rules:\n      - condition: done\n        return: ok\n';
    agent.mockResolvedValueOnce({ ...reply(null), structuredOutput: { message: 'どの説明を変えますか？', content: null } })
      .mockResolvedValueOnce(reply('steps: []\n')).mockResolvedValueOnce(reply(invalidReturn)).mockResolvedValueOnce(reply(edited));
    expect((await send({ 'Content-Type': 'application/json' })).status).toBe(403);
    const clarification = await send(headers);
    expect(clarification.status).toBe(200);
    await expect(clarification.json()).resolves.toEqual({ message: 'どの説明を変えますか？', content: null });
    expect((await send(headers)).status).toBe(422);
    expect((await send(headers)).status).toBe(422);
    const proposal = await send(headers);
    expect(proposal.status).toBe(200);
    await expect(proposal.json()).resolves.toEqual({ message: '変更案です。', content: edited });
    await expect(readFile(join(directory, 'workflows', 'chat.yaml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const [prompt, input] = agent.mock.calls[3]!;
    expect(prompt).toContain('ask the smallest question needed');
    expect(prompt).toContain('kind: workflow_call');
    expect(JSON.parse(input)).toMatchObject({ content: draft.content, step: 'step1', builtinExamples: [
      { file: 'simple-mini.yaml', yaml: expect.stringContaining('name: simple-mini') },
      { file: 'review.yaml', yaml: expect.stringContaining('call: development-review') },
      { file: 'development-review.yaml', yaml: expect.stringContaining('subworkflow:') },
    ] });
    expect((await fetch(draftUrl, { method: 'POST', headers, body: JSON.stringify({ ...draft, content: edited }) })).status).toBe(200);
    expect(await readFile(join(directory, 'workflows', 'chat.yaml'), 'utf8')).toBe(edited);
  } finally { agent.mockRestore(); }
});

type SettingsTestScalar = string | number | boolean;

function savedSetting(defaultValue: SettingsTestScalar, layers: { global: SettingsTestScalar | null; project?: SettingsTestScalar | null },
  effective: { value: SettingsTestScalar; origins: string[]; environmentVariable?: string } = { value: defaultValue, origins: ['default'] },
  fileScopes = ['global', 'project']) {
  return { fileScopes, ...layers, defaultValue, effective };
}

function unconfiguredRuntimeSettings(projectSelected: boolean) {
  const layers = projectSelected ? { global: null, project: null } : { global: null };
  return { status: 'resolved', fields: {
    'companion.enabled': savedSetting(false, layers),
    'companion.review_mode': savedSetting('completion', layers),
    'companion.fix_policy': savedSetting('single', layers),
    'loop_analysis.enabled': savedSetting(false, layers),
  } };
}

function editableConfigSettings(concurrency: number, scope: 'global' | 'project') {
  const draftField = (key: string, draftValue: SettingsTestScalar | null, schema: { type: string; minimum?: number; maximum?: number }) => ({
    key, draftValue, schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', ...schema },
  });
  return [
    draftField('concurrency', concurrency, { type: 'integer', minimum: 1, maximum: 10 }),
    draftField('task_poll_interval_ms', null, { type: 'integer', minimum: 100, maximum: 5000 }),
    draftField('interactive_preview_steps', null, { type: 'integer', minimum: 0, maximum: 10 }),
    draftField('minimal_output', null, { type: 'boolean' }),
    ...(scope === 'global' ? [draftField('notification_sound', null, { type: 'boolean' })] : []),
  ];
}

it('sends only allowed Settings values to the provider and leaves files unchanged until the normal save', async () => {
  const path = join(directory, 'config.yaml');
  const source = '# Parallel jobs\nprovider: mock\nconcurrency: 2 # Keep this note\nopenai_api_key: test-key-value\nworktree_dir: /private/test-worktree\n';
  await writeFile(path, source);
  const project = await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'ui' });
  await mkdir(join(repository, '.takt'), { recursive: true });
  const localPath = join(repository, '.takt', 'config.yaml');
  await writeFile(localPath, 'concurrency: 8\n');
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const query = '?scope=global&file=config.yaml';
  const settingsUrl = `${origin}/api/settings/yaml${query}`;
  const snapshot = z.object({ content: z.string(), revision: z.string() }).parse(await (await fetch(settingsUrl, { headers })).json());
  const send = (content: string, requestHeaders = headers) => fetch(`${origin}/api/settings/chat${query}&project=${encodeURIComponent(project.id)}`, {
    method: 'POST', headers: requestHeaders, body: JSON.stringify({
      content, revision: snapshot.revision, message: '並列実行数は？\nopenai_api_key: typed-message-key',
      history: [{ role: 'user', text: 'openai_api_key: typed-key-value' }],
    }),
  });
  const reply = (changes: readonly { key: string; value: unknown }[]) => ({
    persona: 'settings-editor', content: '', status: 'done' as const, timestamp: new Date(),
    structuredOutput: { message: '並列実行数について', changes: changes.map((change) => ({ scope: 'global', file: 'config.yaml', ...change })) },
  });
  const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent')
    .mockImplementationOnce(async (_system, _prompt, _schema, options) => {
      expect(await readdir(options.cwd)).toEqual([]);
      return reply([]);
    })
    .mockResolvedValueOnce(reply([{ key: 'openai_api_key', value: 'other' }]))
    .mockResolvedValueOnce(reply([{ key: 'concurrency', value: 11 }]))
    .mockResolvedValueOnce({ ...reply([]), structuredOutput: { message: '別のプロジェクトを変更します。',
      changes: [{ scope: 'project', file: 'config.yaml', key: 'concurrency', value: 3 }] } })
    .mockResolvedValueOnce(reply([{ key: 'concurrency', value: 5 }]));
  try {
    expect((await send(source, { ...headers, 'X-TAKT-Web-Token': 'invalid' })).status).toBe(403);
    const answer = await send(source + 'extra_field: arbitrary-private-value\n');
    expect(answer.status).toBe(200);
    await expect(answer.json()).resolves.toEqual({ message: '並列実行数について', proposal: null });

    const [, prompt, , options] = agent.mock.calls[0]!;
    expect(JSON.parse(prompt)).toStrictEqual({
      file: 'config.yaml', scope: 'global', guide: JSON.parse(JSON.stringify(settingsFields('config.yaml', 'global'))),
      editableFields: editableConfigSettings(2, 'global'),
      savedSettings: {
        evaluation: 'global_baseline_without_project',
        'config.yaml': { status: 'resolved', fields: {
          concurrency: savedSetting(1, { global: 2 }, { value: 2, origins: ['global'] }),
          task_poll_interval_ms: savedSetting(500, { global: null }),
          interactive_preview_steps: savedSetting(3, { global: null }),
          minimal_output: savedSetting(false, { global: null }),
          notification_sound: savedSetting(true, { global: null }, undefined, ['global']),
        } },
        'runtime.yaml': unconfiguredRuntimeSettings(false),
      },
      message: '並列実行数は？\nopenai_api_key: [REDACTED]', history: [{ role: 'user', text: 'openai_api_key: [REDACTED]' }],
    });
    for (const privateValue of ['test-key-value', '/private/test-worktree', 'Keep this note', 'extra_field', 'arbitrary-private-value',
      'typed-message-key', 'typed-key-value', directory, repository, project.id]) {
      expect(prompt).not.toContain(privateValue);
    }
    expect(options.cwd).not.toBe(directory);
    await expect(readdir(options.cwd)).rejects.toMatchObject({ code: 'ENOENT' });

    expect((await send(source)).status).toBe(422);
    expect((await send(source)).status).toBe(422);
    expect((await send(source)).status).toBe(422);
    const unsaved = source + 'director:\n    patrol_interval: 9007199254740993\nminimal_output: true\n';
    const result = await send(unsaved);
    expect(result.status).toBe(200);
    const edited = unsaved.replace('concurrency: 2', 'concurrency: 5');
    await expect(result.json()).resolves.toEqual({ message: '並列実行数について', proposal: { content: edited,
      changes: [{ key: 'concurrency', before: 2, after: 5 }] } });
    expect(await readFile(path, 'utf8')).toBe(source);
    expect(await readFile(localPath, 'utf8')).toBe('concurrency: 8\n');
    expect((await fetch(settingsUrl, { method: 'POST', headers, body: JSON.stringify({ ...snapshot, content: edited }) })).status).toBe(200);
    expect(await readFile(path, 'utf8')).toBe(edited);
  } finally { agent.mockRestore(); }
});

it('resolves saved Settings from the checked snapshots and keeps them distinct from the draft', async () => {
  const globalPath = join(directory, 'config.yaml');
  const globalConfig = 'provider: mock\nconcurrency: 2\ntask_poll_interval_ms: 700\nnotification_sound: false\n';
  const updatedGlobal = globalConfig.replace('task_poll_interval_ms: 700', 'task_poll_interval_ms: 900');
  await writeFile(globalPath, globalConfig);
  const projectDirectory = join(directory, 'settings-private-project');
  const configDirectory = join(projectDirectory, '.takt');
  await mkdir(configDirectory, { recursive: true });
  const project = await registerProject({ globalConfigDirectory: directory, projectDirectory, command: 'ui' });
  const path = join(configDirectory, 'config.yaml');
  const source = 'concurrency: 4\ninteractive_preview_steps: 2\nanalytics: { events_path: /private/project-setting }\n';
  await writeFile(path, source);
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const query = new URLSearchParams({ scope: 'project', file: 'config.yaml', project: project.id });
  vi.stubEnv('TAKT_INTERACTIVE_PREVIEW_STEPS', '5');
  const checkedPath = await realpath(globalPath);
  const readPrivateFile = privateFiles.readPrivateFile;
  let replacedGlobal = false;
  const reader = vi.spyOn(privateFiles, 'readPrivateFile').mockImplementation(async (file, ...args) => {
    const bytes = await readPrivateFile(file, ...args);
    if (file === checkedPath && !replacedGlobal) {
      replacedGlobal = true;
      await writeFile(globalPath, updatedGlobal);
    }
    return bytes;
  });
  const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockResolvedValue({
    persona: 'settings-editor', content: '', status: 'done', timestamp: new Date(),
    structuredOutput: { message: '保存済みと下書きの設定を確認しました。', changes: [] },
  });
  const consult = async () => {
    const snapshot = z.object({ content: z.string(), revision: z.string() })
      .parse(await (await fetch(`${origin}/api/settings/yaml?${query}`, { headers })).json());
    const response = await fetch(`${origin}/api/settings/chat?${query}`, { method: 'POST', headers,
      body: JSON.stringify({ ...snapshot, content: 'concurrency: 9\n',
        message: '並列実行数とプレビュー数はなぜ今の値ですか？\nopenai_api_key: typed-project-message',
        history: [{ role: 'user', text: 'token: typed-project-history' }] }) });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ proposal: null });
  };
  const expectedPrompt = (concurrency: number, pollInterval: number) => ({
    file: 'config.yaml', scope: 'project', guide: JSON.parse(JSON.stringify(settingsFields('config.yaml', 'project'))),
    editableFields: editableConfigSettings(9, 'project'),
    savedSettings: {
      evaluation: 'selected_project',
      'config.yaml': { status: 'resolved', fields: {
        concurrency: savedSetting(1, { global: 2, project: concurrency }, { value: concurrency, origins: ['project'] }),
        task_poll_interval_ms: savedSetting(500, { global: pollInterval, project: null }, { value: pollInterval, origins: ['global'] }),
        interactive_preview_steps: savedSetting(3, { global: null, project: 2 }, { value: 5, origins: ['environment'],
          environmentVariable: 'TAKT_INTERACTIVE_PREVIEW_STEPS' }),
        minimal_output: savedSetting(false, { global: null, project: null }),
        notification_sound: savedSetting(true, { global: false }, { value: false, origins: ['global'] }, ['global']),
      } },
      'runtime.yaml': unconfiguredRuntimeSettings(true),
    },
    message: '並列実行数とプレビュー数はなぜ今の値ですか？\nopenai_api_key: [REDACTED]',
    history: [{ role: 'user', text: 'token: [REDACTED]' }],
  });
  try {
    await consult();
    expect(replacedGlobal).toBe(true);
    const [, prompt] = agent.mock.calls[0]!;
    expect(JSON.parse(prompt)).toStrictEqual(expectedPrompt(4, 700));
    for (const value of [projectDirectory, project.id, '/private/project-setting', 'typed-project-message', 'typed-project-history']) {
      expect(prompt).not.toContain(value);
    }

    const externalEdit = source.replace('concurrency: 4', 'concurrency: 6');
    await writeFile(path, externalEdit);
    await consult();
    expect(JSON.parse(agent.mock.calls[1]![1])).toStrictEqual(expectedPrompt(6, 900));
    expect(await readFile(path, 'utf8')).toBe(externalEdit);
    expect(await readFile(globalPath, 'utf8')).toBe(updatedGlobal);
  } finally { reader.mockRestore(); agent.mockRestore(); vi.unstubAllEnvs(); }
});

it('reports the winning runtime policies and refuses changes targeting another file', async () => {
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\n');
  const globalRuntime = 'version: 1\ncompanion: { enabled: false, review_mode: live }\nloop_analysis: { enabled: false }\n';
  await writeFile(join(directory, 'runtime.yaml'), globalRuntime);
  const projectDirectory = join(directory, 'project-runtime-policy');
  const configDirectory = join(projectDirectory, '.takt');
  await mkdir(configDirectory, { recursive: true });
  const project = await registerProject({ globalConfigDirectory: directory, projectDirectory, command: 'ui' });
  const path = join(configDirectory, 'runtime.yaml');
  const source = 'version: 1\ncompanion: { enabled: true, fix_policy: loop }\nloop_analysis: { enabled: true, output: pr-comment }\n';
  await writeFile(path, source);
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const query = new URLSearchParams({ scope: 'project', file: 'runtime.yaml', project: project.id });
  const snapshot = z.object({ content: z.string(), revision: z.string() })
    .parse(await (await fetch(`${origin}/api/settings/yaml?${query}`, { headers })).json());
  const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockResolvedValue({
    persona: 'settings-editor', content: '', status: 'done', timestamp: new Date(),
    structuredOutput: { message: '別のファイルで変更します。', changes: [
      { scope: 'project', file: 'config.yaml', key: 'companion.enabled', value: true },
    ] },
  });
  try {
    const response = await fetch(`${origin}/api/settings/chat?${query}`, { method: 'POST', headers,
      body: JSON.stringify({ ...snapshot, message: 'なぜコンパニオンが有効にならない？', history: [] }) });
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.not.toHaveProperty('proposal');
    const [, prompt] = agent.mock.calls[0]!;
    expect(JSON.parse(prompt).savedSettings['runtime.yaml']).toMatchObject({ status: 'resolved', fields: {
      'companion.enabled': { global: false, project: true, effective: { value: false, origins: ['global'] } },
      'companion.review_mode': { global: 'live', project: null, effective: { value: 'live', origins: ['global'] } },
      'companion.fix_policy': { global: null, project: 'loop', effective: { value: 'loop', origins: ['project'] } },
      'loop_analysis.enabled': { global: false, project: true, effective: { value: true, origins: ['project'] } },
    } });
    expect(await readFile(path, 'utf8')).toBe(source);
    expect(await readFile(join(directory, 'runtime.yaml'), 'utf8')).toBe(globalRuntime);
  } finally { agent.mockRestore(); }
});

it('previews a missing project runtime file and rejects a revision changed during Settings chat', async () => {
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\n');
  const projectDirectory = join(directory, 'sample-project');
  await mkdir(join(projectDirectory, '.takt'), { recursive: true });
  const project = await registerProject({ globalConfigDirectory: directory, projectDirectory, command: 'ui' });
  const path = join(projectDirectory, '.takt', 'runtime.yaml');
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const query = new URLSearchParams({ scope: 'project', file: 'runtime.yaml', project: project.id });
  const send = (content = '---\n# Runtime note\n... # End note\n') => fetch(`${origin}/api/settings/chat?${query}`, { method: 'POST', headers, body: JSON.stringify({
    content, revision: 'missing', message: '反復ループの分析を有効にして', history: [],
  }) });
  const answer = { persona: 'settings-editor', content: '', status: 'done' as const, timestamp: new Date(),
    structuredOutput: { message: '反復ループの分析を有効にします。',
      changes: [{ scope: 'project', file: 'runtime.yaml', key: 'loop_analysis.enabled', value: true }] } };
  const external = 'version: 1\nloop_analysis:\n  enabled: false\n';
  const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockResolvedValueOnce(answer).mockResolvedValueOnce(answer)
    .mockImplementationOnce(async () => { await writeFile(path, external); return answer; });
  try {
    const response = await send();
    expect(response.status).toBe(200);
    const reply = z.object({ proposal: z.object({ content: z.string(), changes: z.array(z.unknown()) }) }).parse(await response.json());
    expect(parseDocument(reply.proposal.content).toJS()).toEqual({ version: 1, loop_analysis: { enabled: true } });
    expect(reply.proposal.content).toContain('# Runtime note');
    expect(reply.proposal.content).toContain('# End note');
    expect(reply.proposal.changes).toEqual([{ key: 'version', before: null, after: 1 }, { key: 'loop_analysis.enabled', before: null, after: true }]);

    const inline = '\uFEFFversion: 1\r\nloop_analysis: { output: file } # Note\r\n';
    const nested = await send(inline);
    expect(nested.status).toBe(200);
    await expect(nested.json()).resolves.toMatchObject({ proposal: {
      content: inline.replace('{ output:', '{ enabled: true, output:'),
      changes: [{ key: 'loop_analysis.enabled', before: null, after: true }],
    } });
    await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await send()).status).toBe(409);
    expect(await readFile(path, 'utf8')).toBe(external);
  } finally { agent.mockRestore(); }
});

it('aborts the Settings provider when the HTTP client cancels a conversation turn', async () => {
  const path = join(directory, 'config.yaml');
  const source = 'provider: mock\nconcurrency: 2\n';
  await writeFile(path, source);
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const query = '?scope=global&file=config.yaml';
  const snapshot = z.object({ content: z.string(), revision: z.string() }).parse(await (await fetch(`${origin}/api/settings/yaml${query}`, { headers })).json());
  const started = deferred<string>();
  const aborted = deferred<void>();
  const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockImplementationOnce(async (_system, _prompt, _schema, options) => {
    const signal = options.abortSignal;
    if (signal === undefined) throw new Error('Missing Settings chat cancellation signal');
    const result = new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason); }, { once: true });
    });
    started.resolve(options.cwd);
    return result;
  });
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3_000)]);
  const response = fetch(`${origin}/api/settings/chat${query}`, { method: 'POST', headers, signal, body: JSON.stringify({
    ...snapshot, message: '並列実行数は？', history: [],
  }) }).catch((error: unknown) => error);
  try {
    const cwd = await Promise.race([started.promise, response.then(() => { throw new Error('The provider did not start'); })]);
    controller.abort();
    expect(await response).toMatchObject({ name: 'AbortError' });
    await aborted.promise;
    await vi.waitFor(async () => { await expect(readdir(cwd)).rejects.toMatchObject({ code: 'ENOENT' }); });
    expect(await readFile(path, 'utf8')).toBe(source);
  } finally {
    controller.abort();
    agent.mockRestore();
  }
});

it('reports inherited YAML merge values without allowing a Settings chat proposal to edit them', async () => {
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\n');
  const path = join(directory, 'runtime.yaml');
  const source = '%YAML 1.1\n---\nversion: 1\ncompanion:\n  <<: {enabled: false, review_mode: completion}\n';
  await writeFile(path, source);
  expect(parseDocument(source).toJS()).toMatchObject({ companion: { enabled: false, review_mode: 'completion' } });
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const query = '?scope=global&file=runtime.yaml';
  const snapshot = z.object({ content: z.string(), revision: z.string() }).parse(await (await fetch(`${origin}/api/settings/yaml${query}`, { headers })).json());
  const send = () => fetch(`${origin}/api/settings/chat${query}`, { method: 'POST', headers, body: JSON.stringify({
    ...snapshot, message: 'コンパニオンレビューを有効にして', history: [],
  }) });
  const answer = { persona: 'settings-editor', content: '', status: 'done' as const, timestamp: new Date() };
  const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent')
    .mockResolvedValueOnce({ ...answer, structuredOutput: { message: 'コンパニオンレビューの設定について', changes: [] } })
    .mockResolvedValueOnce({ ...answer, structuredOutput: { message: '設定の変更案',
      changes: [{ scope: 'global', file: 'runtime.yaml', key: 'companion.enabled', value: true }] } });
  try {
    const response = await send();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ proposal: null });
    const [, prompt] = agent.mock.calls[0]!;
    const input = JSON.parse(prompt);
    expect(input.editableFields).toEqual([expect.objectContaining({ key: 'loop_analysis.enabled', draftValue: null })]);
    expect(input.savedSettings['runtime.yaml'].fields['companion.enabled'].effective).toEqual({ value: false, origins: ['global'] });

    const rejected = await send();
    expect(rejected.status).toBe(422);
    await expect(rejected.json()).resolves.not.toHaveProperty('proposal');
    expect(await readFile(path, 'utf8')).toBe(source);
  } finally { agent.mockRestore(); }
});

it('keeps unsupported paths out of the editable Workflow list', async () => {
  const headers = { 'X-TAKT-Web-Token': token };
  const workflowDirectory = join(directory, 'workflows');
  await mkdir(join(workflowDirectory, 'team'), { recursive: true });
  await writeFile(join(workflowDirectory, 'team', 'review.yaml'), 'name: review\n');
  if (process.platform !== 'win32') {
    await mkdir(join(workflowDirectory, 'team:other'));
    await writeFile(join(workflowDirectory, 'team:review.yaml'), 'name: review\n');
    await writeFile(join(workflowDirectory, 'team:other', 'review.yaml'), 'name: review\n');
  }
  const base = `${origin}/api/workflow-editor?scope=global`;
  await expect((await fetch(base, { headers })).json()).resolves.toEqual({ files: ['team/review.yaml'] });
  expect((await fetch(base + '&file=team/review.yaml', { headers })).status).toBe(200);
});

it('returns the editor capacity error for an oversized existing Workflow', async () => {
  const headers = { 'X-TAKT-Web-Token': token };
  const workflowDirectory = join(directory, 'workflows');
  await mkdir(workflowDirectory, { recursive: true });
  await writeFile(join(workflowDirectory, 'large.yaml'), Buffer.alloc(256 * 1024 + 1));
  const response = await fetch(`${origin}/api/workflow-editor?scope=global&file=large.yaml`, { headers });
  expect(response.status).toBe(413);
  await expect(response.json()).resolves.toEqual({ error: 'Workflow は 256 KiB まで編集できます。' });
});

it('validates callable return rules before saving a new Workflow', async () => {
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const url = `${origin}/api/workflow-editor?scope=global&file=returns.yaml`;
  const save = (content: string) => fetch(url, { method: 'POST', headers, body: JSON.stringify({ content, revision: 'missing' }) });
  const content = 'name: returns\nsteps:\n  - name: step1\n    rules:\n      - condition: done\n        return: ok\n';
  const rejected = await save(content);
  expect(rejected.status).toBe(422);
  await expect(readFile(join(directory, 'workflows', 'returns.yaml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  const callable = 'subworkflow:\n  callable: true\n  returns: [ok]\n' + content;
  expect((await save(callable)).status).toBe(200);
  expect(await readFile(join(directory, 'workflows', 'returns.yaml'), 'utf8')).toBe(callable);
});

it('creates and updates a Workflow with a long valid filename', async () => {
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const file = 'long-'.padEnd(232, 'a') + '.yaml';
  const url = `${origin}/api/workflow-editor?scope=global&file=${file}`;
  const save = (content: string, revision: string) => fetch(url,
    { method: 'POST', headers, body: JSON.stringify({ content, revision }) });
  const content = 'name: long\nsteps:\n  - name: step1\n    rules:\n      - condition: done\n        next: COMPLETE\n';
  const created = await save(content, 'missing');
  expect(created.status).toBe(200);
  const { revision } = z.object({ revision: z.string() }).parse(await created.json());
  const updated = '# Updated\n' + content;
  expect((await save(updated, revision)).status).toBe(200);
  expect(await readFile(join(directory, 'workflows', file), 'utf8')).toBe(updated);
});

it.each([false, true])('reports a Workflow publication warning and returns the verified revision (existing: %s)', async (existing) => {
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const url = `${origin}/api/workflow-editor?scope=global&file=published.yaml`;
  const path = join(directory, 'workflows', 'published.yaml');
  const content = 'name: published\nsteps:\n  - name: step1\n    rules:\n      - condition: done\n        next: COMPLETE\n';
  const save = (content: string, revision: string) => fetch(url,
    { method: 'POST', headers, body: JSON.stringify({ content, revision }) });
  const originalRevision = existing ? createHash('sha256').update(content).digest('hex') : 'missing';
  if (existing) {
    await mkdir(join(directory, 'workflows'), { recursive: true });
    await writeFile(path, content);
  }
  const write = privateFiles.writePrivateFile;
  const publish = vi.spyOn(privateFiles, 'writePrivateFile').mockImplementationOnce(async (...args) => {
    await write(...args);
    throw new privateFiles.PrivateFileWriteError(true, new Error('Directory synchronization failed'));
  });
  try {
    const edited = '# Edited\n' + content;
    const response = await save(edited, originalRevision);
    expect(response.status).toBe(200);
    const result = z.object({ content: z.string(), revision: z.string(), warning: z.string() }).parse(await response.json());
    expect(result.content).toBe(edited);
    expect(result.revision).toBe(createHash('sha256').update(edited).digest('hex'));
    expect(await readFile(path, 'utf8')).toBe(edited);
    const next = '# Next\n' + edited;
    expect((await save(next, result.revision)).status).toBe(200);
    expect(await readFile(path, 'utf8')).toBe(next);
  } finally { publish.mockRestore(); }
});

it.each([1, 2])('keeps a published Workflow editable after %s failed lock release attempts', async (failures) => {
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const url = `${origin}/api/workflow-editor?scope=global&file=locked.yaml`;
  const path = join(directory, 'workflows', 'locked.yaml');
  const lockPath = join(directory, 'web-ui', 'workflow-editor.lock');
  const content = 'name: locked\nsteps:\n  - name: step1\n    rules:\n      - condition: done\n        next: COMPLETE\n';
  const save = (content: string, revision: string) => fetch(url,
    { method: 'POST', headers, body: JSON.stringify({ content, revision }) });
  const resultSchema = z.object({ content: z.string(), revision: z.string(), warning: z.string().optional() });
  const fault = { path: lockPath, failures };
  doubles.workflowLockRelease = fault;
  try {
    const response = await save(content, 'missing');
    expect(response.status).toBe(200);
    const result = resultSchema.parse(await response.json());
    expect(result.content).toBe(content);
    expect(result.revision).toBe(createHash('sha256').update(content).digest('hex'));
    expect(await readFile(path, 'utf8')).toBe(content);
    expect(fault.failures).toBe(0);
    if (failures === 1) {
      expect(result.warning).toBeUndefined();
      await expect(readFile(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      expect(result.warning).toMatch(/Workflow の内容は反映されました/u);
      await expect(readFile(lockPath)).resolves.toBeDefined();
    }

    const next = '# Next\n' + content;
    const nextResponse = await save(next, result.revision);
    expect(nextResponse.status).toBe(200);
    expect(resultSchema.parse(await nextResponse.json())).toEqual({
      content: next, revision: createHash('sha256').update(next).digest('hex'),
    });
    expect(await readFile(path, 'utf8')).toBe(next);
    await expect(readFile(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { doubles.workflowLockRelease = undefined; }
});

it('requires reloading a Workflow when it cannot verify a reported publication', async () => {
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const url = `${origin}/api/workflow-editor?scope=global&file=unknown-publication.yaml`;
  const path = join(directory, 'workflows', 'unknown-publication.yaml');
  const content = 'name: publication\nsteps:\n  - name: step1\n    rules:\n      - condition: done\n        next: COMPLETE\n';
  const external = '# Different persisted content\n' + content;
  await mkdir(join(directory, 'workflows'), { recursive: true });
  await writeFile(path, external);
  const publish = vi.spyOn(privateFiles, 'writePrivateFile')
    .mockRejectedValueOnce(new privateFiles.PrivateFileWriteError(true, new Error('Directory synchronization failed')));
  try {
    const revision = createHash('sha256').update(external).digest('hex');
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ content, revision }) });
    expect(response.status).toBe(409);
    expect(await readFile(path, 'utf8')).toBe(external);
  } finally { publish.mockRestore(); }
});

it('preserves a Workflow file created externally during new file publication', async () => {
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const url = `${origin}/api/workflow-editor?scope=global&file=concurrent.yaml`;
  const draft = z.object({ content: z.string(), revision: z.string() })
    .parse(await (await fetch(`${url}&draft=1`, { headers })).json());
  const target = join(await realpath(directory), 'workflows', 'concurrent.yaml');
  const external = '# Created externally\n' + draft.content;
  const write = privateFiles.writePrivateFile;
  const publication = vi.spyOn(privateFiles, 'writePrivateFile').mockImplementation((path, content, signal, options) => {
    if (path !== target || options === undefined) return write(path, content, signal, options);
    return write(path, content, signal, { ...options, async beforePublish() {
      await options.beforePublish?.();
      await writeFile(target, external, { flag: 'wx' });
    } });
  });
  try {
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(draft) });
    expect(response.status).toBe(409);
    expect(await readFile(target, 'utf8')).toBe(external);
    expect(await readdir(join(directory, 'workflows'))).toEqual(['concurrent.yaml']);
  } finally { publication.mockRestore(); }
});

it('invalidates settings caches when a write fails after publishing new YAML', async () => {
  const path = join(await realpath(directory), 'config.yaml');
  await writeFile(path, 'concurrency: 2\n');
  invalidateGlobalConfigCache();
  expect(loadGlobalConfig().concurrency).toBe(2);
  const write = privateFiles.writePrivateFile;
  const publish = vi.spyOn(privateFiles, 'writePrivateFile').mockImplementation(async (...args) => {
    await write(...args);
    if (args[0] === path) throw new Error('Storage reported an error after publication');
  });
  try {
    await expect(updateSettingsYaml({ scope: 'global', directory, file: 'config.yaml' }, directory,
      AbortSignal.timeout(5_000), () => 'concurrency: 4\n')).rejects.toThrow('after publication');
    expect(await readFile(path, 'utf8')).toBe('concurrency: 4\n');
    expect(loadGlobalConfig().concurrency).toBe(4);
  } finally { publish.mockRestore(); }
});

it.each([
  { scope: 'global', file: 'config.yaml', valid: '# Global settings\nconcurrency: 4  # inherited\n', invalid: 'concurrency: 11\n' },
  { scope: 'global', file: 'runtime.yaml', valid: '# Global runtime\nversion: 1\n', invalid: 'version: 2\n' },
  { scope: 'project', file: 'runtime.yaml', valid: '# Project runtime\nversion: 1\ncompanion:\n  enabled: false\n', invalid: 'version: 2\n' },
])('edits settings YAML for $scope $file without changing another scope', async ({ scope, file, valid, invalid }) => {
  const project = await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'ui' });
  const headers = { 'Content-Type': 'application/json', 'X-TAKT-Web-Token': token };
  const params = new URLSearchParams({ scope, file });
  if (scope === 'project') params.set('project', project.id);
  const url = `${origin}/api/settings/yaml?${params}`;
  const path = scope === 'global' ? join(directory, file) : join(repository, '.takt', file);
  const save = (content: string, revision: string) => fetch(url, {
    method: 'POST', headers, body: JSON.stringify({ content, revision }),
  });

  expect((await fetch(url)).status).toBe(403);
  const response = await fetch(url, { headers });
  expect(response.headers.get('cache-control')).toBe('no-store');
  const snapshot = z.object({ content: z.string(), revision: z.string() }).parse(await response.json());
  expect((await save(invalid, snapshot.revision)).status).toBe(422);
  const saved = await save(valid, snapshot.revision);
  expect(saved.status).toBe(200);
  const result = z.object({ content: z.string(), revision: z.string() }).parse(await saved.json());
  expect(result.content).toBe(valid);
  expect(await readFile(path, 'utf8')).toBe(valid);
  expect((await save(valid, snapshot.revision)).status).toBe(409);

  const otherPath = scope === 'global' ? join(repository, '.takt', file) : join(directory, file);
  await expect(readFile(otherPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  const invalidFile = new URL(url);
  invalidFile.searchParams.set('file', '../config.yaml');
  expect((await fetch(invalidFile, { headers })).status).toBe(400);
  if (scope === 'global' && file === 'config.yaml') {
    const inherited = await fetch(`${origin}/api/settings/concurrency?project=${project.id}`, { headers });
    await expect(inherited.json()).resolves.toEqual({ concurrency: null, inputConcurrency: 4 });
  }
});

it('protects daemon restart and waits for a new runtime generation', async () => {
  const url = `${origin}/api/settings/daemon/restart`;
  const request = (authenticated: boolean) => fetch(url, { method: 'POST', body: '{}', headers: {
    'Content-Type': 'application/json', ...(authenticated ? { 'X-TAKT-Web-Token': token } : {}),
  } });
  expect((await request(false)).status).toBe(403);
  expect((await request(true)).status).toBe(409);

  await ipc.close();
  const generation = randomUUID();
  const started = deferred<void>();
  let restarting: Promise<void> | undefined;
  let busy = true;
  ipc = await createConversationIpcServer(directory, owner, fixture.input, false, undefined, {
    generation: () => generation,
    prepare: () => !busy,
    restart() {
      restarting ??= (async () => {
        await ipc.close();
        await started.promise;
        ipc = await createConversationIpcServer(directory, owner, fixture.input, false, undefined, {
          generation: () => successor, prepare: () => false, restart() {},
        });
      })();
    },
  });
  const successor = randomUUID();
  expect((await request(true)).status).toBe(409);
  expect(restarting).toBeUndefined();
  busy = false;
  const response = request(true);
  try {
    await vi.waitFor(() => expect(restarting).toBeDefined());
    started.resolve();
    await restarting;
    await expect((await response).json()).resolves.toEqual({ restarted: true });
  } finally {
    started.resolve();
    await response;
  }
});

function json(path: 'state'): Promise<State>;
function json(path: 'state?board=1'): Promise<State>;
function json(path: `state?${string}`): Promise<State & { conversation: NonNullable<State['conversation']> }>;
function json(path: 'workers'): Promise<Workers>;
function json(path: `log?${string}`): Promise<Logs>;
function json(path: `operation?${string}`): Promise<Operation>;
async function json(path: string): Promise<unknown> {
  const response = await api(path);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}

async function readyConversationState(target = 'director', withNotices = false) {
  return vi.waitFor(async () => {
    const state = await json(`state?target=${target}`);
    expect(state.conversation.historyStatus).toBeUndefined();
    if (withNotices) expect(state.preparedNotices).toBeDefined();
    return state;
  });
}

function readyDirectorNoticeState() { return readyConversationState('director', true); }

async function openTui(assignment: Parameters<typeof conversationId>[0], overrides?: AssistantCliOverrides) {
  const tui = new ConversationIpcClient(assignment, overrides, { reconnect: false });
  clients.push(tui);
  await tui.connect();
  await vi.waitFor(() => expect(tui.getSnapshot().readStatus).toBe('complete'));
  return tui;
}

it('opens Director by default, serves Viewer and protects Director APIs with the Web session', async () => {
  const app = await fetch(origin);
  expect(app.status).toBe(200);
  const html = await app.text();
  const script = html.match(/<script[^>]*src="(\/director\.js)"/u)?.[1];
  expect(script).toBeDefined();
  expect((await fetch(origin + script)).status).toBe(200);

  const viewer = await fetch(`${origin}/viewer`);
  expect(viewer.status).toBe(200);
  const viewerHtml = await viewer.text();
  expect(viewerHtml).toContain('id="viewer-screen"');
  expect(viewerHtml).toMatch(/<a[^>]*href="\/"[^>]*>Director<\/a>/u);

  const directLink = await fetch(`${origin}/director`);
  expect(directLink.status).toBe(200);
  expect(await directLink.text()).toContain('src="/director.js"');

  expect((await fetch(`${origin}/api/director/state`)).status).toBe(403);
  expect((await fetch(`${origin}/api/director/commands`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://other.example', 'X-TAKT-Web-Token': token },
    body: JSON.stringify({ kind: 'message', target: 'director', text: 'test' }),
  })).status).toBe(403);
});

it.each(['missing', 'expired', 'stale identity'] as const)(
  'keeps a running owner with unavailable IPC and a %s startup record, then reattaches after IPC recovery', async (record) => {
    await json('state');
    await ipc.close();
    if (record !== 'missing') {
      const identity = record === 'stale identity' ? { startTime: `${owner.identity.startTime}-previous` } : owner.identity;
      const expiresAt = Date.now() + (record === 'expired' ? -1 : 300_000);
      await writeFile(join(directory, 'daemon-startup.json'), JSON.stringify({ pid: owner.pid, identity, expiresAt }));
    }

    const unavailable = await api('state');
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: expect.stringContaining('再試行') });
    expect(await readDaemonOwner(directory)).toEqual(owner);

    ipc = await createConversationIpcServer(directory, owner, fixture.input);
    expect((await json('state')).inventory.incomplete).toBe(false);
  },
);

async function saveBoardRun(root: string, runSlug: string, workflow: string): Promise<string> {
  const path = join(root, '.takt', 'runs', runSlug);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'meta.json'), JSON.stringify({
    runSlug, task: 'private-task-instructions', workflow, status: 'running', startTime: '2026-11-02T10:00:00Z',
    reportDirectory: '.takt/runs/' + runSlug + '/reports', logsDirectory: '.takt/runs/' + runSlug + '/logs',
  }));
  return path;
}

function changeAfterDirectorSnapshot(change: () => Promise<unknown>) {
  const original = fixture.input.snapshot.bind(fixture.input);
  return vi.spyOn(fixture.input, 'snapshot').mockImplementationOnce((id, request) => original(id, {
    enqueueSnapshot(read) {
      request?.enqueueSnapshot?.({ ...read, items: (async function* () {
        yield* read.items;
        await change();
      })() });
    },
  }));
}

it('projects Board tasks without reading logs or exposing task instructions or workflow paths', async () => {
  const store = new GoalStore(repository);
  const base = goalRecord();
  const completion = {
    goalBranch: base.branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'Verified', instructions: [],
    changeSummary: { filesChanged: 1, additions: 1, deletions: 0, files: [], truncated: false, totalsTruncated: false },
  };
  const [running, finishing, queued, waiting, merging] = await Promise.all([
    store.create(base),
    store.create({ ...base, id: randomUUID(), status: 'awaiting_merge', completion }),
    store.create({ ...base, id: randomUUID(), status: 'awaiting_merge', completion }),
    store.create({ ...base, id: randomUUID() }),
    store.create({ ...base, id: randomUUID(), status: 'awaiting_merge', completion }),
  ]);
  const clone = join(repository, '.takt', 'worktrees', 'fixture');
  const run = await saveBoardRun(clone, 'running-fixture', '\u001b[35mfrontend\u001b[0m/build');
  await symlink(alternateRepository, join(run, 'logs'), 'dir');
  await saveBoardRun(repository, 'finishing-fixture', 'C:\\internal\\finishing-workflow');
  await new GoalStore(alternateRepository).create({ ...goalRecord(), id: running.id });
  const task = (name: string, goal_id: string | undefined, status: 'running' | 'pending' | 'completed', details = {}) => ({
    name, goal_id, status, created_at: '2026-11-02T10:00:00Z', started_at: null, completed_at: null, ...details,
  });
  const tasks = [
    task('second-in-queue', running.id, 'pending'),
    task('merge-named-task', running.id, 'running', { merge_task: false, workflow: '/private/workflows/simple.yaml',
      worktree: true, worktree_path: clone, run_slug: 'running-fixture' }),
    task('ordinary-work', finishing.id, 'running'),
    task('push-branch', finishing.id, 'running', { merge_task: true, workflow: 'finish.yaml',
      worktree: true, worktree_path: clone, run_slug: 'finishing-fixture' }),
    task('queued-task', queued.id, 'pending', { merge_task: true, workflow: 'test-workflow' }),
    task('previous-task', waiting.id, 'completed'),
    task('different-goal-task', randomUUID(), 'running'),
    task('standalone-task', undefined, 'pending'),
  ];
  const filename = join(repository, '.takt', 'tasks.yaml');
  await writeFile(filename, stringify({ tasks }));

  expect((await json('state')).inventory.goals.every(({ activity }) => activity === undefined)).toBe(true);
  const board = await json('state?board=1');
  const byGoal = new Map(board.inventory.goals.filter(({ repository }) => repository === 'project').map((goal) => [goal.goalId, goal]));
  expect(byGoal.get(running.id)).toMatchObject({ lane: 'work', activity: { status: 'running',
    tasks: [{ name: 'merge-named-task', workflow: 'frontend/build' }, { name: 'second-in-queue' }] } });
  expect(byGoal.get(finishing.id)?.lane).toBe('work');
  expect(byGoal.get(finishing.id)?.activity).toEqual({ status: 'finishing', tasks: [
    { id: expect.any(String), name: 'push-branch' }, { id: expect.any(String), name: 'ordinary-work' },
  ] });
  expect(byGoal.get(queued.id)?.activity).toEqual({ status: 'queued', tasks: [{ id: expect.any(String), name: 'queued-task' }] });
  expect(byGoal.get(waiting.id)?.activity).toEqual({ status: 'waiting' });
  expect(byGoal.get(merging.id)).toMatchObject({ lane: 'work', activity: { status: 'waiting' } });
  expect(board.inventory.goals.find(({ repository }) => repository === 'alternate')?.activity).toEqual({ status: 'waiting' });
  expect(JSON.stringify(board)).not.toMatch(/private-task-instructions|private\/workflows|internal|different-goal-task|standalone-task|previous-task/u);

  for (const [workflow, shown] of [
    ['backend/build', 'backend/build'],
    ['project/sk-fixturesecretkey', 'project/[REDACTED]'],
    ['/private/workflows/absolute.yaml', undefined],
    ['\\\\server\\share\\unc.yaml', undefined],
    ['./private/relative.yaml', undefined],
    ['..\\private\\parent.yaml', undefined],
    ['C:private\\relative.yaml', undefined],
    ['~/private/relative.yaml', undefined],
  ] as const) {
    await saveBoardRun(clone, 'running-fixture', workflow);
    const current = await json('state?board=1');
    const activity = current.inventory.goals.find(({ goalId, repository }) => goalId === running.id && repository === 'project')?.activity;
    expect(activity && 'tasks' in activity ? activity.tasks[0]?.workflow : null).toBe(shown);
  }

  await writeFile(filename, stringify({ tasks: tasks.map((item) => item.goal_id === running.id
    ? { ...item, worktree: true, worktree_path: alternateRepository } : item) }));
  const wrongClone = await json('state?board=1');
  expect(wrongClone.inventory.goals.find(({ goalId, repository }) => goalId === running.id && repository === 'project')?.activity)
    .toEqual({ status: 'running', tasks: [
      { id: expect.any(String), name: 'merge-named-task' }, { id: expect.any(String), name: 'second-in-queue' },
    ] });

  await writeFile(filename, 'tasks: [invalid');
  const failed = await json('state?board=1');
  expect(failed.inventory.goals.find(({ goalId, repository }) => goalId === running.id && repository === 'project')?.activity)
    .toEqual({ status: 'unavailable' });
  expect(failed.inventory.goals.find(({ repository }) => repository === 'alternate')?.activity).toEqual({ status: 'waiting' });

  await writeFile(filename, stringify({ tasks }));
  await writeFile(join(alternateRepository, '.takt', 'goals', running.id, 'goal.json'), 'invalid JSON');
  const partial = await json('state?board=1');
  expect(partial.inventory.incomplete).toBe(true);
  expect(partial.inventory.goals.find(({ goalId, repository }) => goalId === running.id && repository === 'project')?.activity)
    .toEqual({ status: 'unavailable' });
});

it.each(['transferred', 'fired'] as const)('withholds a %s Board assignment when it changes after its tasks were read', async (change) => {
  const affected = await new GoalStore(alternateRepository).create(goalRecord());
  const unrelated = await new GoalStore(repository).create({ ...goalRecord(), id: randomUUID() });
  for (const [path, goal] of [[alternateRepository, affected], [repository, unrelated]] as const) {
    await saveBoardRun(path, 'current-run', 'active-workflow');
    await writeFile(join(path, '.takt', 'tasks.yaml'), stringify({ tasks: [{
      name: 'current-task', goal_id: goal.id, status: 'running', run_slug: 'current-run',
      created_at: '2026-11-02T10:00:00Z', started_at: null, completed_at: null,
    }] }));
  }
  const read = runStore.readLocalRunProgress;
  const resolved: string[] = [];
  const metadata = vi.spyOn(runStore, 'readLocalRunProgress').mockImplementation(async (path, slug) => {
    const progress = await read(path, slug);
    resolved.push(path);
    if (path === repository) {
      if (change === 'transferred') {
        await createWorkspace({ globalConfigDirectory: directory, name: 'New late owner', repositoryDirectories: [alternateRepository] });
      } else {
        await new DirectorManagerStateStore(directory).setFired(conversationId(manager(alternateRepository)), true, new AbortController().signal);
      }
    }
    return progress;
  });
  try {
    const { inventory } = await json('state?board=1');
    expect(resolved).toEqual([alternateRepository, repository]);
    expect(inventory.goals.find(({ goalId }) => goalId === affected.id)?.activity).toEqual({ status: 'unavailable' });
    expect(inventory.goals.find(({ goalId }) => goalId === unrelated.id)?.activity).toMatchObject({ status: 'running' });
  } finally { metadata.mockRestore(); }
});

it.each(['initial clone', 'retry', 'retry after resubmission'] as const)('tracks prepared PRs across snapshots and resubmissions (%s)', async (scenario) => {
  const goals = new GoalStore(repository);
  const base = goalRecord();
  const pullRequest = { number: 7, url: 'https://github.com/example/fixture/pull/7' };
  const completion = {
    goalBranch: base.branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'Verified', instructions: [],
    changeSummary: { filesChanged: 1, additions: 1, deletions: 0, files: [], truncated: false, totalsTruncated: false },
  };
  const goal = await goals.create({ ...base, status: 'awaiting_merge', completion, pullRequest });
  const store = new TaskStore(repository);
  const service = new TaskLifecycleService(repository, store.getTasksFilePath(), store);
  const remote = 'https://github.com/example/fixture.git';
  const queued = await service.enqueuePrMergeTask({
    goalId: goal.id, prNumber: pullRequest.number, prUrl: pullRequest.url, headBranch: goal.branch,
    baseBranch: goal.integrationBranch, headSha: 'b'.repeat(40), headRepositoryUrl: remote,
    headRepositoryPushUrls: [remote], workflow: 'merge-prepare', until: 'prepare', method: 'squash',
    worktreePath: join(repository, 'clone'), threatCheckMaxDiffBytes: 1024,
  });
  await goals.update(goal.id, (current) => ({ ...current, completion: { ...completion, goalSha: 'e'.repeat(40) } }));
  const snapshot = changeAfterDirectorSnapshot(async () => {
    const time = new Date().toISOString();
    store.update(({ tasks }) => ({ tasks: tasks.map((task) => ({ ...task, status: 'running', started_at: time })) }));
    service.recordPrMergeClonePrepared(queued.name, undefined, 'e'.repeat(40));
    if (scenario !== 'initial clone') {
      const retryHead = 'f'.repeat(40);
      if (scenario === 'retry after resubmission') {
        await goals.update(goal.id, (current) => ({ ...current, completion: { ...completion, goalSha: retryHead } }));
      }
      service.recordPrMergeKnownRemoteHead(queued.name, retryHead);
      service.recordPrMergePushedHead(queued.name, 'c'.repeat(40), retryHead, 'caccia');
    }
    store.update(({ tasks }) => ({ tasks: tasks.map((task) => task.name !== queued.name ? task : {
      ...task, status: 'completed', started_at: time, completed_at: time, run_slug: 'prepared-run',
      completion: { success: true, interrupted: false, mergeOutcome: 'prepared', preparedPrHeadSha: 'c'.repeat(40) },
    }) }));
  });
  try {
    const board = await json('state?board=1');
    expect(board.inventory.goals.find(({ goalId }) => goalId === goal.id)).toMatchObject({ lane: 'merge', preparedPrNumber: 7 });
  } finally { snapshot.mockRestore(); }
  expect((await json('state')).inventory.goals.find(({ goalId }) => goalId === goal.id))
    .toMatchObject({ lane: 'merge', preparedPrNumber: 7 });

  await goals.update(goal.id, (current) => ({ ...current, completion: { ...completion, goalSha: 'd'.repeat(40) } }));
  for (const state of [await json('state'), await json('state?board=1')]) {
    const item = state.inventory.goals.find(({ goalId }) => goalId === goal.id);
    expect(item?.lane).toBe('work');
    expect(item?.preparedPrNumber).toBeUndefined();
  }
});

it.each(['prepared', 'failed after push'] as const)('keeps the next preparation linked after removing its predecessor (%s)', async (outcome) => {
  const goals = new GoalStore(repository);
  const base = goalRecord();
  const pullRequest = { number: 7, url: 'https://github.com/example/fixture/pull/7' };
  const completion = {
    goalBranch: base.branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'Verified', instructions: [],
    changeSummary: { filesChanged: 1, additions: 1, deletions: 0, files: [], truncated: false, totalsTruncated: false },
  };
  const goal = await goals.create({ ...base, status: 'awaiting_merge', completion, pullRequest });
  const store = new TaskStore(repository);
  const service = new TaskLifecycleService(repository, store.getTasksFilePath(), store);
  const remote = 'https://github.com/example/fixture.git';
  const enqueue = (headSha: string) => service.enqueuePrMergeTask({
    goalId: goal.id, prNumber: pullRequest.number, prUrl: pullRequest.url, headBranch: goal.branch,
    baseBranch: goal.integrationBranch, headSha, headRepositoryUrl: remote,
    headRepositoryPushUrls: [remote], workflow: 'merge-prepare', until: 'prepare', method: 'squash',
    worktreePath: join(repository, 'clone'), threatCheckMaxDiffBytes: 1024,
  });
  const finish = (name: string, head: string, success: boolean) => {
    const time = new Date().toISOString();
    store.update(({ tasks }) => ({ tasks: tasks.map((task) => task.name !== name ? task : {
      ...task, started_at: time, completed_at: time, run_slug: name,
      ...(success ? { status: 'completed' as const, completion: { success, interrupted: false,
        mergeOutcome: 'prepared' as const, preparedPrHeadSha: head } }
        : { status: 'failed' as const, merge_pushed_head_sha: head, failure: { error: 'CI failed' } }),
    }) }));
  };
  const first = await enqueue(completion.goalSha);
  const pushed = 'b'.repeat(40);
  finish(first.name, pushed, outcome === 'prepared');
  const displayed = async () => (await json('state')).inventory.goals.find(({ goalId }) => goalId === goal.id);
  expect((await displayed())?.lane).toBe(outcome === 'prepared' ? 'merge' : 'work');
  const second = await enqueue(pushed);
  finish(second.name, 'c'.repeat(40), true);
  expect(await displayed()).toMatchObject({ lane: 'merge', preparedPrNumber: 7 });

  store.update(({ tasks }) => ({ tasks: tasks.filter(({ name }) => name !== first.name) }));
  expect(await displayed()).toMatchObject({ lane: 'merge', preparedPrNumber: 7 });
  await goals.update(goal.id, (current) => ({ ...current, completion: { ...completion, goalSha: 'd'.repeat(40) } }));
  expect((await displayed())?.lane).toBe('work');
});

it('updates Board lanes from the same tasks as activity when work changes after the snapshot', async () => {
  const store = new GoalStore(repository);
  const base = goalRecord();
  const completion = {
    goalBranch: base.branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'Verified', instructions: [],
    changeSummary: { filesChanged: 1, additions: 1, deletions: 0, files: [], truncated: false, totalsTruncated: false },
  };
  const pullRequest = { number: 7, url: 'https://github.com/example/fixture/pull/7' };
  const registeredQuestion = createInquiry({ body: 'Stored question before Board read', recipient: 'human' });
  const laterQuestion = createInquiry({ body: 'New question during Board read', recipient: 'human' });
  await new StandaloneInquiryStore(directory, manager(repository)).create({ body: 'Unrelated standalone question' });
  const [preparing, prepared, malformed, failed, answering, paused, reopened] = await Promise.all([
    store.create({ ...base, status: 'awaiting_merge', completion }),
    store.create({ ...base, id: randomUUID(), status: 'awaiting_merge', executionStatus: 'paused', completion, pullRequest }),
    store.create({ ...base, id: randomUUID(), status: 'awaiting_merge', completion, pullRequest }),
    store.create({ ...base, id: randomUUID() }),
    store.create({ ...base, id: randomUUID(), questions: [registeredQuestion] }),
    store.create({ ...base, id: randomUUID(), executionStatus: 'paused' }),
    store.create({ ...base, id: randomUUID(), status: 'awaiting_merge', completion, pullRequest, title: 'A named goal' }),
  ]);
  const baseTask = { created_at: '2026-11-02T10:00:00Z', started_at: null, completed_at: null };
  const preparingTask = { ...baseTask, name: 'preparing', goal_id: preparing.id, merge_task: true, status: 'running' };
  const preparedTask = { ...baseTask, name: 'prepared', goal_id: prepared.id, merge_task: true, status: 'completed',
    merge_initial_head_sha: completion.goalSha, run_slug: 'prepared-run', merge_until: 'prepare', pr_number: pullRequest.number, pr_url: pullRequest.url,
    branch: base.branch, base_branch: base.integrationBranch,
    completion: { success: true, interrupted: false, mergeOutcome: 'prepared', preparedPrHeadSha: 'a'.repeat(40) } };
  const firstPass = { ...structuredClone(preparedTask), name: 'first-pass', goal_id: malformed.id,
    completion: { ...preparedTask.completion, preparedPrHeadSha: 'b'.repeat(40) } };
  const malformedTask = { ...structuredClone(preparedTask), name: 'malformed-pr', goal_id: malformed.id,
    merge_initial_head_sha: 'b'.repeat(40), completion: { ...preparedTask.completion, preparedPrHeadSha: 'c'.repeat(40) } };
  const failedTask = { ...baseTask, name: 'retry', goal_id: failed.id, status: 'failed' };
  const answeringTask = { ...baseTask, name: 'answering', goal_id: answering.id, status: 'running' };
  const file = join(repository, '.takt', 'tasks.yaml');
  await writeFile(file, stringify({ tasks: [preparingTask, preparedTask, firstPass, malformedTask, failedTask, answeringTask] }));
  const list = await json('state');
  expect(list.inventory.goals).toEqual(expect.arrayContaining([
    expect.objectContaining({ goalId: preparing.id, lane: 'work' }),
    expect.objectContaining({ goalId: malformed.id, lane: 'merge', preparedPrNumber: 7 }),
    expect.objectContaining({ goalId: reopened.id, lane: 'work' }),
  ]));
  const before = await json('state?board=1');
  expect(before.inventory.goals).toEqual(expect.arrayContaining([
    expect.objectContaining({ goalId: preparing.id, lane: 'work', activity: { status: 'finishing', tasks: [{ id: expect.any(String), name: 'preparing' }] } }),
    expect.objectContaining({ goalId: prepared.id, lane: 'work', attentionReasons: ['paused'] }),
    expect.objectContaining({ goalId: malformed.id, lane: 'merge', preparedPrNumber: 7 }),
    expect.objectContaining({ goalId: failed.id, lane: 'work', attentionReasons: ['failed'] }),
    expect.objectContaining({ goalId: answering.id, lane: 'work', attentionReasons: ['answer'], activity: expect.objectContaining({ status: 'running' }) }),
    expect.objectContaining({ goalId: paused.id, lane: 'work', attentionReasons: ['paused'] }),
    expect.objectContaining({ goalId: reopened.id, lane: 'work', title: 'A named goal', acceptanceCriteriaVersion: 1 }),
  ]));
  expect(before.inventory.inquiries.map(({ body }) => body)).toContain(registeredQuestion.body);
  expect(before.inventory.inquiries.map(({ body }) => body)).not.toContain(laterQuestion.body);
  const snapshot = changeAfterDirectorSnapshot(async () => {
    await store.update(reopened.id, (goal) => ({ ...goal, status: 'created', acceptanceCriteriaVersion: goal.acceptanceCriteriaVersion + 1 }));
    await store.update(answering.id, (goal) => ({ ...goal, questions: [answerInquiry(registeredQuestion, 'Confirmed', 'tui', 'human')] }));
    await store.update(failed.id, (goal) => ({ ...goal, questions: [laterQuestion] }));
    await writeFile(file, stringify({ tasks: [
      { ...preparingTask, status: 'completed' },
      preparedTask,
      { ...baseTask, name: 'new-finish', goal_id: prepared.id, merge_task: true, status: 'running' },
      firstPass,
      { ...malformedTask, pr_url: 'invalid-url' },
      { ...failedTask, status: 'pending' },
      { ...baseTask, name: 'reopened-work', goal_id: reopened.id, status: 'pending' },
      { ...answeringTask, status: 'pending' },
    ] }));
  });
  try {
    const { inventory } = await json('state?board=1');
    const byId = new Map(inventory.goals.map((item) => [item.goalId, item]));
    expect(byId.get(preparing.id)).toMatchObject({ lane: 'work', activity: { status: 'waiting' } });
    expect(byId.get(prepared.id)).toMatchObject({ lane: 'work', activity: { status: 'finishing', tasks: [{ name: 'new-finish' }] } });
    expect(byId.get(prepared.id)?.preparedPrNumber).toBeUndefined();
    expect(byId.get(malformed.id)).toMatchObject({ lane: 'work', activity: { status: 'waiting' } });
    expect(byId.get(malformed.id)?.preparedPrNumber).toBeUndefined();
    expect(byId.get(failed.id)).toMatchObject({ lane: 'work', attentionReasons: ['answer'], activity: { status: 'queued' } });
    expect(byId.get(reopened.id)).toMatchObject({ lane: 'work', title: 'A named goal', acceptanceCriteriaVersion: 2,
      activity: { status: 'queued', tasks: [{ name: 'reopened-work' }] } });
    expect(byId.get(answering.id)).toMatchObject({ lane: 'work', activity: { status: 'queued' } });
    expect(byId.get(answering.id)?.attentionReasons).toBeUndefined();
    expect(inventory.inquiries.map(({ body }) => body).sort()).toEqual([laterQuestion.body, 'Unrelated standalone question'].sort());
  } finally { snapshot.mockRestore(); }

  await writeFile(file, stringify({ tasks: [
    firstPass, malformedTask,
    { ...baseTask, name: 'final-review', goal_id: malformed.id, merge_task: true, status: 'failed' },
  ] }));
  for (const state of [await json('state'), await json('state?board=1')]) {
    const result = state.inventory.goals.find(({ goalId }) => goalId === malformed.id);
    expect(result).toMatchObject({ lane: 'work', attentionReasons: ['failed'] });
    expect(result?.preparedPrNumber).toBeUndefined();
  }
});

it('withholds Board task details when a repository changes owner during the snapshot', async () => {
  const goal = await new GoalStore(repository).create(goalRecord());
  await writeFile(join(repository, '.takt', 'tasks.yaml'), stringify({ tasks: [{
    name: 'active-task', goal_id: goal.id, status: 'running', workflow: 'test-workflow',
    created_at: '2026-11-02T10:00:00Z', started_at: '2026-11-02T10:00:00Z', completed_at: null,
  }] }));
  await json('state');
  const snapshot = changeAfterDirectorSnapshot(() => createWorkspace({ globalConfigDirectory: directory,
    name: 'New owner', repositoryDirectories: [repository] }));
  try {
    const reassigned = await json('state?board=1');
    expect(reassigned.inventory.goals.find(({ goalId }) => goalId === goal.id)).toMatchObject({
      managerId: conversationId(manager(repository)), activity: { status: 'unavailable' },
    });
    expect(JSON.stringify(reassigned)).not.toContain('active-task');
    const updated = await json('state?board=1');
    expect(updated.inventory.goals.find(({ goalId }) => goalId === goal.id)?.activity).toMatchObject({ status: 'running' });
  } finally { snapshot.mockRestore(); }
});

it('sends a goal reference through the same Manager and Director conversations and rejects a mismatched Manager', async () => {
  const record = await new GoalStore(repository).create(goalRecord());
  const { inventory } = await json('state');
  const goal = inventory.goals.find(({ goalId }: { goalId: string }) => goalId === record.id);
  const managerId = conversationId(manager(repository));
  if (goal === undefined) throw new Error('Expected goal in Director inventory');
  expect(goal).toMatchObject({ managerId, lane: 'work' });

  const different = await api('commands', { kind: 'message', target: conversationId(manager(alternateRepository)), goal: goal.id, text: '質問' });
  expect(different.status).toBe(409);
  expect(await fixture.events.readTurns(conversationId(manager(alternateRepository)))).toEqual([]);

  for (const [target, assignment] of [[managerId, manager(repository)], ['director', director]] as const) {
    const tui = await openTui(assignment);
    const seen: string[] = [];
    const replies: string[] = [];
    tui.onOutput((output) => {
      if (output.kind === 'user_message') seen.push(output.message);
      if (output.kind === 'result' && output.result.kind === 'reply') replies.push(output.result.message);
    });
    const response = await api('commands', { kind: 'message', target, goal: goal.id, text: '進捗を教えてください' });
    expect(response.status, await response.clone().text()).toBe(202);
    await fixture.settled();
    await vi.waitFor(() => {
      expect(seen).toHaveLength(1);
      expect(replies).toEqual(['応答 進捗を教えてください']);
    });
    const [, reference, , text] = seen[0]!.split('\n');
    expect(JSON.parse(reference!)).toMatchObject({ goalId: record.id, repositoryDirectory: repository, managerId });
    expect(text).toBe('進捗を教えてください');
    const { conversation } = await json(`state?target=${target}`);
    expect(conversation.messages).toMatchObject([
      { role: 'user', text: '進捗を教えてください', attachment: { kind: 'goal', id: goal.id, title: expect.any(String) } },
      { role: 'assistant', text: '応答 進捗を教えてください' },
    ]);
  }
});

it('sends pasted images through the authorized Manager and Director IPC and replays a queued image by its original receipt', async () => {
  const assignment = manager(repository);
  const managerId = conversationId(assignment);
  const record = await new GoalStore(repository).create(goalRecord());
  const { inventory } = await json('state');
  const goal = inventory.goals.find(({ goalId }) => goalId === record.id);
  if (goal === undefined) throw new Error('Expected goal in Director inventory');

  const images = [clipboardPng.toString('base64')];
  const command = { kind: 'message', target: managerId, goal: goal.id, text: '', clientOperationId: randomUUID() };
  const request = { command, images };
  const acceptance = `acceptance?id=${command.clientOperationId}&target=${managerId}`;
  const prepare = vi.spyOn(fixture.input, 'prepareImage');
  const held = deferred<void>();
  try {
    const denied = await fetch(`${origin}/api/director/image-message`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
    });
    expect(denied.status).toBe(403);
    expect((await api('image-message', { ...request, images: ['###'] })).status).toBe(400);
    expect((await api('image-message', { ...request, images: ['dGV4dA=='] })).status).toBe(400);
    const oversized = Buffer.alloc(MAX_INLINE_IMAGE_BYTES);
    clipboardPng.copy(oversized);
    expect((await api('image-message', { ...request, images: [oversized.toString('base64'), images[0]] })).status).toBe(400);
    expect((await api('image-message', { ...request, command: { ...command, imageAttachmentIds: [randomUUID()] } })).status).toBe(400);
    expect((await api('image-message', { ...request, command: { ...command, target: conversationId(manager(alternateRepository)) } })).status).toBe(409);
    expect(prepare).not.toHaveBeenCalled();

    const tui = await openTui(assignment);
    executionGate = held.promise;
    expect(await tui.submit({ kind: 'message', text: 'Hold the preceding turn' })).toMatchObject({ kind: 'accepted' });
    await fixture.executing(1);

    const first = await api('image-message', request);
    expect(first.status, await first.clone().text()).toBe(202);
    const receipt = await first.json();
    const queued = await fixture.events.readQueuedWebOperation(command.clientOperationId);
    expect(queued).toMatchObject({ conversationId: managerId, event: { kind: 'human_command',
      command: { kind: 'message', text: expect.stringContaining('[Image #1]'), imageAttachmentIds: [expect.any(String)] } } });
    expect(await (await api(acceptance)).json()).toEqual({ status: 'unconfirmed' });
    const otherImage = Buffer.concat([clipboardPng, Buffer.from([0])]).toString('base64');
    expect((await api('image-message', { ...request, images: [otherImage] })).status).toBe(409);
    const duplicate = await api('image-message', request);
    expect(duplicate.status, await duplicate.clone().text()).toBe(202);
    expect(await duplicate.json()).toEqual(receipt);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(await readdir(join(repository, '.takt', 'tmp', 'images'))).toEqual([]);

    held.resolve();
    await fixture.settled();
    expect(receivedImages.mock.calls).toEqual([[[clipboardPng]]]);
    expect(await (await api(acceptance)).json()).toEqual({ status: 'accepted', receipt });
    expect(await fixture.events.readTurns(conversationId(manager(alternateRepository)))).toEqual([]);
    const { conversation } = await json(`state?target=${managerId}`);
    expect(conversation.messages.find(({ role, attachment }) => role === 'user' && attachment?.kind === 'goal'))
      .toMatchObject({ text: '[Image #1]', attachment: { kind: 'goal', id: goal.id } });

    const directorResponse = await api('image-message', { images, command: { kind: 'message', target: 'director', text: '画像を確認' } });
    expect(directorResponse.status, await directorResponse.clone().text()).toBe(202);
    await fixture.settled();
    expect(receivedImages.mock.calls).toEqual([[[clipboardPng]], [[clipboardPng]]]);
    expect(await readdir(join(directory, 'director', '.takt', 'tmp', 'images'))).toEqual([]);
  } finally {
    held.resolve();
    prepare.mockRestore();
  }
});

it('cleans temporary and unreferenced image copies when Clipboard preparation fails partway', async () => {
  const command = { kind: 'message', target: 'director', text: 'Draft to retry', clientOperationId: randomUUID() };
  const root = join(directory, 'director');
  const images = [clipboardPng.toString('base64'), clipboardPng.toString('base64')];
  const firstPrepared = fixture.input.prepareImage.bind(fixture.input);
  const prepare = vi.spyOn(fixture.input, 'prepareImage')
    .mockImplementationOnce(firstPrepared)
    .mockRejectedValueOnce(new Error('Injected second image failure'));
  try {
    const rejected = await api('image-message', { command, images });
    expect(rejected.status, await rejected.clone().text()).toBe(409);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(await readdir(join(root, '.takt', 'tmp', 'images'))).toEqual([]);
    await vi.waitFor(async () => expect((await new ConversationImageStore(root, conversationId(director)).read()).images).toEqual([]));
    expect(await fixture.events.readTurns(conversationId(director))).toEqual([]);

    const retried = await api('image-message', { command, images });
    expect(retried.status, await retried.clone().text()).toBe(202);
    await fixture.settled();
    expect(receivedImages.mock.calls).toEqual([[[clipboardPng, clipboardPng]]]);
  } finally { prepare.mockRestore(); }
});

it('uses only daemon provider and model overrides even when the Web server has its own environment', async () => {
  const { ConversationModelReader } = await import('../features/web-ui/conversation-model-reader.js');
  vi.stubEnv('TAKT_PROVIDER', 'codex');
  vi.stubEnv('TAKT_MODEL', 'web-model');
  await writeFile(join(directory, 'runtime.yaml'), [
    'version: 1', 'provider:', '  profiles:', '    main:', '      provider: claude-sdk',
    '      model: opus', '  defaults:', '    profile: main',
  ].join('\n'));
  const reader = new ConversationModelReader();
  const input = { configDirectory: directory, assignment: { kind: 'daemon', repositoryDirectories: [] } } as const;
  try {
    const daemon = { ...input, overrides: { provider: 'codex', model: 'daemon-model' } };
    expect(await reader.read(daemon)).toBe('loading');
    await vi.waitFor(async () => expect(await reader.read(daemon)).toEqual({ provider: 'codex', model: 'daemon-model' }),
      { timeout: 15_000, interval: 200 });
    await vi.waitFor(async () => expect(await reader.read({ ...input, overrides: {} }))
      .toEqual({ provider: 'claude-sdk', model: 'opus' }), { timeout: 15_000, interval: 200 });
    expect(process.env.TAKT_MODEL).toBe('web-model');
  } finally { reader.close(); }
});

it('shows the current conversation model before the first turn and after configuration changes', async () => {
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\n');
  await mkdir(join(repository, '.takt'), { recursive: true });
  const config = join(repository, '.takt', 'config.yaml');
  await writeFile(config, 'provider: mock\nmodel: project-model\n');
  const path = `state?target=${conversationId(manager(repository))}` as const;
  expect((await json('state?target=director')).conversation.conversationModel).toBe('loading');
  await vi.waitFor(async () => expect((await json('state?target=director')).conversation.conversationModel)
    .toEqual({ provider: 'mock', model: null }), { timeout: 15_000, interval: 200 });
  expect((await json(path)).conversation.conversationModel).toEqual({ provider: 'mock', model: 'project-model' });
  await writeFile(config, 'provider: mock\nmodel: updated-model\n');
  expect((await json(path)).conversation.conversationModel).toEqual({ provider: 'mock', model: 'updated-model' });
});

it.each(['director', 'manager'])('clears only the selected %s session and retains its model and events', async (role) => {
  const selected = role === 'director' ? director : manager(repository);
  const other = role === 'director' ? manager(repository) : director;
  const target = role === 'director' ? 'director' : conversationId(selected);
  const tui = await openTui(selected, { provider: 'mock', model: 'selected-model' });
  const otherTui = await openTui(other);
  expect(await otherTui.submit({ kind: 'message', text: 'other' })).toMatchObject({ kind: 'accepted' });
  expect(await tui.submit({ kind: 'message', text: 'before' })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const expectedModel = { provider: 'mock', model: 'selected-model' };
  await vi.waitFor(async () => expect((await json(`state?target=${target}`)).conversation.conversationModel)
    .toEqual(expectedModel), { timeout: 15_000, interval: 200 });

  const clear = { kind: 'message', target, text: '/clear', clientOperationId: randomUUID() };
  expect((await api('commands', clear)).status).toBe(202);
  await fixture.settled();
  const { conversation } = await json(`state?target=${target}`);
  expect(conversation.conversationModel).toEqual(expectedModel);
  expect(conversation.clearedThrough).toBeGreaterThan(0);
  expect((await fixture.store.read(conversationId(other)))?.state.session.sessionId).toBe('test');
  expect((await fixture.events.readTurns(conversationId(selected))).map(({ message }) => message)).toEqual(['before', '/clear']);
  expect(executed).toHaveBeenCalledTimes(2);
  expect((await api('commands', { kind: 'message', target, text: 'after' })).status).toBe(202);
  await fixture.settled();
  expect(executed).toHaveBeenLastCalledWith('selected-model', undefined);
  expect((await api('commands', clear)).status).toBe(202);
  await fixture.settled();
  expect((await fixture.store.read(conversationId(selected)))?.state.session.sessionId).toBe('test');
});

it('queues a Web message on a current daemon and inherits the preceding TUI turn model and session', async () => {
  const tuiA = await openTui(director, { provider: 'mock', model: 'first-tui-model' });
  const tuiB = await openTui(director, { provider: 'mock', model: 'selected-in-tui' });
  const held = deferred<void>();
  executionGate = held.promise;
  try {
    expect(await tuiA.submit({ kind: 'message', text: 'TUIで開始' })).toMatchObject({ kind: 'accepted' });
    await vi.waitFor(() => expect(executed).toHaveBeenCalledExactlyOnceWith('first-tui-model', undefined));
    expect(await tuiB.submit({ kind: 'message', text: 'TUIでモデルを変更' })).toMatchObject({ kind: 'accepted', queuedMessageCount: 1 });

    const clear = await api('commands', { kind: 'message', target: 'director', text: '/clear', clientOperationId: randomUUID() });
    expect(clear.status).toBe(409);
    const response = await api('commands', { kind: 'message', target: 'director', text: 'Webで継続' });
    expect(response.status, await response.clone().text()).toBe(202);
  } finally { held.resolve(); }
  await fixture.settled();
  expect(executed.mock.calls).toEqual([['first-tui-model', undefined], ['selected-in-tui', undefined], ['selected-in-tui', 'test']]);
  expect((await fixture.store.read(conversationId(director)))?.state.session).toMatchObject({
    sessionId: 'test', agentOverrides: { provider: 'mock', model: 'selected-in-tui' },
  });

  const freshTui = await openTui(director);
  expect(await freshTui.submit({ kind: 'message', text: '既定のTUIで開始' })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  expect(executed).toHaveBeenLastCalledWith(undefined, undefined);
});

it('looks up a lost Web acceptance through real IPC and prevents the same ID from submitting twice', async () => {
  const assignment = manager(repository);
  const target = conversationId(assignment);
  const command = { kind: 'message', target, text: 'One logical Web message', clientOperationId: randomUUID() };
  const acceptance = `acceptance?id=${command.clientOperationId}`;
  const release = deferred<void>();
  const running = deferred<void>();
  executionGate = running.promise;
  const admitted = deferred<Awaited<ReturnType<typeof fixture.input.submit>>>();
  const responseConnection = new AbortController();
  const daemonSubmit = fixture.input.submit.bind(fixture.input);
  const submit = vi.spyOn(fixture.input, 'submit').mockImplementationOnce(async (input) => {
    const receipt = await daemonSubmit(input);
    admitted.resolve(receipt);
    await release.promise;
    return receipt;
  });
  try {
    expect((await json('state')).webOperationIds).toBe(true);
    const post = api('commands', command, responseConnection.signal);
    const observed = post.catch((error: unknown) => error);
    const accepted = await Promise.race([admitted.promise, observed.then(() => { throw new Error('HTTP completed before the receipt was held'); })]);
    expect(accepted).toMatchObject({ kind: 'accepted', operationId: expect.any(String) });
    if (accepted.kind !== 'accepted') throw new Error('Fixture did not accept the message');
    responseConnection.abort();
    expect(await observed).toMatchObject({ name: 'AbortError' });
    const expected = { operationId: accepted.operationId };
    await fixture.executing(1);
    expect(await (await api(acceptance)).json()).toEqual({ status: 'accepted', receipt: expected });
    expect(await (await api(`${acceptance}&target=director`)).json()).toEqual({ status: 'unconfirmed' });
    expect(await (await api(`acceptance?id=${randomUUID()}`)).json()).toEqual({ status: 'unconfirmed' });
    expect((await fetch(`${origin}/api/director/${acceptance}`)).status).toBe(403);
    const replay = await api('commands', command);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(expected);
    expect((await api('commands', { ...command, text: 'A different command' })).status).toBe(409);
    expect((await api('commands', { ...command, target: 'director' })).status).toBe(409);
    expect(submit).toHaveBeenCalledTimes(1);

    const stored = await new FileEventStore(directory).readWebAcceptance(command.clientOperationId);
    expect(stored?.operationId).toBe(accepted.operationId);
    const web = new ConversationIpcClient(assignment, undefined, { reconnect: false,
      connectDaemon: async () => {
        const socket = await connectConversationIpc(directory, owner, 'director');
        if (socket === undefined) throw new Error('IPC unavailable');
        return socket;
      },
    });
    clients.push(web);
    await web.connect();
    const fingerprint = stored?.requestId.split(':').at(-1);
    if (fingerprint === undefined) throw new Error('Missing stored Web operation');
    const identity = { id: command.clientOperationId, fingerprint };
    const ipcCommand = { kind: 'message', text: command.text, inheritAgentOverrides: true } as const;
    const conflicting = { ...ipcCommand, text: 'Different IPC command' };
    expect(await web.submit(ipcCommand, undefined, identity)).toMatchObject({ kind: 'accepted', operationId: accepted.operationId });
    expect(await web.submit(conflicting, undefined, identity)).toMatchObject({ kind: 'error', code: 'request_conflict' });
    running.resolve();
    await fixture.settled();
    expect(await web.submit(ipcCommand, undefined, identity)).toMatchObject({ kind: 'accepted', operationId: accepted.operationId });
    expect(await web.submit(conflicting, undefined, identity)).toMatchObject({ kind: 'error', code: 'request_conflict' });
    await fixture.settled();
    expect(executed).toHaveBeenCalledTimes(1);

    await new DirectorManagerStateStore(directory).setFired(target, true, new AbortController().signal);
    expect((await api(acceptance)).status).toBe(409);
  } finally {
    responseConnection.abort();
    release.resolve();
    running.resolve();
    submit.mockRestore();
  }
});

it('keeps a Web storage error and queued disk-only receipt unconfirmed without repeating execution', async () => {
  const blocker = deferred<void>();
  executionGate = blocker.promise;
  const command = { kind: 'message', target: 'director', text: 'One queued Web message', clientOperationId: randomUUID() };
  const acceptance = `acceptance?id=${command.clientOperationId}`;
  const store = vi.spyOn(FileEventStore.prototype, 'accept');
  const storageFailure = new Error('Injected storage failure');
  try {
    expect((await api('commands', { kind: 'message', target: 'director', text: 'Earlier message' })).status).toBe(202);
    await fixture.executing(1);

    store.mockRejectedValueOnce(storageFailure);
    const failed = await api('commands', command);
    expect(failed.status).toBe(503);
    expect(await (await api(acceptance)).json()).toEqual({ status: 'unconfirmed' });
    expect(executed).toHaveBeenCalledTimes(1);
    await fixture.dispatcher.drain();
    expect(fixture.failures.splice(0)).toEqual([storageFailure]);

    const accepted = await api('commands', command);
    expect(accepted.status).toBe(202);
    const receipt = await accepted.json();
    expect(await (await api(acceptance)).json()).toEqual({ status: 'unconfirmed' });
    const duplicate = await api('commands', command);
    expect(duplicate.status).toBe(202);
    expect(await duplicate.json()).toEqual(receipt);
    expect((await api('commands', { ...command, text: 'Different message' })).status).toBe(409);
    expect(executed).toHaveBeenCalledTimes(1);

    blocker.resolve();
    await fixture.settled();
    expect(await (await api(acceptance)).json()).toEqual({ status: 'accepted', receipt });
    expect(executed).toHaveBeenCalledTimes(2);
  } finally {
    blocker.resolve();
    store.mockRestore();
  }
});

it('saves the empty Director proposal redisplay reply once', async () => {
  const text = 'Show the empty proposal list';
  proposalResponses.set(text, { summary: null, proposalAction: { kind: 'redisplay' } });
  const redisplay = await api('commands', { kind: 'message', target: 'director', text });
  expect(redisplay.status).toBe(202);
  const { operationId } = z.object({ operationId: z.uuid() }).parse(await redisplay.json());
  await fixture.settled();
  const { conversation } = await readyDirectorNoticeState();
  expect(conversation.proposals).toEqual([]);
  expect(conversation.messages.filter(({ id, role }) => id === operationId && role === 'assistant'))
    .toEqual([expect.objectContaining({ text: expect.stringMatching(/\S/u) })]);
  const tui = await openTui(director);
  expect(tui.getSnapshot().items.filter((item) => item.kind === 'turn_result' && item.operationId === operationId)).toHaveLength(1);
});

function promptWithoutImageList(prompt: string): string {
  const imageList = prompt.lastIndexOf('\n\nImage attachments: ');
  return imageList === -1 ? prompt : prompt.slice(0, imageList);
}

function directorHumanTurn(prompt: string | undefined) {
  if (prompt === undefined) throw new Error('Director did not receive a turn');
  const humanPrompt = promptWithoutImageList(prompt);
  return z.object({ text: z.string(), requestProposal: z.literal(true).optional(), requestProposalBatch: z.literal(true).optional(),
    goalProposalRequest: GoalProposalRequestSchema.optional(),
    attachedProposal: z.object({ proposalId: z.uuid(), revision: z.number() }).optional() })
    .parse(JSON.parse(humanPrompt.slice(humanPrompt.lastIndexOf('\n\n') + 2)));
}

const attachedGoalCommands = [
  { text: '/make-goal', request: { mode: 'single' } },
  { text: '/make-goal 音声入力の件', request: { mode: 'single', comment: '音声入力の件' } },
  { text: '/make-goals', request: { mode: 'batch' } },
  { text: '/make-goals 1 Issue に1案', request: { mode: 'batch', comment: '1 Issue に1案' } },
] as const;

async function expectSavedProposalRequest({ target, key, operationId, clientOperationId }:
  { target: string; key: string; operationId: string; clientOperationId: string }, request: GoalProposalRequest, image: boolean) {
  const events = new FileEventStore(directory);
  const saved = await events.readWebAcceptance(clientOperationId);
  expect(saved).toMatchObject({ operationId, conversationId: key, event: { kind: 'human_command',
    command: { kind: 'message', requestProposal: true, goalProposalRequest: request } } });
  const turns = (await events.readTurns(key)).filter((turn) => turn.operationId === operationId);
  expect(turns).toHaveLength(1);
  expect(turns[0]?.goalProposalRequest).toStrictEqual(request);
  const { conversation } = await readyConversationState(target);
  const entry = conversation.messages.find(({ id, role }) => id === operationId && role === 'user');
  expect(entry).toMatchObject({ text: '', ...(image ? { proposalImages: ['[Image #1]'] } : {}) });
  expect(entry?.goalProposalRequest).toStrictEqual(request);
}

it.each([
  ['Director', 'goal'], ['Manager', 'goal'], ['Director', 'notice'],
] as const)('keeps the explicit proposal request in the %s conversation with an attached %s', async (audience, scope) => {
  const managerId = conversationId(manager(repository));
  const target = audience === 'Director' ? 'director' : managerId;
  const key = audience === 'Director' ? conversationId(director) : managerId;
  const goalStore = new GoalStore(repository);
  const goal = scope === 'goal' ? await goalStore.create(goalRecord()) : undefined;
  const noticeId = 'prepared-pr-' + 'a'.repeat(64);
  const pullRequest = 'https://github.com/example/project/pull/7';
  let scoped: { goal: string } | { preparedNotice: string };
  let attachment: { kind: 'goal' | 'notice'; id: string };
  if (goal !== undefined) {
    const entry = (await json('state')).inventory.goals.find(({ goalId }) => goalId === goal.id);
    if (entry === undefined) throw new Error('Missing registered goal');
    scoped = { goal: entry.id };
    attachment = { kind: 'goal', id: entry.id };
    const other = conversationId(manager(alternateRepository));
    const denied = await api('commands', { kind: 'message', target: other, ...scoped, text: '/make-goals' });
    expect(denied.status).toBe(409);
    expect(await fixture.events.readTurns(other)).toEqual([]);
  } else {
    const notifications = new DaemonNotifications(directory);
    const signal = new AbortController().signal;
    await notifications.save({ id: noticeId, conversationId: key,
      message: `仕上げ完了 · project · PR #7\n\nStored preparation result\n\n${pullRequest}` }, signal);
    const managerNotice = 'prepared-pr-' + 'b'.repeat(64);
    const noPrNotice = 'prepared-pr-' + 'c'.repeat(64);
    await notifications.save({ id: managerNotice, conversationId: managerId, message: `Other notice\n\n${pullRequest}` }, signal);
    await notifications.save({ id: noPrNotice, conversationId: key, message: 'Notice without a pull request' }, signal);
    scoped = { preparedNotice: noticeId };
    attachment = { kind: 'notice', id: noticeId };
    for (const [preparedNotice, status] of [[managerNotice, 404], [noPrNotice, 409], ['prepared-pr-' + 'd'.repeat(64), 404]] as const) {
      const denied = await api('commands', { kind: 'message', target, preparedNotice, text: '/make-goal' });
      expect(denied.status).toBe(status);
    }
    expect(await fixture.events.readTurns(key)).toEqual([]);
  }
  const expectedContext = goal === undefined
    ? { pullRequest, notice: 'Stored preparation result' } : { goalId: goal.id, repositoryDirectory: repository, managerId };
  for (const { text, request } of attachedGoalCommands) {
    const before = (await fixture.store.read(key))?.record.proposals ?? [];
    const batch = request.mode === 'batch';
    const comment = 'comment' in request ? request.comment : undefined;
    const image = audience === 'Manager' && batch && comment !== undefined;
    const summary = { objective: `New draft for ${text}`, acceptanceCriteria: ['Observe the resulting draft'], compatibility: 'Not applicable', constraints: [], outOfScope: [] };
    const drafts = [summary, { ...summary, objective: `Second draft for ${text}` }];
    const directorSummary = { ...summary, managerId, repositoryDirectory: repository };
    const revision = audience === 'Director' && goal !== undefined && request.mode === 'single' && comment === undefined;
    if (audience === 'Manager' && batch) {
      nextManagerProposalResponse = { message: 'Two drafts are ready', summary: drafts, proposalAction: { kind: 'create_batch' } };
    } else if (batch) {
      nextProposalResponse = { summary: null, proposalAction: { kind: 'create_batch',
        summaries: drafts.map((draft) => ({ ...draft, managerId, repositoryDirectory: repository })) } };
    } else {
      nextProposalResponse = { summary: directorSummary, proposalAction: revision
        ? { kind: 'create_revision', goalId: goal.id, reason: 'Narrow the existing agreement' } : { kind: 'create' } };
    }
    const command = { kind: 'message', target, text, ...scoped, clientOperationId: randomUUID() };
    const images = [clipboardPng.toString('base64')];
    const response = image ? await api('image-message', { command, images }) : await api('commands', command);
    expect(response.status, await response.clone().text()).toBe(202);
    const receipt = z.object({ operationId: z.uuid() }).parse(await response.json());
    await fixture.settled();
    const turn = directorHumanTurn(lastPrompt);
    expect(turn.requestProposal).toBe(true);
    expect(turn.requestProposalBatch).toBe(batch ? true : undefined);
    expect(turn.goalProposalRequest).toStrictEqual(request);
    expect(turn.attachedProposal).toBeUndefined();
    expect(displayedConversationMessage(turn.text).attachment).toMatchObject(attachment);
    expect(JSON.parse(turn.text.split('\n')[1]!)).toMatchObject(expectedContext);

    if (image) {
      const again = await api('image-message', { command, images });
      expect(again.status).toBe(202);
      expect(await again.json()).toEqual(receipt);
      const otherImage = Buffer.concat([clipboardPng, Buffer.from([0])]).toString('base64');
      expect((await api('image-message', { command, images: [otherImage] })).status).toBe(409);
      expect(receivedImages).toHaveBeenCalledExactlyOnceWith([clipboardPng]);
    }
    await expectSavedProposalRequest({ target, key, ...receipt, clientOperationId: command.clientOperationId }, request, image);
    const { proposals } = (await fixture.store.read(key))!.record;
    expect(proposals.slice(0, before.length)).toEqual(before);
    const created = proposals.slice(before.length);
    expect(created.map(({ summary: saved }) => saved.objective)).toEqual((batch ? drafts : [summary]).map(({ objective }) => objective));
    if (revision) expect(created[0]?.goalRevision).toMatchObject({ goalId: goal.id });
    expect(new Set(proposals.map(({ proposalId }) => proposalId)).size).toBe(proposals.length);
    expect(await goalStore.list()).toEqual({ goals: goal === undefined ? [] : [goal], errors: [] });
  }

  const text = '> /make-goals 1 Issue に1案';
  const received = await api('commands', { kind: 'message', target, ...scoped, text });
  expect(received.status).toBe(202);
  const receipt = z.object({ operationId: z.uuid() }).parse(await received.json());
  await fixture.settled();
  expect(directorHumanTurn(lastPrompt).goalProposalRequest).toBeUndefined();
  const history = (await readyConversationState(target)).conversation.messages.find(({ id, role }) => id === receipt.operationId && role === 'user');
  expect(history).toMatchObject({ text, attachment });
  expect(history?.goalProposalRequest).toBeUndefined();
});

it.each(['Director', 'Manager'] as const)('delivers both forms of an explicit single request with a saved %s proposal', async (audience) => {
  const assignment = audience === 'Director' ? director : manager(repository);
  const key = conversationId(assignment);
  const target = audience === 'Director' ? 'director' : key;
  const managerId = conversationId(manager(repository));
  const summary = { objective: 'Original draft', acceptanceCriteria: ['Observe the revised draft'], constraints: [], outOfScope: [],
    managerId, repositoryDirectory: repository };
  const client = await openTui(assignment);
  nextProposalResponse = { summary, proposalAction: { kind: 'create' } };
  expect(await client.submit({ kind: 'message', text: 'Prepare a draft', requestProposal: true })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  for (const { text, request } of attachedGoalCommands.filter(({ request }) => request.mode === 'single')) {
    const [existing] = (await fixture.store.read(key))!.record.proposals;
    if (existing === undefined) throw new Error('Missing saved proposal');
    const { proposalId, revision } = existing;
    const command = { kind: 'message', target, text, clientOperationId: randomUUID(), proposalReference: { proposalId, revision } };
    expect((await api('commands', { ...command, proposalReference: { proposalId, revision: revision + 1 } })).status).toBe(409);
    if (audience === 'Manager') {
      const other = conversationId(manager(alternateRepository));
      expect((await api('commands', { ...command, target: other })).status).toBe(409);
      expect(await fixture.events.readTurns(other)).toEqual([]);
    }
    const revised = { ...summary, objective: `Edited by ${text}` };
    nextProposalResponse = { summary: revised, proposalAction: { kind: 'revise', proposalId, revision } };
    const response = await api('commands', command);
    expect(response.status, await response.clone().text()).toBe(202);
    const receipt = z.object({ operationId: z.uuid() }).parse(await response.json());
    await fixture.settled();
    const turn = directorHumanTurn(lastPrompt);
    expect(turn.requestProposal).toBe(true);
    expect(turn.goalProposalRequest).toStrictEqual(request);
    expect(turn.attachedProposal).toEqual(command.proposalReference);
    expect(displayedConversationMessage(turn.text).attachment).toMatchObject({ kind: 'proposal', id: proposalId, revision });
    await expectSavedProposalRequest({ target, key, ...receipt, clientOperationId: command.clientOperationId }, request, false);
    expect((await fixture.store.read(key))!.record.proposals).toEqual([
      expect.objectContaining({ proposalId, revision: revision + 1, summary: expect.objectContaining({ objective: revised.objective }) }),
    ]);
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
  }
});

it.each([
  { text: '/make-goal', mode: 'single' },
  { text: '/make-goal 音声入力の件', mode: 'single', comment: '音声入力の件' },
  { text: '/make-goals', mode: 'batch' },
  { text: '/make-goals 1 Issue に1案', mode: 'batch', comment: '1 Issue に1案' },
] as const)('delivers $text to the Director as a $mode request in Web chat', async ({ text, mode, ...details }) => {
  const accepted = await api('commands', { kind: 'message', target: 'director', text });
  expect(accepted.status, await accepted.clone().text()).toBe(202);
  await fixture.settled();
  const turn = directorHumanTurn(lastPrompt);
  expect(turn.requestProposal).toBe(true);
  expect(turn.requestProposalBatch).toBe(mode === 'batch' ? true : undefined);
  expect(turn.goalProposalRequest).toStrictEqual({ mode, ...details });

  const tui = await openTui(director);
  const delivered = vi.fn();
  const unsubscribe = tui.onOutput((output) => {
    if (output.kind === 'user_message') delivered(output);
  });
  onTestFinished(unsubscribe);
  const response = await api('image-message', { command: { kind: 'message', target: 'director', text },
    images: [clipboardPng.toString('base64')] });
  expect(response.status, await response.clone().text()).toBe(202);
  const { operationId } = z.object({ operationId: z.uuid() }).parse(await response.json());
  await fixture.settled();
  expect(directorHumanTurn(lastPrompt)).toStrictEqual({ ...turn, text: expect.stringContaining('[Image #1]') });
  expect(receivedImages).toHaveBeenCalledExactlyOnceWith([clipboardPng]);
  await vi.waitFor(() => expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ operationId, goalProposalRequest: { mode, ...details } })));
  const { conversation } = await json('state?target=director');
  expect(conversation.messages.find(({ id, role }) => id === operationId && role === 'user'))
    .toMatchObject({ text: '', goalProposalRequest: { mode, ...details } });
});

it.each([
  { text: '> /make-goal 音声入力の件' },
  { text: '`/make-goal`' },
  { text: '```text\n/make-goal 音声入力の件\n```' },
  { text: '~~~text\n/make-goal 音声入力の件\n~~~' },
  { text: '/make-goals\n1 Issue に1案' },
  { text: '````markdown\n```text\n/make-goals\n```\n````' },
  { text: '~~~~markdown\n~~~text\n/make-goals\n~~~\n~~~~' },
  { text: '```text\n/make-goals' },
  { text: '~~~text\n/make-goals' },
  { text: '~~~text\n/make-goals 1 Issue に1案\n~~~' },
])('delivers quoted, fenced or multiline command-like text as ordinary Web chat: $text', async ({ text }) => {
  const accepted = await api('commands', { kind: 'message', target: 'director', text });
  expect(accepted.status, await accepted.clone().text()).toBe(202);
  await fixture.settled();
  expect(directorHumanTurn(lastPrompt)).toEqual({ text });
  const { conversation } = await json('state?target=director');
  expect(conversation.proposals).toEqual([]);
  expect(conversation.messages.filter(({ role }) => role === 'user'))
    .toEqual([expect.objectContaining({ text })]);
  expect(conversation.messages.find(({ role }) => role === 'user')).not.toHaveProperty('goalProposalRequest');
});

it('does not save a Director creation response to an ordinary Web message', async () => {
  const text = '音声入力のゴール案を作ってください';
  nextProposalResponse = { proposalAction: { kind: 'create' }, summary: {
    managerId: conversationId(manager(repository)), repositoryDirectory: repository, objective: '音声入力',
    acceptanceCriteria: ['The result is observable'], constraints: [], outOfScope: [],
  } };
  const accepted = await api('commands', { kind: 'message', target: 'director', text });
  expect(accepted.status, await accepted.clone().text()).toBe(202);
  await fixture.settled();
  expect(directorHumanTurn(lastPrompt)).toEqual({ text });
  expect((await json('state?target=director')).conversation.proposals).toEqual([]);
  expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
});

it.each(['> /make-goal 音声入力の件', '/make-goals\n1 Issue に1案'])('keeps image-backed %j as an ordinary Director message', async (text) => {
  const response = await api('image-message', { command: { kind: 'message', target: 'director', text },
    images: [clipboardPng.toString('base64')] });
  expect(response.status, await response.clone().text()).toBe(202);
  const { operationId } = z.object({ operationId: z.uuid() }).parse(await response.json());
  await fixture.settled();
  expect(directorHumanTurn(lastPrompt)).toStrictEqual({ text: `${text}\n\n[Image #1]` });
  expect(receivedImages).toHaveBeenCalledExactlyOnceWith([clipboardPng]);
  const { conversation } = await json('state?target=director');
  const entry = conversation.messages.find(({ id, role }) => id === operationId && role === 'user');
  expect(entry?.text).toBe(`${text}\n\n[Image #1]`);
  expect(entry).not.toHaveProperty('goalProposalRequest');
});

it('reuses the receipt and preserves the later image reference when retrying a queued Director proposal', async () => {
  const images = [clipboardPng.toString('base64')];
  const earlier = await api('image-message', {
    command: { kind: 'message', target: 'director', text: 'Earlier attachment', clientOperationId: randomUUID() }, images,
  });
  expect(earlier.status, await earlier.clone().text()).toBe(202);
  await fixture.settled();
  expect(directorHumanTurn(lastPrompt).text).toBe('Earlier attachment\n\n[Image #1]');
  executed.mockClear();
  receivedImages.mockClear();

  const held = deferred<void>();
  const prepare = vi.spyOn(fixture.input, 'prepareImage');
  onTestFinished(() => { prepare.mockRestore(); });
  const tui = await openTui(director);
  const live = vi.fn();
  onTestFinished(tui.onOutput((output) => { if (output.kind === 'user_message') live(output); }));
  const command = { kind: 'message', target: 'director', text: '/make-goals 1 Issue に1案', clientOperationId: randomUUID() };
  const request = { command, images };
  try {
    executionGate = held.promise;
    expect(await tui.submit({ kind: 'message', text: 'Hold the preceding turn' })).toMatchObject({ kind: 'accepted' });
    await fixture.executing(1);

    const first = await api('image-message', request);
    expect(first.status, await first.clone().text()).toBe(202);
    const receipt = z.object({ operationId: z.uuid() }).strict().parse(await first.json());
    expect(await fixture.events.readQueuedWebOperation(command.clientOperationId)).toMatchObject({ event: { command: {
      goalProposalRequest: { mode: 'batch', comment: '1 Issue に1案' }, imageAttachmentIds: [expect.any(String)],
    } } });
    const duplicate = await api('image-message', request);
    expect(duplicate.status, await duplicate.clone().text()).toBe(202);
    expect(await duplicate.json()).toEqual(receipt);
    const otherImage = Buffer.concat([clipboardPng, Buffer.from([0])]).toString('base64');
    expect((await api('image-message', { ...request, images: [otherImage] })).status).toBe(409);
    expect(prepare).toHaveBeenCalledOnce();

    held.resolve();
    await fixture.settled();
    const accepted = await api(`acceptance?id=${command.clientOperationId}&target=director`);
    expect(await accepted.json()).toEqual({ status: 'accepted', receipt });
    expect(executed).toHaveBeenCalledTimes(2);
    expect(receivedImages).toHaveBeenCalledExactlyOnceWith([clipboardPng]);
    expect(directorHumanTurn(lastPrompt).text).toContain('[Image #2]');
    await vi.waitFor(() => expect(live).toHaveBeenCalledWith(expect.objectContaining({
      operationId: receipt.operationId, proposalImages: ['[Image #2]'],
    })));
    const reopened = await openTui(director);
    expect(reopened.getSnapshot().items).toContainEqual(expect.objectContaining({
      operationId: receipt.operationId, proposalImages: ['[Image #2]'],
    }));
    const operations = (await json('log?agent=director')).events?.filter(({ type }) => type === '操作');
    expect(operations).toEqual([expect.objectContaining({
      type: '操作', goalProposalMode: 'batch', message: '1 Issue に1案 [Image #2]',
    })]);
    const history = (await json('state?target=director')).conversation.messages;
    expect(history.find(({ id, role }) => id === receipt.operationId && role === 'user')).toMatchObject({
      text: '', goalProposalRequest: { mode: 'batch', comment: '1 Issue に1案' }, proposalImages: ['[Image #2]'],
    });
  } finally { held.resolve(); }
});

it('rejects a Web creation request without an explicit mode before starting a Director turn', async () => {
  const response = await api('commands', { kind: 'create-proposal', comment: '音声入力の件' });
  expect(response.status).toBe(400);
  expect(executed).not.toHaveBeenCalled();
});

it.each([
  { mode: 'single', comment: '音声入力の件' }, { mode: 'single' }, { mode: 'batch' },
] as const)('preserves the Web $mode selection and operation across acceptance and fresh history reads', async ({ mode, ...details }) => {
  const tui = await openTui(director);
  const delivered = vi.fn();
  const unsubscribe = tui.onOutput((output) => {
    if (output.kind === 'user_message') delivered(output);
  });
  onTestFinished(unsubscribe);
  const clientOperationId = randomUUID();
  const command = { kind: 'create-proposal', mode, ...details, clientOperationId };
  const accepted = await api('commands', command);
  expect(accepted.status, await accepted.clone().text()).toBe(202);
  const receipt = z.object({ operationId: z.uuid() }).parse(await accepted.json());
  await fixture.settled();
  const turn = directorHumanTurn(lastPrompt);
  expect(turn.requestProposal).toBe(true);
  expect(turn.requestProposalBatch).toBe(mode === 'batch' ? true : undefined);
  if ('comment' in details) expect(turn.text).toContain(details.comment);

  const first = (await json('state?target=director')).conversation.messages;
  const [operation] = first.filter(({ id, role }) => id === receipt.operationId && role === 'user');
  expect(operation?.goalProposalRequest).toStrictEqual({ mode, ...details });
  expect(operation?.text).toBe('');
  await vi.waitFor(() => expect(delivered).toHaveBeenCalledWith(expect.objectContaining({
    operationId: receipt.operationId, goalProposalRequest: { mode, ...details },
    ...(mode === 'single' && !('comment' in details) ? { message: '' } : {}),
  })));
  expect(operation?.text).not.toMatch(/\/?make-goals?\b/u);
  for (const language of ['ja', 'en'] as const) {
    expect(operation?.text).not.toContain(getLabel('director.goalProposalRequest', language));
  }
  expect((await json('log?agent=director')).events?.filter(({ type }) => type === '操作')).toEqual([
    { type: '操作', goalProposalMode: mode, message: 'comment' in details ? details.comment : '' },
  ]);

  const duplicate = await api('commands', command);
  expect(duplicate.status, await duplicate.clone().text()).toBe(202);
  expect(await duplicate.json()).toEqual(receipt);
  const conflict = await api('commands', { ...command, mode: mode === 'single' ? 'batch' : 'single' });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).not.toHaveProperty('code');
  expect(await (await api(`acceptance?id=${clientOperationId}&target=director`)).json()).toEqual({ status: 'accepted', receipt });
  const reloaded = (await json('state?target=director')).conversation.messages;
  expect(reloaded.filter(({ id, role }) => id === receipt.operationId && role === 'user')).toEqual([operation]);
  expect(executed).toHaveBeenCalledOnce();
});

it.each(['Web button', 'Web slash command', 'TUI'] as const)(
  'creates a durable proposal owned by the selected Manager from the %s without registering', async (entry) => {
    const assignment = manager(repository);
    const target = conversationId(assignment);
    const request = makeGoalRequest('en', 'manager');
    const summary = { objective: 'Export the columns discussed with this Manager', outOfScope: ['JSON export'],
      acceptanceCriteria: ['The agreed columns appear in CSV'], constraints: [],
      specifications: { gherkin: 'Feature: CSV export\n  Scenario: Export agreed columns' } };
    proposalResponses.set(request.text.split('\n').at(-1)!, { summary, proposalAction: { kind: 'create' } });
    if (entry === 'TUI') {
      const client = await openTui(assignment);
      expect(await client.submit(request)).toMatchObject({ kind: 'accepted' });
    } else {
      const response = await api('commands', entry === 'Web button'
        ? { kind: 'create-proposal', target, mode: 'single', clientOperationId: randomUUID() }
        : { kind: 'message', target, text: '/make-goal', clientOperationId: randomUUID() });
      expect(response.status, await response.clone().text()).toBe(202);
      expect(z.object({ operationId: z.uuid() }).parse(await response.json()).operationId).toBeDefined();
    }
    await fixture.settled();
    const saved = (await fixture.store.read(target))!.record.proposals;
    expect(saved).toEqual([expect.objectContaining({ managerId: target, repositoryDirectory: repository, summary })]);
    const view = (await json(`state?target=${target}`)).conversation;
    expect(view.proposals).toEqual([expect.objectContaining({ proposalId: saved[0]!.proposalId,
      objective: summary.objective, specifications: summary.specifications })]);
    expect((await openTui(assignment)).getSnapshot().state?.proposals).toEqual(saved);
    expect((await new GoalStore(repository).list()).goals).toEqual([]);
    expect((await new GoalStore(alternateRepository).list()).goals).toEqual([]);
    expect((await fixture.store.read(conversationId(director)))?.record.proposals ?? []).toEqual([]);
  },
);

// 27940676 の labels_{ja,en}.yaml に保存された操作の定型文。
const legacyProposalText = {
  Director: {
    ja: '現在の会話で合意した内容に沿ってゴール案を作成してください。新規登録、保存済みの案の編集、登録済みゴールの書き直しから対象に合う操作を選んでください。対象や内容が未確定なら必要な点を質問し、案は作成しないでください。',
    en: 'Prepare a goal proposal based on what was agreed in the current conversation. Choose the action that fits the target: new registration, editing a saved proposal, or revising a registered goal. If the target or agreement is unclear, ask for the missing information without creating a proposal.',
  },
  Manager: {
    ja: '現在の会話から、ゴール登録用の要約を作成してください。目的、範囲外、受け入れ条件、作業の制約を含む構造化応答の summary を返してください。材料が不足して要約できない場合は、理由を message で説明し、summary は null にしてください。',
    en: "Summarize the current conversation for goal registration. Return the objective, out-of-scope items, acceptance criteria, and work constraints in the structured response's summary. If there is insufficient material to summarize, explain why in message and return summary: null.",
  },
} as const;

it.each([
  { audience: 'Director', language: 'ja' },
  { audience: 'Director', language: 'en' },
  { audience: 'Manager', language: 'ja' },
  { audience: 'Manager', language: 'en' },
] as const)('restores old $language Web operations without reclassifying ordinary $audience history', async ({ audience, language }) => {
  const assignment = audience === 'Director' ? director : manager(repository);
  const conversationKey = conversationId(assignment);
  const target = audience === 'Director' ? 'director' : conversationKey;
  const text = legacyProposalText[audience][language];
  const otherText = legacyProposalText[audience === 'Director' ? 'Manager' : 'Director'][language];
  const button = { kind: 'message', text, display: true, requestProposal: true };
  const comment = 'CSV に限定\n列名を含める';
  const directorCommand = `/make-goal${language === 'ja' ? ' ' : '\t'}${comment}`;
  const managerMessage = `${text}\n\n${comment}`;
  const batch = { kind: 'message', requestProposal: true, requestProposalBatch: true };
  const cases: Array<{ command: { text: string } & Record<string, unknown>; hidden?: true; historyText?: string;
    goalProposalRequest?: GoalProposalRequest }> = [
    { command: { kind: 'message', text }, historyText: text },
    { command: { ...button, display: false }, hidden: true },
    { command: { ...button, text: otherText }, historyText: otherText },
    ...(audience === 'Director' ? [
      { command: { ...batch, text: directorCommand }, goalProposalRequest: { mode: 'batch' as const, comment } },
      { command: { kind: 'message', text: directorCommand }, historyText: directorCommand },
      { command: { kind: 'message', requestProposal: true, text: directorCommand }, historyText: directorCommand },
      { command: { kind: 'message', text: '> /make-goal CSV に限定' }, historyText: '> /make-goal CSV に限定' },
      ...[`> ${directorCommand}`, '`/make-goal CSV に限定`', '```\n/make-goal CSV に限定\n```',
        '~~~\n/make-goal CSV に限定\n~~~', '/make-goal\nCSV に限定']
        .map((ordinaryText) => ({ command: { ...batch, text: ordinaryText }, historyText: ordinaryText })),
    ] : [
      { command: { ...button, text: managerMessage }, goalProposalRequest: { mode: 'single' as const, comment } },
      { command: { kind: 'message', text: managerMessage, display: true }, historyText: managerMessage },
      { command: { ...button, text: `${text}\n${comment}` }, historyText: `${text}\n${comment}` },
      { command: { ...button, text: `${otherText}\n\n${comment}` }, historyText: `${otherText}\n\n${comment}` },
    ]),
    { command: { ...button, requestProposalBatch: true }, historyText: text },
    { command: { ...button, imageAttachmentIds: [randomUUID()] }, historyText: text },
    { command: { ...button, proposalReference: { proposalId: randomUUID(), revision: 1 } }, historyText: text },
    { command: { ...button, text: audience === 'Director' ? text : managerMessage,
      goalProposalRequest: { mode: 'single', comment: 'Use CSV' } },
      goalProposalRequest: { mode: 'single', comment: 'Use CSV' } },
    { command: button, goalProposalRequest: { mode: 'single' } },
  ];
  const eventDirectory = join(directory, 'daemon-events');
  await mkdir(eventDirectory, { recursive: true });
  const events = await Promise.all(cases.map(async (testCase, index) => {
    const operationId = randomUUID();
    const eventId = randomUUID();
    const acceptedSequence = index + 1;
    const event = { eventId, requestId: randomUUID(), operationId, conversationId: conversationKey,
      acceptedSequence, lane: 'human', source: 'tui', occurredAt: '2026-12-28T00:00:00Z',
      event: { kind: 'human_command', speaker: { namespace: 'local', id: 'operator' }, command: testCase.command } };
    const result = { operationId, conversationId: conversationKey, generation: acceptedSequence, event,
      outcome: { kind: 'completed', result: { kind: 'reply', message: `Saved reply [${acceptedSequence}]` } } };
    const path = join(eventDirectory, `${createHash('sha256').update(eventId).digest('hex')}.json`);
    const stored = JSON.stringify({ state: 'settled', event, result });
    await writeFile(path, stored, { mode: 0o600 });
    return { ...testCase, operationId, path, stored };
  }));

  const { conversation } = await json(`state?target=${target}`);
  expect(conversation.next).not.toBeNull();
  const messages = [...conversation.messages];
  for (let cursor = conversation.next; cursor !== null;) {
    const { conversation: earlier } = await json(`state?target=${target}&beforeSequence=${cursor.sequence}&beforeRole=${cursor.reply ? 'assistant' : 'user'}`);
    messages.push(...earlier.messages);
    cursor = earlier.next;
  }
  const userMessages = messages.filter(({ role }) => role === 'user');
  for (const { operationId, historyText, hidden, goalProposalRequest } of events) {
    const entry = userMessages.find(({ id }) => id === operationId);
    if (hidden === true) expect(entry).toBeUndefined();
    else if (goalProposalRequest !== undefined) expect.soft(entry).toMatchObject({ text: '', goalProposalRequest });
    else {
      expect(entry).toMatchObject({ text: historyText });
      expect(entry).not.toHaveProperty('goalProposalRequest');
    }
  }
  expect((await json(`state?target=${target}`)).conversation.messages).toEqual(conversation.messages);

  const log = await json(`log?agent=${target}`);
  expect(log.events?.filter(({ type }) => type === '操作' || type === 'あなた')).toEqual(events.filter(({ hidden }) => !hidden)
    .map(({ goalProposalRequest, historyText }) => goalProposalRequest === undefined ? { type: 'あなた', message: historyText }
      : { type: '操作', message: goalProposalRequest.comment ?? '', goalProposalMode: goalProposalRequest.mode }));

  const client = await openTui(assignment);
  const view = assignment.kind === 'daemon'
    ? createElement(DirectorView, { client, lang: language, startedAt: Date.now(), onExit() {} })
    : createElement(ManagerView, { client, lang: language, cwd: repository, initialDiagnostics: [],
      assignment: { ...assignment, repositoryDirectories: [repository] }, onExit() {} });
  const app = render(view);
  const withoutWhitespace = (value: string) => value.replace(/\s/gu, '');
  // Each saved reply delimits its turn, even when an operation and an ordinary message have identical text.
  const transcriptTurns = () => withoutWhitespace(stripAnsi(app.lastFrame() ?? '')).split(/Savedreply\[\d+\]/u);
  try {
    await vi.waitFor(() => expect(transcriptTurns()).toHaveLength(events.length + 1));
    const turns = transcriptTurns();
    for (const [index, { command, hidden }] of events.entries()) {
      if (hidden === true) expect(turns[index]).not.toContain(withoutWhitespace(command.text));
      else expect.soft(turns[index], `${audience} transcript turn ${index + 1}`).toContain(withoutWhitespace(command.text));
    }
  } finally {
    app.unmount();
  }

  const legacySocket = await connectConversationIpc(directory, owner, 'director');
  if (legacySocket === undefined) throw new Error('Legacy Web IPC readiness failed');
  const received: ReceivedItem[] = [];
  const rejected: Error[] = [];
  observeConversationSocket(legacySocket, true, received, rejected);
  const negotiated = conversationReadiness.conversationFeatures;
  const features = vi.spyOn(conversationReadiness, 'conversationFeatures').mockImplementation((socket) => {
    const value = negotiated(socket);
    return socket === legacySocket ? legacyWebFeatures.parse(value) : value;
  });
  const legacy = new ConversationIpcClient(assignment, undefined, { reconnect: false, connectDaemon: async () => legacySocket });
  clients.push(legacy);
  try {
    await legacy.connect();
    await vi.waitFor(() => expect(legacy.getSnapshot().readStatus).toBe('complete'));
    expect(rejected).toEqual([]);
    for (const { operationId, goalProposalRequest, hidden, historyText } of events) {
      const entry = received.find(({ item }) => item.kind === 'user_message' && item.operationId === operationId);
      if (hidden === true) expect(entry).toBeUndefined();
      else expect(entry).toMatchObject({ conversationId: conversationKey, transfer: { purpose: 'snapshot', mode: 'initial' },
        item: { operationId, message: goalProposalRequest === undefined ? historyText : '' } });
    }
  } finally {
    legacy.close();
    features.mockRestore();
  }
  for (const { path, stored } of events) expect(await readFile(path, 'utf8')).toBe(stored);
  expect(executed).not.toHaveBeenCalled();
});

it('uses a Manager comment for a single proposal without enabling Director batch mode', async () => {
  const target = conversationId(manager(repository));
  const comment = 'Use the columns discussed in this conversation';
  const summary = { objective: comment, outOfScope: [], acceptanceCriteria: ['Export the selected columns'], constraints: [] };
  proposalResponses.set(comment, { summary, proposalAction: { kind: 'create' } });
  const response = await api('commands', { kind: 'create-proposal', target, mode: 'single', comment, clientOperationId: randomUUID() });
  expect(response.status).toBe(202);
  await fixture.settled();
  expect(prompted).toHaveBeenCalledWith(`${makeGoalRequest('en', 'manager').text}\n${comment}`);
  expect(proposalBatchMode).toHaveBeenCalledExactlyOnceWith({ modelMode: undefined, promptMode: undefined });
  expect((await fixture.store.read(target))!.record.proposals).toEqual([expect.objectContaining({ managerId: target, summary })]);
  expect((await new GoalStore(repository).list()).goals).toEqual([]);
});

it('rejects approval after the workspace no longer owns the proposal repository', async () => {
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'CSV team', repositoryDirectories: [repository, alternateRepository] });
  const assignment = { kind: 'workspace' as const, workspaceId: workspace.id };
  const target = conversationId(assignment);
  const summary = { objective: 'Workspace proposal', outOfScope: [], acceptanceCriteria: ['CSV export'], constraints: [], repositoryDirectory: repository };
  const request = makeGoalRequest('en', 'manager');
  proposalResponses.set(request.text.split('\n').at(-1)!, { summary, proposalAction: { kind: 'create' } });
  const client = await openTui(assignment);
  await client.submit(request);
  await fixture.settled();
  const pending = (await fixture.store.read(target))!.record.proposals[0]!;
  await removeWorkspaceRepository(directory, workspace.id, repository);
  const response = await api('commands', { kind: 'proposal', target, proposalId: pending.proposalId, revision: pending.revision, approve: true });
  expect(response.status, await response.clone().text()).toBe(409);
  expect((await new GoalStore(repository).list()).goals).toEqual([]);
  expect((await fixture.store.read(target))!.record.proposals).toEqual([pending]);
});

it('registers a Manager conversation proposal in its repository only after human approval', async () => {
  const preparedBranch = vi.spyOn(goalGit, 'prepareGoalBranch').mockResolvedValue({
    branch: 'takt/20261222T0231-goal-csv', startBranch: 'main', integrationBranch: 'main', commit: 'a'.repeat(40),
  });
  const createBranch = vi.spyOn(goalGit, 'createGoalBranch').mockImplementation(() => {});
  const existingBranches = vi.spyOn(goalGitCommand, 'runGoalGit').mockResolvedValue({ output: Buffer.alloc(0), truncated: false, code: 0 });
  onTestFinished(() => { preparedBranch.mockRestore(); createBranch.mockRestore(); existingBranches.mockRestore(); });
  const target = conversationId(manager(repository));
  const request = makeGoalRequest('en', 'manager');
  const summary = { objective: 'Register the agreed CSV export', acceptanceCriteria: ['CSV can be downloaded'],
    outOfScope: [], constraints: [], specifications: { gherkin: 'Feature: CSV download' } };
  proposalResponses.set(request.text.split('\n').at(-1)!, { summary, proposalAction: { kind: 'create' } });
  const client = await openTui(manager(repository));
  expect(await client.submit(request)).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const pending = (await fixture.store.read(target))!.record.proposals[0]!;
  expect((await new GoalStore(repository).list()).goals).toEqual([]);
  const approval = await api('commands', { kind: 'proposal', target, proposalId: pending.proposalId,
    revision: pending.revision, approve: true, createIssue: false, clientOperationId: randomUUID() });
  expect(approval.status, await approval.clone().text()).toBe(202);
  const receipt = receiptSchema.parse(await approval.json());
  await fixture.settled();
  expect(await json(operationPath(receipt))).toMatchObject({ status: 'completed' });
  expect((await new GoalStore(repository).list()).goals).toEqual([expect.objectContaining(summary)]);
  expect((await new GoalStore(alternateRepository).list()).goals).toEqual([]);
  expect((await fixture.store.read(target))!.record).toMatchObject({ proposals: [],
    approvals: [expect.objectContaining({ state: 'registered', proposalId: pending.proposalId })] });
});

it.each([
  'Export only selected columns',
  '/make-goal Export only selected columns',
])('edits and explicitly dismisses the saved Manager proposal through the Web conversation with %j', async (text) => {
  const target = conversationId(manager(repository));
  const request = makeGoalRequest('en', 'manager');
  const summary = { objective: 'Export all columns', acceptanceCriteria: ['Export CSV'], outOfScope: [], constraints: [] };
  proposalResponses.set(request.text.split('\n').at(-1)!, { summary, proposalAction: { kind: 'create' } });
  const client = await openTui(manager(repository));
  expect(await client.submit(request)).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const pending = (await fixture.store.read(target))!.record.proposals[0]!;
  nextProposalResponse = { summary: { ...summary, objective: text },
    proposalAction: { kind: 'revise', proposalId: pending.proposalId, revision: pending.revision } };
  const edited = await api('commands', { kind: 'message', target, text,
    proposalReference: { proposalId: pending.proposalId, revision: pending.revision } });
  expect(edited.status, await edited.clone().text()).toBe(202);
  await fixture.settled();
  const revised = (await fixture.store.read(target))!.record.proposals[0]!;
  expect(revised).toMatchObject({ proposalId: pending.proposalId, revision: pending.revision + 1,
    managerId: target, summary: { objective: text } });
  expect((await json(`state?target=${target}`)).conversation.proposals).toEqual([
    expect.objectContaining({ proposalId: pending.proposalId, revision: revised.revision, objective: text }),
  ]);
  expect((await api('commands', { kind: 'proposal', target, proposalId: pending.proposalId,
    revision: pending.revision, approve: true })).status).toBe(409);
  const dismissed = await api('commands', { kind: 'proposal', target, proposalId: revised.proposalId,
    revision: revised.revision, approve: false });
  expect(dismissed.status, await dismissed.clone().text()).toBe(202);
  await fixture.settled();
  expect((await json(`state?target=${target}`)).conversation.proposals).toEqual([]);
  expect((await fixture.store.read(target))!.record.approvals).toContainEqual(expect.objectContaining({
    state: 'dismissed', proposalId: revised.proposalId, revision: revised.revision,
  }));
  expect((await new GoalStore(repository).list()).goals).toEqual([]);
});

it.each((['TUI', 'Web'] as const).flatMap((entry) =>
  (['first', 'second', 'outside'] as const).map((selection) => ({ entry, selection }))))(
  'restricts a workspace Manager proposal from $entry to its assigned repositories: $selection', async ({ entry, selection }) => {
    const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'CSV team',
      repositoryDirectories: [repository, alternateRepository] });
    const assignment = { kind: 'workspace' as const, workspaceId: workspace.id };
    const target = conversationId(assignment);
    const outside = join(directory, 'outside');
    await mkdir(outside);
    await registerProject({ globalConfigDirectory: directory, projectDirectory: outside, command: 'manager', managerUsed: true });
    const repositoryDirectory = selection === 'first' ? repository : selection === 'second' ? alternateRepository : outside;
    const request = makeGoalRequest('en', 'manager');
    const summary = { objective: 'Workspace CSV export', acceptanceCriteria: ['Export CSV'], outOfScope: [], constraints: [],
      specifications: { gherkin: 'Feature: Workspace CSV export' } };
    proposalResponses.set(request.text.split('\n').at(-1)!, { proposalAction: { kind: 'create' }, summary: { ...summary, repositoryDirectory } });
    let operationId: string;
    if (entry === 'Web') {
      const response = await api('commands', { kind: 'create-proposal', target, mode: 'single', clientOperationId: randomUUID() });
      expect(response.status, await response.clone().text()).toBe(202);
      operationId = z.object({ operationId: z.uuid() }).parse(await response.json()).operationId;
    } else {
      const accepted = await (await openTui(assignment)).submit(request);
      expect(accepted).toMatchObject({ kind: 'accepted' });
      if (accepted.kind !== 'accepted') throw new Error('Expected a proposal creation receipt');
      operationId = accepted.operationId;
    }
    await fixture.settled();
    const record = (await fixture.store.read(target))!.record;
    expect(record.proposals).toEqual(selection === 'outside' ? [] : [expect.objectContaining({ managerId: target, repositoryDirectory, summary })]);
    expect((await json(`state?target=${target}`)).conversation.proposals).toEqual(selection === 'outside' ? [] : [
      expect.objectContaining({ proposalId: record.proposals[0]!.proposalId, objective: summary.objective, specifications: summary.specifications }),
    ]);
    const restored = await openTui(assignment);
    expect(restored.getSnapshot().state?.proposals).toEqual(record.proposals);
    expect(restored.getSnapshot().items.find((item) => item.kind === 'turn_result' && item.operationId === operationId))
      .toMatchObject({ kind: 'turn_result', operationId, result: { kind: selection === 'outside' ? 'error' : 'reply' } });
    for (const path of [repository, alternateRepository, outside]) expect((await new GoalStore(path).list()).goals).toEqual([]);
  },
);

it.each(['Web composer', 'Web command', 'TUI'] as const)('saves six independent Director proposals in one %s request without overwriting an existing draft', async (port) => {
  const comment = 'おすすめを1 Issueにつき1案';
  const request = `/make-goals ${comment}`;
  const managerId = conversationId(manager(repository));
  const summary = { managerId, repositoryDirectory: repository, objective: 'Existing draft',
    acceptanceCriteria: ['The result is observable'], constraints: [], outOfScope: [] };
  const issues = [2215, 2218, 2212, 2201, 2200, 2206];
  const summaries = issues.map((issue) => ({
    ...summary, title: `Issue #${issue}: Fix the fixture`,
    objective: `Fix Issue #${issue}: https://github.com/example/project/issues/${issue}`,
  }));
  const tui = await openTui(director);
  proposalResponses.set(summary.objective, { summary, proposalAction: { kind: 'create' } });
  expect(await tui.submit({ kind: 'message', text: summary.objective, requestProposal: true })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const before = (await fixture.store.read(conversationId(director)))!.record;
  expect(before.proposals).toHaveLength(1);
  nextProposalResponse = { summary: null, proposalAction: { kind: 'create_batch', summaries } };

  if (port !== 'TUI') {
    const accepted = await api('commands', port === 'Web composer'
      ? { kind: 'create-proposal', mode: 'batch', comment, clientOperationId: randomUUID() }
      : { kind: 'message', target: 'director', text: request, clientOperationId: randomUUID() });
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const { operationId } = z.object({ operationId: z.uuid() }).parse(await accepted.json());
    await fixture.settled();
    expect((await readyDirectorNoticeState()).conversation.messages).toContainEqual(expect.objectContaining({
      id: operationId, goalProposalRequest: { mode: 'batch', comment },
    }));
  } else {
    const polling = vi.spyOn(tui, 'refresh').mockResolvedValue(undefined);
    const app = render(createElement(DirectorView, { client: tui, startedAt: Date.now(), lang: 'en', onExit() {} }));
    try {
      app.stdin.write(`\u001b[200~${request}\u001b[201~`);
      app.stdin.write('\r');
      await vi.waitFor(() => expect(proposalBatchMode).toHaveBeenLastCalledWith({ modelMode: true, promptMode: true }));
      await fixture.settled();
    } finally {
      app.unmount();
      polling.mockRestore();
    }
  }

  const { conversation } = await json('state?target=director');
  const stored = (await fixture.store.read(conversationId(director)))!.record;
  expect(stored.revision, JSON.stringify(conversation.messages)).toBe(before.revision + 1);
  expect(stored.proposals[0]).toEqual(before.proposals[0]);
  expect(stored.proposals.slice(1).map(({ summary: { objective } }) => objective)).toEqual(summaries.map(({ objective }) => objective));
  expect(stored.proposals.slice(1).map(({ revision }) => revision)).toEqual(issues.map(() => 1));
  expect(new Set(stored.proposals.map(({ proposalId }) => proposalId)).size).toBe(7);
  expect(stored.approvals).toEqual(before.approvals);
  expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
  expect(proposalBatchMode).toHaveBeenLastCalledWith({ modelMode: true, promptMode: true });
  expect(directorHumanTurn(lastPrompt).text).toContain(comment);
  expect((await openTui(director)).getSnapshot().state?.proposals).toEqual(stored.proposals);
  expect(conversation.proposals.map(({ proposalId, revision }) => ({ proposalId, revision })))
    .toEqual(stored.proposals.map(({ proposalId, revision }) => ({ proposalId, revision })));
  const [first, second] = conversation.proposals.slice(1);
  if (first === undefined || second === undefined) throw new Error('Missing batch proposals');
  const dismissed = await api('commands', { kind: 'proposal', target: 'director', approve: false, proposalId: first.proposalId, revision: first.revision });
  expect(dismissed.status).toBe(202);
  await fixture.settled();
  const remaining = (await json('state?target=director')).conversation.proposals;
  expect(remaining.map(({ proposalId }) => proposalId))
    .toEqual(conversation.proposals.filter(({ proposalId }) => proposalId !== first.proposalId).map(({ proposalId }) => proposalId));
  expect(remaining).toContainEqual(second);
});

it.each([
  { command: '/make-goal', message: '残りは1件です。もう一度 /make-goal で作れます。残りだけまとめて作るなら /make-goals 検索履歴だけ と指定してください。' },
  { command: '/make-goals', message: '合意した2件の案を作りました。' },
] as const)('saves the requested drafts and returns the Director reply after $command without a comment', async ({ command, message }) => {
  const agreed = ['音声入力', '検索履歴'];
  const discussion = await api('commands', { kind: 'message', target: 'director', text: `合意した案は${agreed.join('と')}です。` });
  expect(discussion.status).toBe(202);
  await fixture.settled();
  expect((await json('state?target=director')).conversation.proposals).toEqual([]);

  const summaries = agreed.map((objective) => ({ objective, managerId: conversationId(manager(repository)),
    repositoryDirectory: repository, acceptanceCriteria: ['The result is observable'], constraints: [], outOfScope: [] }));
  const batch = command === '/make-goals';
  nextProposalResponse = batch
    ? { summary: null, proposalAction: { kind: 'create_batch', summaries }, message }
    : { summary: summaries[0]!, proposalAction: { kind: 'create' }, message };
  const accepted = await api('commands', { kind: 'message', target: 'director', text: command });
  expect(accepted.status, await accepted.clone().text()).toBe(202);
  const { operationId } = z.object({ operationId: z.uuid() }).parse(await accepted.json());
  await fixture.settled();

  const turn = directorHumanTurn(lastPrompt);
  expect(turn.requestProposal).toBe(true);
  expect(turn.requestProposalBatch).toBe(batch ? true : undefined);
  const { conversation } = await readyConversationState();
  expect(conversation.proposals.map(({ objective }) => objective)).toEqual(batch ? agreed : agreed.slice(0, 1));
  expect(new Set(conversation.proposals.map(({ proposalId }) => proposalId)).size).toBe(batch ? 2 : 1);
  expect(conversation.messages).toContainEqual(expect.objectContaining({ id: operationId, role: 'assistant', text: message }));
  expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
  if (batch) return;

  nextProposalResponse = { summary: null, proposalAction: { kind: 'create_batch', summaries: summaries.slice(1) } };
  const followup = await api('commands', { kind: 'message', target: 'director', text: '/make-goals 検索履歴だけ' });
  expect(followup.status, await followup.clone().text()).toBe(202);
  await fixture.settled();
  expect(directorHumanTurn(lastPrompt).goalProposalRequest).toStrictEqual({ mode: 'batch', comment: '検索履歴だけ' });
  const [first, ...remaining] = (await json('state?target=director')).conversation.proposals;
  expect(first).toEqual(conversation.proposals[0]);
  expect(remaining.map(({ objective }) => objective)).toEqual(['検索履歴']);
});

it.each([
  { audience: 'Director', text: '/make-goals', image: false },
  { audience: 'Director', text: '/make-goals 1 Issue に1案', comment: '1 Issue に1案', image: false },
  { audience: 'Director', text: '/make-goals 1 Issue に1案', comment: '1 Issue に1案', image: true },
  { audience: 'Manager', text: '/make-goals', image: false },
  { audience: 'Manager', text: '/make-goals 1 Issue に1案', comment: '1 Issue に1案', image: false },
  { audience: 'Manager', text: '/make-goals 1 Issue に1案', comment: '1 Issue に1案', image: true },
])('creates new $audience drafts for $text with an attached proposal (image=$image)', async ({ audience, text, comment, image }) => {
  const assignment = audience === 'Director' ? director : manager(repository);
  const conversationKey = conversationId(assignment);
  const target = audience === 'Director' ? 'director' : conversationKey;
  const managerId = conversationId(manager(repository));
  const summary = { objective: 'Existing article list', outOfScope: ['Editing posts'],
    acceptanceCriteria: ['Published articles are listed'], compatibility: 'Not applicable', constraints: [] };
  const client = await openTui(assignment);
  nextProposalResponse = { summary: { ...summary, managerId, repositoryDirectory: repository }, proposalAction: { kind: 'create' } };
  expect(await client.submit({ kind: 'message', text: 'Prepare the first draft', requestProposal: true }))
    .toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const [existing] = (await fixture.store.read(conversationKey))!.record.proposals;
  expect(existing?.summary.objective).toBe(summary.objective);
  if (existing === undefined) throw new Error('Expected an existing proposal');
  const summaries = [
    { ...summary, objective: 'Search articles', acceptanceCriteria: ['Search results are visible'] },
    { ...summary, objective: 'Export articles', acceptanceCriteria: ['Articles can be downloaded'] },
  ];
  if (audience === 'Director') {
    nextProposalResponse = { summary: null, proposalAction: { kind: 'create_batch',
      summaries: summaries.map((draft) => ({ ...draft, managerId, repositoryDirectory: repository })) } };
  } else {
    nextManagerProposalResponse = { message: 'Two drafts are ready', summary: summaries, proposalAction: { kind: 'create_batch' } };
  }
  const command = { kind: 'message', target, text, clientOperationId: randomUUID(),
    proposalReference: { proposalId: existing.proposalId, revision: existing.revision } };

  const response = image === true
    ? await api('image-message', { command, images: [clipboardPng.toString('base64')] }) : await api('commands', command);
  expect(response.status, await response.clone().text()).toBe(202);
  const { operationId } = z.object({ operationId: z.uuid() }).parse(await response.json());
  await fixture.settled();

  const request = { mode: 'batch', ...(comment === undefined ? {} : { comment }) };
  const turn = directorHumanTurn(lastPrompt);
  expect(turn).toMatchObject({ requestProposal: true, requestProposalBatch: true });
  expect(turn.goalProposalRequest).toStrictEqual(request);
  expect(turn.attachedProposal).toBeUndefined();
  if (image === true) expect(receivedImages).toHaveBeenCalledExactlyOnceWith([clipboardPng]);
  const { proposals } = (await fixture.store.read(conversationKey))!.record;
  expect(proposals[0]).toEqual(existing);
  expect(proposals.slice(1).map(({ summary: draft }) => draft.objective)).toEqual(summaries.map(({ objective }) => objective));
  expect(new Set(proposals.map(({ proposalId }) => proposalId)).size).toBe(3);
  const entry = (await json(`state?target=${target}`)).conversation.messages.find(({ id, role }) => id === operationId && role === 'user');
  expect(entry).toMatchObject({ text: '', ...(image === true ? { proposalImages: ['[Image #1]'] } : {}) });
  expect(entry?.goalProposalRequest).toStrictEqual(request);
  expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
});

it('rejects an invalid batch atomically and rejects batch output from ordinary and scoped messages', async () => {
  const managerId = conversationId(manager(repository));
  const summary = { managerId, repositoryDirectory: repository, objective: 'Retain this pending proposal',
    acceptanceCriteria: ['The result is observable'], constraints: [], outOfScope: [] };
  proposalResponses.set(summary.objective, { summary, proposalAction: { kind: 'create' } });
  const tui = await openTui(director);
  expect(await tui.submit({ kind: 'message', text: summary.objective, requestProposal: true })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const before = (await fixture.store.read(conversationId(director)))!.record;
  const valid = { ...summary, objective: 'New draft' };
  const goal = await new GoalStore(repository).create(goalRecord());
  const activeGoal = (await json('state')).inventory.goals.find(({ goalId }) => goalId === goal.id);
  const existing = before.proposals[0];
  if (activeGoal === undefined || existing === undefined) throw new Error('Missing scoped fixture');
  const proposalReference = { proposalId: existing.proposalId, revision: existing.revision };
  for (const attempt of [
    { text: '/make-goals invalid second item', batch: true, summaries: [valid, { ...summary, repositoryDirectory: alternateRepository }] },
    { text: '> /make-goal quoted command', batch: false, summaries: [valid] },
    { text: '/make-goals-extra similarly named', batch: false, summaries: [valid] },
    { text: '> /make-goals scoped goal', batch: false, summaries: [valid], goal: activeGoal.id },
    ...['> /make-goals', '`/make-goals`', '```text\n/make-goals\n```', '~~~text\n/make-goals\n~~~', '/make-goals\n1 Issue に1案']
      .map((text) => ({ text, batch: false, summaries: [valid], proposalReference })),
  ]) {
    const { batch, summaries, ...input } = attempt;
    nextProposalResponse = { summary: null, proposalAction: { kind: 'create_batch', summaries } };
    const command = { kind: 'message', target: 'director', ...input };
    const response = await api('commands', command);
    expect(response.status, await response.clone().text()).toBe(202);
    const { operationId } = z.object({ operationId: z.uuid() }).parse(await response.json());
    await fixture.settled();
    expect(proposalBatchMode).toHaveBeenLastCalledWith({ modelMode: batch ? true : undefined, promptMode: batch ? true : undefined });
    const { conversation } = await json('state?target=director');
    expect(conversation.messages.find(({ id, role }) => id === operationId && role === 'assistant')).toMatchObject({ text: expect.stringMatching(/\S/u) });
    expect(conversation.messages.find(({ id, role }) => id === operationId && role === 'assistant')).not.toHaveProperty('speech');
    const current = (await fixture.store.read(conversationId(director)))!.record;
    expect(current.proposals).toEqual(before.proposals);
    expect(current.revision).toBe(before.revision);
    if ('proposalReference' in input) {
      const { attachedProposal, goalProposalRequest, text } = directorHumanTurn(lastPrompt);
      expect(attachedProposal).toEqual(proposalReference);
      expect(goalProposalRequest).toBeUndefined();
      expect(displayedConversationMessage(text).text).toBe(input.text);
      expect(conversation.messages.find(({ id, role }) => id === operationId && role === 'user'))
        .toMatchObject({ text: input.text, attachment: { kind: 'proposal', id: existing.proposalId, revision: existing.revision } });
    }
  }
});

it('reads both TUI proposal modes and their comment from saved Web history', async () => {
  const tui = await openTui(director);
  for (const mode of ['single', 'batch'] as const) {
    const request = { mode, comment: '音声入力の件' };
    const receipt = await tui.submit(makeGoalRequest('ja', 'director', request));
    if (receipt.kind !== 'accepted') throw new Error(`TUI submission failed: ${receipt.code}`);
    await fixture.settled();
    expect(directorHumanTurn(lastPrompt).goalProposalRequest).toStrictEqual(request);
    const turns = await new FileEventStore(directory).readTurns(conversationId(director));
    expect(turns.find(({ operationId }) => operationId === receipt.operationId)?.goalProposalRequest).toStrictEqual(request);
    const { conversation } = await json('state?target=director');
    const entry = conversation.messages.find(({ id, role }) => id === receipt.operationId && role === 'user');
    expect(entry).toMatchObject({ text: '', goalProposalRequest: request });
  }
});

it.each(['ja', 'en'] as const)('keeps Web and TUI connected when the daemon lacks goal proposal metadata support (%s)', async (language) => {
  await writeFile(join(directory, 'config.yaml'), `provider: mock\nlanguage: ${language}\n`);
  const hello = z.object({ protocolVersion: z.literal(1), type: z.literal('response'),
    requestId: z.enum([DIRECTOR_HELLO_ID, 'readiness']), result: z.object({ owner: z.unknown(), features: z.record(z.string(), z.unknown()) }) });
  const helloIds: string[] = [];
  const writeFrame = conversationFrames.writeConversationFrame;
  const frame = vi.spyOn(conversationFrames, 'writeConversationFrame').mockImplementation((socket, value) => {
    const response = hello.safeParse(value);
    if (!response.success) return writeFrame(socket, value);
    const { requestId, result: { owner, features } } = response.data;
    helloIds.push(requestId);
    expect(features.goalProposalRequest).toBe(true);
    delete features.goalProposalRequest;
    if (requestId === DIRECTOR_HELLO_ID) {
      expect(features).toMatchObject({ directorProposalBatch: true, webOperationIds: true });
    }
    return writeFrame(socket, { ...response.data, result: requestId === DIRECTOR_HELLO_ID ? { owner, features } : { owner } });
  });
  const submit = vi.spyOn(fixture.input, 'submit');
  const prepare = vi.spyOn(fixture.input, 'prepareImage');
  onTestFinished(() => { frame.mockRestore(); submit.mockRestore(); prepare.mockRestore(); });
  const advice = getLabel('director.unsupportedGoalProposalRequest', language);
  expect(advice).toContain('TAKT_CONFIG_DIR');
  expect(advice).toContain('takt daemon stop');
  expect(advice).toContain('takt daemon --resident');
  for (const command of [
    { kind: 'create-proposal', mode: 'single', comment: '音声入力の件' },
    { kind: 'message', target: 'director', text: '/make-goals 1 Issue に1案' },
  ]) {
    const response = await api('commands', { ...command, clientOperationId: randomUUID() });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: advice, code: 'unsupported_goal_proposal_request' });
  }
  for (const text of ['/make-goal 音声入力の件', '/make-goals 1 Issue に1案']) {
    const rejected = await api('image-message', { images: [clipboardPng.toString('base64')],
      command: { kind: 'message', target: 'director', text, clientOperationId: randomUUID() } });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({ error: advice, code: 'unsupported_goal_proposal_request' });
  }
  expect(prepare).not.toHaveBeenCalled();
  const tui = await openTui(director);
  for (const mode of ['single', 'batch'] as const) {
    expect(await tui.submit(makeGoalRequest(language, 'director', { mode, comment: '音声入力の件' }))).toEqual({
      kind: 'error', code: 'unsupported_goal_proposal_request', message: advice,
    });
  }
  expect(submit).not.toHaveBeenCalled();
  expect(executed).not.toHaveBeenCalled();

  const response = await api('commands', { kind: 'message', target: 'director', text: '通常の Web 発言', clientOperationId: randomUUID() });
  expect(response.status, await response.clone().text()).toBe(202);
  await fixture.settled();
  expect(await tui.submit({ kind: 'message', text: '通常の TUI 発言' })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  expect(tui.getSnapshot().connection).toBe('connected');
  expect(helloIds).toEqual([DIRECTOR_HELLO_ID, DIRECTOR_HELLO_ID, DIRECTOR_HELLO_ID, 'readiness']);
  expect(submit).toHaveBeenCalledTimes(2);
});

function useLegacyHello() {
  const hello = z.object({ protocolVersion: z.literal(1), type: z.literal('response'), requestId: z.literal(DIRECTOR_HELLO_ID),
    result: z.object({ owner: z.unknown() }) });
  const writeFrame = conversationFrames.writeConversationFrame;
  return vi.spyOn(conversationFrames, 'writeConversationFrame').mockImplementation((socket, value) => {
    const response = hello.safeParse(value);
    return writeFrame(socket, response.success ? response.data : value);
  });
}

// These fields were accepted by the Web IPC v1 client at 27940676.
const legacyWebFeatures = z.object({
  inheritAgentOverrides: z.boolean(), workerStatus: z.boolean(), webOperationIds: z.literal(true).optional(),
  quintProposalVerification: z.literal(true).optional(), proposalIssueChoice: z.literal(true).optional(),
  proposalDiscussion: z.literal(true).optional(), directorGoalDeletion: z.literal(true).optional(),
  directorProposalBatch: z.literal(true).optional(), goalAgreementVersions: z.literal(true).optional(), restartGeneration: z.uuid().optional(),
});
const legacyOpen = z.object({
  conversationId: ConversationIdSchema, assignment: ConversationAssignmentSchema, binding: PortBindingSchema,
  speaker: ConversationActorSchema, agentOverrides: ConversationAgentOverridesSchema.optional(),
  goalAgreementVersions: z.literal(true).optional(),
}).strict();
const ipcSequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const legacyLiveMessage = z.object({ kind: z.literal('user_message'), operationId: z.uuid(), message: z.string() }).strict();
const legacyHistoryMessage = legacyLiveMessage.extend({ operationId: z.string().min(1).max(128),
  acceptedSequence: ipcSequence, pending: z.boolean() });
const legacyManagerState = z.looseObject({ state: z.looseObject({
  assignment: ConversationAssignmentSchema, revision: ipcSequence,
  proposals: z.array(z.looseObject({ revision: ipcSequence })),
}).refine(({ assignment, revision, proposals }) => assignment.kind === 'daemon'
  || proposals.length <= 1 && proposals.every((proposal) => proposal.revision === revision), 'Inconsistent conversation state') });

const transferEnvelope = z.object({ type: z.literal('event'), conversationId: ConversationIdSchema,
  output: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('transfer_start'), transferId: z.uuid(), purpose: z.enum(['snapshot', 'output']),
      mode: z.enum(['initial', 'delta']).optional(), operationId: z.uuid().nullable() }),
    z.object({ kind: z.literal('transfer_data'), transferId: z.uuid(), finalFragment: z.boolean(), data: z.string() }),
    z.object({ kind: z.enum(['transfer_end', 'transfer_error']), transferId: z.uuid() }),
  ]),
});
type TransferStart = Extract<z.infer<typeof transferEnvelope>['output'], { kind: 'transfer_start' }>;
const wireItem = z.looseObject({ kind: z.string() });
type ReceivedItem = { legacy: boolean; conversationId: string; transfer: TransferStart; item: z.infer<typeof wireItem> };

function observeConversationSocket(socket: Socket, legacy: boolean, items: ReceivedItem[], rejected: Error[]): void {
  const decoder = new conversationFrames.ConversationFrameDecoder();
  const transfers = new Map<string, { transfer: TransferStart; fragments: Buffer[] }>();
  socket.prependListener('data', (bytes: Buffer) => {
    try {
      for (const value of decoder.decode(bytes)) {
        const frame = transferEnvelope.safeParse(value);
        if (!frame.success) continue;
        const { conversationId: id, output } = frame.data;
        if (output.kind === 'transfer_start') {
          transfers.set(output.transferId, { transfer: output, fragments: [] });
        } else if (output.kind === 'transfer_data') {
          const received = transfers.get(output.transferId);
          if (received === undefined) throw new Error('Transfer data before start');
          received.fragments.push(Buffer.from(output.data, 'base64'));
          if (!output.finalFragment) continue;
          const item = wireItem.parse(JSON.parse(Buffer.concat(received.fragments).toString('utf8')));
          received.fragments.length = 0;
          items.push({ legacy, conversationId: id, transfer: received.transfer, item });
          if (!legacy) continue;
          if (item.kind === 'user_message') {
            const schema = received.transfer.purpose === 'snapshot' ? legacyHistoryMessage : legacyLiveMessage;
            schema.parse(item);
          } else if (item.kind === 'state' || item.kind === 'pending' || item.kind === 'running') {
            legacyManagerState.parse(item);
          }
        } else {
          transfers.delete(output.transferId);
        }
      }
    } catch (error) {
      rejected.push(new Error('Web IPC receive failed', { cause: error }));
      socket.destroy();
    }
  });
}

it.each(['history', 'live'] as const)('keeps the running IPC v1 Web dashboard connected across daemon replacement for %s', async (path) => {
  const legacySockets = new Set<Socket>();
  const items: ReceivedItem[] = [];
  const rejected: Error[] = [];
  let legacy = true;
  const connect = daemonLifecycle.connectOrStartIndependentDaemon;
  const connection = vi.spyOn(daemonLifecycle, 'connectOrStartIndependentDaemon').mockImplementation(async (configDirectory) => {
    const legacyClient = legacy;
    const socket = await connect(configDirectory);
    if (legacyClient) legacySockets.add(socket);
    observeConversationSocket(socket, legacyClient, items, rejected);
    return socket;
  });
  const negotiated = conversationReadiness.conversationFeatures;
  const features = vi.spyOn(conversationReadiness, 'conversationFeatures').mockImplementation((socket) => {
    const value = negotiated(socket);
    return legacySockets.has(socket) && value !== undefined ? legacyWebFeatures.parse(value) : value;
  });
  const modern = new DirectorDashboard(directory);
  onTestFinished(() => { modern.close(); features.mockRestore(); connection.mockRestore(); });

  const assignment = path === 'history' ? director : manager(repository);
  const id = conversationId(assignment);
  const target = path === 'history' ? 'director' : id;
  const statePath = `state?target=${target}` as const;
  const legacyState = async () => {
    legacy = true;
    const response = await api(statePath);
    expect(rejected.map(({ cause }) => cause)).toEqual([]);
    expect(response.status, await response.clone().text()).toBe(200);
    const state = await response.json() as Awaited<ReturnType<typeof modern.read>>;
    if (state.conversation === undefined) throw new Error('Missing conversation');
    return state.conversation;
  };
  const sendOrdinary = async (text: string) => {
    const sent = await api('commands', { kind: 'message', target, text });
    expect(sent.status, await sent.clone().text()).toBe(202);
    await fixture.settled();
    return z.object({ operationId: z.uuid() }).parse(await sent.json()).operationId;
  };
  const reply = (text: string) => expect.objectContaining({ role: 'assistant', text: `応答 ${text}` });

  const before = 'Read before daemon replacement';
  await legacyState();
  const beforeId = await sendOrdinary(before);
  const previousMessages = expect.arrayContaining([
    expect.objectContaining({ id: beforeId, role: 'user', text: before }), reply(before),
  ]);
  expect((await legacyState()).messages).toEqual(previousMessages);
  const previousSockets = [...legacySockets];
  await ipc.close();
  await fixture.close();
  const successor = { ...owner, version: 'upgraded' };
  await writeDaemonOwner(directory, successor);
  fixture = await conversationDaemon(directory, conversationRuntime);
  ipc = await createConversationIpcServer(directory, successor, fixture.input);

  if (path === 'live') expect((await legacyState()).messages).toEqual(previousMessages);
  legacy = false;
  const query = new URLSearchParams({ target });
  await modern.read(query);
  const comment = 'Use CSV';
  const goalProposalRequest = { mode: 'batch', comment };
  const proposalImages = ['[Image #1]'];
  const drafts = ['Export reports', 'Search archived reports'];
  if (path === 'live') nextManagerProposalResponse = { message: 'Two drafts are ready', proposalAction: { kind: 'create_batch' },
    summary: drafts.map((objective) => ({ objective, acceptanceCriteria: ['Observe the saved draft'], compatibility: 'Not applicable', constraints: [], outOfScope: [] })) };
  const { operationId } = await modern.sendImageMessage({ command: { kind: 'message', target, text: `/make-goals ${comment}` },
    images: [clipboardPng.toString('base64')] });
  await fixture.settled();
  const current = await vi.waitFor(async () => {
    const { conversation } = await modern.read(query);
    expect(conversation?.historyStatus).toBeUndefined();
    expect(conversation?.messages).toContainEqual(expect.objectContaining({ id: operationId, role: 'user', text: '', goalProposalRequest, proposalImages }));
    return conversation;
  });
  expect(items).toContainEqual(expect.objectContaining({ legacy: false, conversationId: id, transfer: expect.objectContaining({ purpose: 'output' }),
    item: expect.objectContaining({ kind: 'user_message', operationId, goalProposalRequest, proposalImages }) }));

  if (path === 'live') {
    expect(current?.proposals.map(({ objective }) => objective)).toEqual(drafts);
    await vi.waitFor(() => expect(rejected.length > 0 || items.some((entry) => entry.legacy && entry.conversationId === id
      && entry.item.kind === 'pending' && entry.transfer.operationId === operationId)).toBe(true));
    expect(rejected.map(({ cause }) => cause)).toEqual([]);
    expect(items).toContainEqual(expect.objectContaining({ legacy: true, conversationId: id,
      transfer: expect.objectContaining({ purpose: 'output' }), item: { kind: 'user_message', operationId, message: '' } }));
  }
  const restored = await legacyState();
  expect(restored.messages).toEqual(previousMessages);
  if (path === 'live') expect(restored.proposals.map(({ proposalId }) => proposalId)).toEqual([current?.proposals.at(-1)?.proposalId]);
  expect(items).toContainEqual(expect.objectContaining({ legacy: true, conversationId: id,
    transfer: expect.objectContaining({ purpose: 'snapshot', mode: path === 'history' ? 'initial' : 'delta' }),
    item: expect.objectContaining({ kind: 'user_message', operationId, message: '' }) }));
  expect(restored.messages).not.toContainEqual(expect.objectContaining({ id: operationId, role: 'user', text: expect.stringMatching(/\S/u) }));
  await vi.waitFor(() => expect(previousSockets.every((socket) => socket.destroyed)).toBe(true));
  const liveSockets = () => [...legacySockets].filter((socket) => !socket.destroyed);
  const upgradedReads = liveSockets();
  expect(upgradedReads.length).toBeGreaterThan(0);
  const after = 'Read after proposal operation';
  const ordinaryId = await sendOrdinary(after);
  // History reads reconnect independently. The first send attaches the submit client to the replacement.
  const upgradedSockets = liveSockets();
  expect(upgradedSockets).toEqual([...upgradedReads, expect.anything()]);
  const continued = await legacyState();
  expect(continued.messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: ordinaryId, role: 'user', text: after }), reply(after),
  ]));
  expect(items).toContainEqual(expect.objectContaining({ legacy: true, conversationId: id,
    transfer: expect.objectContaining({ purpose: 'output' }), item: { kind: 'user_message', operationId: ordinaryId, message: after } }));
  expect(items).toContainEqual(expect.objectContaining({ legacy: true, conversationId: id,
    transfer: expect.objectContaining({ purpose: 'output' }), item: expect.objectContaining({ kind: 'result', operationId: ordinaryId,
      result: { kind: 'reply', message: `応答 ${after}` } }) }));
  expect(liveSockets()).toEqual(upgradedSockets);
});

it.each(['current', 'baseline'] as const)('delivers a pasted image through the %s daemon', async (peer) => {
  const hello = peer === 'baseline' ? useLegacyHello() : undefined;
  const methods: string[] = [];
  const [helloRequest, ...requests] = ConversationRequestSchema.options;
  const baseline = z.discriminatedUnion('method', [helloRequest,
    ...requests.filter((entry) => entry.shape.method.value !== 'image_input_directory')]);
  const parse = peer === 'baseline' ? baseline.parse.bind(baseline) : ConversationRequestSchema.parse.bind(ConversationRequestSchema);
  const wire = vi.spyOn(ConversationRequestSchema, 'parse').mockImplementation((input, options) => {
    if (typeof input === 'object' && input !== null && 'method' in input && typeof input.method === 'string') methods.push(input.method);
    return parse(input, options);
  });
  const prepare = fixture.input.prepareImage.bind(fixture.input);
  const image = vi.spyOn(fixture.input, 'prepareImage').mockImplementation((input) => {
    return prepare(peer === 'baseline' ? { attachmentId: input.attachmentId, sourcePath: input.sourcePath } : input);
  });
  try {
    const response = await api('image-message', { images: [clipboardPng.toString('base64')],
      command: { kind: 'message', target: 'director', text: '' } });
    expect(response.status, await response.clone().text()).toBe(202);
    await fixture.settled();
    expect(receivedImages.mock.calls).toEqual([[[clipboardPng]]]);
    expect(methods.filter((method) => method === 'image_input_directory' || method === 'prepare_image')).toEqual(
      peer === 'baseline' ? ['prepare_image'] : ['image_input_directory', 'prepare_image']);
    expect(image.mock.calls[0]?.[0].sourcePath).toContain(peer === 'baseline' ? join('.takt', 'tmp', 'images') + sep : 'conversation-image-inputs' + sep);
  } finally { hello?.mockRestore(); wire.mockRestore(); image.mockRestore(); }
});

it('waits for legacy queued turns before sending once with saved overrides and skips unsupported Worker requests', async () => {
  const frame = useLegacyHello();
  const inspection = vi.fn();
  const verification = vi.fn();
  const submitted = vi.fn<(text: string) => void>();
  const parseRequest = ConversationRequestSchema.parse.bind(ConversationRequestSchema);
  const parser = vi.spyOn(ConversationRequestSchema, 'parse').mockImplementation((input, options) => {
    const request = parseRequest(input, options);
    if (request.method === 'open') {
      // Validate the original parameters so a current parser cannot strip a new field first.
      z.object({ params: legacyOpen }).parse(input);
    }
    if (request.method === 'worker_status') {
      inspection();
      throw new Error('Unsupported legacy request');
    }
    if (request.method === 'submit' && request.params.command.kind === 'verify_summary_quint') verification();
    if (request.method === 'submit' && request.params.command.kind === 'message') {
      submitted(request.params.command.text);
      if ('inheritAgentOverrides' in request.params.command) throw new Error('Unsupported legacy message field');
    }
    return request;
  });
  const held = deferred<void>();
  try {
    const state = await json('state?target=director');
    expect(state.webOperationIds).toBeUndefined();
    expect(state.conversation.quintProposalVerification).toBeUndefined();
    expect((await api('commands', { kind: 'verify-proposal-quint', target: 'director', proposalId: randomUUID(), revision: 1 })).status).toBe(409);
    expect(verification).not.toHaveBeenCalled();
    expect((await api('commands', {kind: 'message', target: 'director', text: 'Unsupported Web ID', clientOperationId: randomUUID() })).status).toBe(409);
    const tuiA = await openTui(director, { provider: 'mock', model: 'legacy-model-a' });
    const tuiB = await openTui(director, { provider: 'mock', model: 'legacy-model-b' });
    executionGate = held.promise;
    expect(await tuiA.submit({ kind: 'message', text: 'モデルAの発言' })).toMatchObject({ kind: 'accepted' });
    await vi.waitFor(() => expect(executed).toHaveBeenCalledExactlyOnceWith('legacy-model-a', undefined));
    const send = () => api('commands', { kind: 'message', target: 'director', text: 'Webで一度だけ送信' });
    const running = await send();
    expect(running.status, await running.clone().text()).toBe(409);
    expect(await running.json()).toMatchObject({ error: expect.stringMatching(/\S/u) });
    expect(submitted.mock.calls).toEqual([['モデルAの発言']]);

    expect(await tuiB.submit({ kind: 'message', text: 'モデルBの発言' })).toMatchObject({ kind: 'accepted', queuedMessageCount: 1 });
    const queued = await send();
    expect(queued.status, await queued.clone().text()).toBe(409);
    expect(submitted.mock.calls).toEqual([['モデルAの発言'], ['モデルBの発言']]);

    held.resolve();
    await fixture.settled();
    expect(executed).toHaveBeenLastCalledWith('legacy-model-b', undefined);

    const response = await send();
    expect(response.status, await response.clone().text()).toBe(202);
    await fixture.settled();
    expect(submitted.mock.calls).toEqual([['モデルAの発言'], ['モデルBの発言'], ['Webで一度だけ送信']]);
    expect(executed.mock.calls).toEqual([['legacy-model-a', undefined], ['legacy-model-b', undefined], ['legacy-model-b', 'test']]);
    const [workers, log] = await Promise.all([json('workers'), json('log?agent=director')]);
    expect(workers).toEqual({ workers: [], availability: 'unsupported' });
    expect(inspection).not.toHaveBeenCalled();
    expect(log.events).toContainEqual({ type: '応答', message: '応答 Webで一度だけ送信' });
    expect(await readDaemonOwner(directory)).toEqual(owner);
  } finally {
    held.resolve();
    parser.mockRestore();
    frame.mockRestore();
  }
});

it('reads the legacy single proposal through IPC without enabling incompatible Web commands', async () => {
  const summary = { objective: 'Read the saved legacy proposal', repositoryDirectory: repository, managerId: conversationId(manager(repository)),
    acceptanceCriteria: ['Preserve the visible proposal'], constraints: [], outOfScope: [] };
  const client = await openTui(director);
  proposalResponses.set(summary.objective, { summary, proposalAction: { kind: 'create' } });
  expect(await client.submit({ kind: 'message', text: summary.objective, requestProposal: true })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const store = new GoalStore(repository);
  const goal = await store.create(goalRecord());
  client.close();

  const hello = z.looseObject({ type: z.literal('response'), requestId: z.literal(DIRECTOR_HELLO_ID),
    result: z.object({ owner: z.unknown() }) });
  const data = z.looseObject({ type: z.literal('event'), output: z.looseObject({
    kind: z.literal('transfer_data'), data: z.string(), fragmentIndex: z.literal(0), finalFragment: z.literal(true),
  }) });
  const currentState = z.looseObject({ kind: z.enum(['state', 'pending', 'running']), state: z.looseObject({
    proposals: z.array(z.looseObject({ proposalId: z.uuid() })), approvals: z.array(z.unknown()),
  }) });
  const write = conversationFrames.writeConversationFrame;
  const legacy = vi.spyOn(conversationFrames, 'writeConversationFrame').mockImplementation((socket, value) => {
    const handshake = hello.safeParse(value);
    if (handshake.success) return write(socket, handshake.data);
    const frame = data.safeParse(value);
    if (!frame.success) return write(socket, value);
    const item = currentState.safeParse(JSON.parse(Buffer.from(frame.data.output.data, 'base64').toString('utf8')));
    if (!item.success) return write(socket, value);
    const { proposals, ...rest } = item.data.state;
    const [pending] = proposals;
    const legacyPending = pending === undefined ? null : Object.fromEntries(Object.entries(pending).filter(([key]) => key !== 'proposalId'));
    const { approvals: _approvals, ...state } = rest;
    const payload = { ...item.data, state: { ...state, pending: legacyPending, approval: null } };
    return write(socket, { ...frame.data, output: { ...frame.data.output, data: Buffer.from(JSON.stringify(payload)).toString('base64') } });
  });
  const submit = vi.spyOn(fixture.input, 'submit');
  try {
    const state = await json('state?target=director&board=1');
    expect(state.goalExecutionUnavailable).toBe(true);
    expect(state.conversation.proposalDecisionsUnavailable).toBe(true);
    expect(state.conversation.proposalDiscussion).toBeUndefined();
    expect(state.conversation.quintProposalVerification).toBeUndefined();
    const [pending] = state.conversation.proposals;
    expect(pending).toMatchObject({ objective: summary.objective, proposalId: expect.stringMatching(/^[a-f0-9-]{36}$/u) });
    expect((await json('state?target=director')).conversation.proposals).toEqual([pending]);
    expect(state.boardProposals).toEqual([expect.objectContaining({ proposalId: pending!.proposalId })]);
    const boardGoal = state.inventory.goals.find(({ goalId }) => goalId === goal.id)!;

    expect((await api('commands', { kind: 'message', target: 'director', text: 'Discuss this draft',
      proposalReference: { proposalId: pending!.proposalId, revision: pending!.revision },
    })).status).toBe(409);
    expect((await api('commands', { kind: 'proposal', target: 'director', proposalId: pending!.proposalId, revision: pending!.revision, approve: true })).status).toBe(409);
    expect((await api('commands', { kind: 'goal-execution', goal: boardGoal.id, action: 'pause' })).status).toBe(409);
    expect(submit).not.toHaveBeenCalled();
    expect((await store.get(goal.id)).executionStatus).toBe('active');
    expect((await api('commands', { kind: 'message', target: 'director', text: 'Continue the legacy chat' })).status).toBe(202);
    await fixture.settled();
    expect((await json('state?target=director')).conversation.messages).toContainEqual(
      expect.objectContaining({ role: 'assistant', text: '応答 Continue the legacy chat' }),
    );
  } finally {
    submit.mockRestore();
    legacy.mockRestore();
  }
});

it('requests a new legacy snapshot after a preceding Web display read before submitting once', async () => {
  const frame = useLegacyHello();
  const captured = deferred<void>();
  const release = deferred<void>();
  const enteredSubmit = deferred<void>();
  const trace: string[] = [];
  let display: Promise<Response> | undefined;
  let submission: Promise<Response> | undefined;
  const parseRequest = ConversationRequestSchema.parse.bind(ConversationRequestSchema);
  const wire = vi.spyOn(ConversationRequestSchema, 'parse').mockImplementation((input, options) => {
    const request = parseRequest(input, options);
    if (request.method === 'snapshot' || request.method === 'submit') trace.push(request.method);
    return request;
  });
  const originalSnapshot = fixture.input.snapshot.bind(fixture.input);
  const snapshot = vi.spyOn(fixture.input, 'snapshot');
  const send = DirectorDashboard.prototype.send;
  const entered = vi.spyOn(DirectorDashboard.prototype, 'send').mockImplementation(function (this: DirectorDashboard, input) {
    const result = send.call(this, input);
    enteredSubmit.resolve();
    return result;
  });
  try {
    await json('state?target=director');
    trace.length = 0;
    snapshot.mockImplementationOnce((id, request) => originalSnapshot(id, {
      enqueueSnapshot(read) {
        captured.resolve();
        request?.enqueueSnapshot?.({ ...read, items: (async function* () {
          await release.promise;
          yield* read.items;
        })() });
      },
    }));
    display = api('state?target=director');
    await Promise.race([captured.promise, display.then(({ status }) => {
      throw new Error(`Display returned HTTP ${status} before capturing the snapshot`);
    })]);
    submission = api('commands', { kind: 'message', target: 'director', text: '表示取得中の相談' });
    await Promise.race([enteredSubmit.promise, submission.then(({ status }) => {
      throw new Error(`Submission returned HTTP ${status} before entering the dashboard`);
    })]);
    expect(trace).toEqual(['snapshot']);
    release.resolve();
    expect((await display).status).toBe(200);
    const response = await submission;
    expect(response.status, await response.clone().text()).toBe(202);
    expect(trace).toEqual(['snapshot', 'snapshot', 'submit']);
    await fixture.settled();
    expect(executed).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await Promise.allSettled([display, submission]);
    entered.mockRestore();
    snapshot.mockRestore();
    wire.mockRestore();
    frame.mockRestore();
  }
});

it('waits for the requested snapshot after a preceding IPC push changes the display items', async () => {
  await json('state?target=director');
  const text = 'Text included in the requested snapshot only';
  expect((await api('commands', { kind: 'message', target: 'director', text })).status).toBe(202);
  await fixture.settled();

  const release = deferred<void>();
  const acknowledged = deferred<void>();
  const requestType = z.object({ type: z.literal('response'), result: z.object({ read: ConversationReadMetadataSchema }) });
  const writeFrame = conversationFrames.writeConversationFrame;
  const frame = vi.spyOn(conversationFrames, 'writeConversationFrame').mockImplementation(async (socket, value) => {
    const response = requestType.safeParse(value);
    if (response.success) {
      const requested = response.data.result.read;
      const push = { ...requested, mode: 'delta' as const, transferId: randomUUID(), stateSequence: requested.stateSequence - 1 };
      for await (const { frame } of conversationFrames.conversationTransferFrames(push.conversationId, push, 'snapshot', (async function* () { yield* []; })())) {
        await writeFrame(socket, frame);
      }
    }
    return writeFrame(socket, value);
  });
  const originalSnapshot = fixture.input.snapshot.bind(fixture.input);
  const snapshot = vi.spyOn(fixture.input, 'snapshot').mockImplementationOnce((id, request) => originalSnapshot(id, {
    enqueueSnapshot(read) {
      request?.enqueueSnapshot?.({ ...read, items: (async function* () {
        await release.promise;
        yield* read.items;
      })() });
    },
  }));
  const refresh = ConversationIpcClient.prototype.refresh;
  const client = vi.spyOn(ConversationIpcClient.prototype, 'refresh').mockImplementationOnce(async function (this: ConversationIpcClient) {
    await refresh.call(this);
    acknowledged.resolve();
  });
  const response = json('state?target=director');
  try {
    await Promise.race([acknowledged.promise, response.then(() => { throw new Error('Snapshot returned before its response'); })]);
    // The requested transfer is parked while the client processes its own acknowledgement.
    await new Promise<void>((resolve) => setImmediate(resolve));
    release.resolve();
    expect((await response).conversation.messages).toContainEqual(expect.objectContaining({ role: 'user', text }));
  } finally {
    release.resolve();
    await response.catch(() => {});
    client.mockRestore();
    snapshot.mockRestore();
    frame.mockRestore();
  }
});

it('checks the serialized Director command byte limit and the text limit before IPC', async () => {
  const submit = vi.spyOn(fixture.input, 'submit').mockResolvedValue({
    kind: 'accepted', eventId: randomUUID(), operationId: randomUUID(), acceptedSequence: 1,
  });
  try {
    const command = (text: string) => ({ kind: 'message', target: 'director', text });
    const escaped = String.fromCharCode(1).repeat(20 * 1024);
    expect((await api('commands', command(escaped))).status).toBe(202);
    expect((await api('commands', command('a'.repeat(120 * 1024 + 1)))).status).toBe(400);
    const oversized = escaped + escaped;
    expect(Buffer.byteLength(JSON.stringify(command(oversized)))).toBeGreaterThan(128 * 1024);
    const tooLarge = await api('commands', command(oversized));
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ error: 'Request body is too large' });
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command: { kind: 'message', text: escaped, inheritAgentOverrides: true },
    }));
  } finally {
    submit.mockRestore();
  }
});

it('renders saved Web turns in a reopened Director TUI and appends later turns once', async () => {
  for (const text of ['最初の相談', '次の相談']) {
    expect((await api('commands', { kind: 'message', target: 'director', text })).status).toBe(202);
    await fixture.settled();
  }
  const client = await openTui(director);
  // Drive the real refresh below, after the live output and its persistence have both completed.
  const refresh = client.refresh.bind(client);
  const polling = vi.spyOn(client, 'refresh').mockResolvedValue(undefined);
  const app = render(createElement(DirectorView, { client, startedAt: Date.now(), lang: 'en', onExit() {} }));
  const frame = () => stripAnsi(app.lastFrame()!).replace(/\s/gu, '');
  try {
    await vi.waitFor(() => expect(frame()).toMatch(/最初の相談.*Director｜応答最初の相談.*次の相談.*Director｜応答次の相談/u));
    expect((await api('commands', { kind: 'message', target: 'director', text: '新しい相談' })).status).toBe(202);
    await fixture.settled();
    await vi.waitFor(() => expect(frame()).toContain('Director｜応答新しい相談'));
    // Wait for the persisted result to arrive on the same connection after the live result.
    await refresh();
    await vi.waitFor(() => expect(client.getSnapshot().items.filter((item) => item.kind === 'turn_result')).toHaveLength(3));
    expect(frame().match(/新しい相談/gu)).toHaveLength(2);
    expect(frame().match(/最初の相談/gu)).toHaveLength(2);
  } finally {
    app.unmount();
    polling.mockRestore();
  }
});

it('shows the selected Director or Manager conversation logs without mixing the histories', async () => {
  const managerId = conversationId(manager(repository));
  for (const [target, text] of [['director', '進捗の相談'], [managerId, '実装の相談']] as const) {
    expect((await api('commands', { kind: 'message', target, text })).status).toBe(202);
    await fixture.settled();
  }
  expect((await json('log?agent=director')).events).toMatchObject([
    { type: 'あなた', message: '進捗の相談' },
    { type: '応答', message: '応答 進捗の相談' },
  ]);
  const notice = { id: 'manager-progress', conversationId: managerId, message: 'Managerの通知' };
  await fixture.conversations.notification(managerId, notice, new AbortController().signal);
  const stored = await new DaemonNotifications(directory).read(notice.id);
  expect(stored?.recordedAt).toBeDefined();
  expect((await json(`log?agent=${managerId}`)).events).toMatchObject([
    { type: '通知', message: notice.message, timestamp: stored!.recordedAt },
    { type: 'あなた', message: '実装の相談' },
    { type: '応答', message: '応答 実装の相談' },
  ]);
});

it('keeps role logs readable when the daemon disconnects on worker inspection', async () => {
  const managerId = conversationId(manager(repository));
  for (const [target, text] of [['director', 'Directorの活動'], [managerId, 'Managerの活動']] as const) {
    expect((await api('commands', { kind: 'message', target, text })).status).toBe(202);
    await fixture.settled();
  }
  // Simulate the legacy parser rejecting worker_status before it can return an IPC response.
  const openDirector = vi.fn();
  const parseRequest = ConversationRequestSchema.parse.bind(ConversationRequestSchema);
  const parser = vi.spyOn(ConversationRequestSchema, 'parse').mockImplementation((input, options) => {
    const request = parseRequest(input, options);
    if (request.method === 'worker_status') throw new Error('Unsupported worker inspection');
    if (request.method === 'open' && request.params.assignment.kind === 'daemon') openDirector();
    return request;
  });
  try {
    const unavailable = await api('workers');
    expect(unavailable.status).toBe(503);
    const openedBeforeRead = openDirector.mock.calls.length;

    const current = await json('log?agent=director');
    expect(current.events).toContainEqual({ type: 'あなた', message: 'Directorの活動' });
    expect(openDirector).toHaveBeenCalledTimes(openedBeforeRead + 1);

    const [retry, directorLog, managerLog] = await Promise.all([
      api('workers'), json('log?agent=director'), json(`log?agent=${managerId}`),
    ]);
    expect(retry.status).toBe(503);
    expect(directorLog.events).toContainEqual({ type: 'あなた', message: 'Directorの活動' });
    expect(managerLog.events).toContainEqual({ type: 'あなた', message: 'Managerの活動' });
  } finally { parser.mockRestore(); }
});

it('reads only the requested Web chat page and loads saved tools only for the activity log', async () => {
  const tui = await openTui(manager(repository));
  const target = conversationId(manager(repository));
  const olderPaths: string[] = [];
  const hiddenPaths: string[] = [];
  const storedPath = (eventId: string) => join(directory, 'daemon-events', `${createHash('sha256').update(eventId).digest('hex')}.json`);
  for (let index = 1; index <= 8; index++) {
    const accepted = await tui.submit({ kind: 'message', text: `Question ${index}` });
    if (accepted.kind !== 'accepted' || accepted.eventId === undefined) throw new Error(`Could not submit question ${index}`);
    if (index <= 2) olderPaths.push(storedPath(accepted.eventId));
    await fixture.settled();
  }
  tui.close();
  for (let index = 1; index <= 12; index++) {
    const eventId = randomUUID();
    const event = { eventId, requestId: eventId, operationId: randomUUID(), conversationId: target, acceptedSequence: 100 + index,
      source: 'tui', lane: 'human', occurredAt: new Date().toISOString(), event: { kind: 'human_command',
        speaker: { namespace: 'local', id: 'operator' }, command: { kind: 'message', display: false, text: 'Internal input' } } } as const;
    const turn = { conversationId: target, operationId: event.operationId, generation: index };
    const result: TurnResult = { ...turn, event, outcome: { kind: 'completed', result: { kind: 'reply', message: '' } } };
    await fixture.events.accept(event);
    await fixture.events.markStarted(eventId, turn);
    await fixture.events.saveResult(eventId, result);
    await fixture.events.markSettled(eventId, result);
    hiddenPaths.push(storedPath(eventId));
  }
  const turns = vi.spyOn(fixture.events, 'readTurns');
  const tools = vi.spyOn(fixture.store, 'readToolHistories');
  const reads = vi.spyOn(privateFiles, 'readEntirePrivateFile');
  onTestFinished(() => { turns.mockRestore(); tools.mockRestore(); reads.mockRestore(); });

  await json('state');
  const { conversation: latest } = await json(`state?target=${target}`);
  expect(latest.messages.map(({ text }) => text)).toEqual(
    [4, 5, 6, 7, 8].flatMap((index) => [`Question ${index}`, `応答 Question ${index}`]),
  );
  expect((await json(`state?target=${target}`)).conversation.messages).toEqual(latest.messages);
  expect(reads.mock.calls.map(([path]) => path).filter((path) => olderPaths.includes(path))).toEqual([]);
  const { conversation: older } = await json(`state?target=${target}&beforeSequence=${latest.next!.sequence}&beforeRole=user`);
  expect(older.messages.map(({ text }) => text)).toEqual(
    [1, 2, 3].flatMap((index) => [`Question ${index}`, `応答 Question ${index}`]),
  );
  expect(older.next).toBeNull();
  expect(reads.mock.calls.map(([path]) => path).filter((path) => hiddenPaths.includes(path))).toEqual([]);
  expect(turns).not.toHaveBeenCalled();
  expect(tools).not.toHaveBeenCalled();

  expect((await json(`log?agent=${target}`)).events).toContainEqual({ type: 'あなた', message: 'Question 1' });
  expect(tools).toHaveBeenCalledWith(target);
});

it('keeps the current response interruptible while the saved chat index is being prepared', async () => {
  const assignment = manager(repository);
  const target = conversationId(assignment);
  const tui = await openTui(assignment);
  const settled = await tui.submit({ kind: 'message', text: 'Earlier message' });
  if (settled.kind !== 'accepted' || settled.eventId === undefined) throw new Error('Could not save the earlier message');
  await fixture.settled();
  tui.close();

  const execution = deferred<void>();
  const archive = deferred<void>();
  executionGate = execution.promise;
  const cold = new FileEventStore(directory);
  const coldPage = vi.spyOn(fixture.events, 'readTurnPage').mockImplementation(cold.readTurnPage.bind(cold));
  const earlierFile = join(directory, 'daemon-events', `${createHash('sha256').update(settled.eventId).digest('hex')}.json`);
  const readFile = privateFiles.readEntirePrivateFile;
  const read = vi.spyOn(privateFiles, 'readEntirePrivateFile').mockImplementation(async (path) => {
    if (path === earlierFile) await archive.promise;
    return readFile(path);
  });
  try {
    const response = await api('commands', { kind: 'message', target, text: 'Current response' });
    expect(response.status).toBe(202);
    await fixture.executing(2);
    const { conversation: preparing } = await json(`state?target=${target}`);
    expect(preparing).toMatchObject({ running: true, incomplete: false, historyStatus: 'preparing', messages: [],
      runningResponse: { operationId: expect.any(String), generation: expect.any(Number) } });
    archive.resolve();
    await vi.waitFor(async () => {
      const { conversation: loaded } = await json(`state?target=${target}`);
      expect(loaded.historyStatus).toBeUndefined();
      expect(loaded.runningResponse).toEqual(preparing.runningResponse);
      expect(loaded.messages.map(({ text }) => text)).toEqual(['Earlier message', '応答 Earlier message', 'Current response']);
    });
  } finally {
    archive.resolve();
    execution.resolve();
    coldPage.mockRestore();
    read.mockRestore();
  }
});

it('paginates the saved user and assistant messages together in groups of ten', async () => {
  const tui = await openTui(director);
  for (let index = 1; index <= 6; index++) {
    expect(await tui.submit({ kind: 'message', text: `質問 ${index}` })).toMatchObject({ kind: 'accepted' });
    await fixture.settled();
  }
  expect(await tui.submit({ kind: 'message', display: false, text: '記録だけを残す' })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const notifications = new DaemonNotifications(directory);
  const signal = new AbortController().signal;
  const prepared = { id: 'prepared-pr-' + 'a'.repeat(64), conversationId: conversationId(director),
    message: '仕上げ完了 · project · PR #7\n\n**確認済み**\n\nhttps://github.com/example/project/pull/7' };
  await notifications.save(prepared, signal);
  await notifications.save({ ...prepared, id: 'director-note', message: 'Separate director response' }, signal);
  await notifications.save({ ...prepared, id: 'prepared-pr-' + '9'.repeat(64), conversationId: conversationId(manager(repository)) }, signal);
  const preparedId = (name: string) => 'prepared-pr-' + name.repeat(64);
  const recordedAt = new Date('2026-12-01T01:00:00.000Z');
  const setNoticeTime = async (id: string, date: Date) => {
    const name = createHash('sha256').update(id).digest('hex') + '.json';
    await utimes(join(directory, 'director-notifications', name), date, date);
  };
  for (const [name, delay] of [['f', 1], ['b', 4], ['d', 3], ['c', 4], ['g', 5], ['h', 6]] as const) {
    const id = preparedId(name);
    const message = name === 'h' ? '\u001b[31m \u001b[0m\nNo heading' : `Prepared notice ${name}`;
    await notifications.save({ ...prepared, id, message }, signal);
    await setNoticeTime(id, new Date(recordedAt.getTime() + delay * 1000));
  }
  await setNoticeTime(prepared.id, new Date(recordedAt.getTime() + 7_000));
  const stored = await notifications.read(prepared.id);
  const { conversation: latest, preparedNotices } = await readyDirectorNoticeState();
  expect(latest.preparedNotices?.map(({ id }) => id)).toEqual(['a', 'g', 'c', 'b', 'd'].map(preparedId));
  expect(latest.preparedNotices?.[0]).toEqual({ id: prepared.id, recordedAt: stored!.recordedAt,
    heading: '仕上げ完了 · project · PR #7', detail: '**確認済み**', pullRequest: { url: 'https://github.com/example/project/pull/7', number: 7 } });
  expect(preparedNotices).toEqual(latest.preparedNotices);
  expect((await json('state?target=director')).conversation.preparedNotices).toEqual(latest.preparedNotices);
  expect((await json('state')).preparedNotices).toEqual(preparedNotices);
  expect((await json('state?board=1')).preparedNotices).toEqual(preparedNotices);
  const boardConversation = await json('state?target=director&board=1');
  expect(boardConversation.preparedNotices).toEqual(preparedNotices);
  expect(boardConversation.conversation.preparedNotices).toBeUndefined();
  const managerConversation = await json(`state?target=${conversationId(manager(repository))}`);
  expect(managerConversation.preparedNotices).toEqual(preparedNotices);
  expect(managerConversation.conversation.preparedNotices).toBeUndefined();
  expect(latest.messages.map(({ text }: { text: string }) => text)).toEqual([
    '応答 質問 2',
    ...[3, 4, 5, 6].flatMap((index) => [`質問 ${index}`, `応答 質問 ${index}`]),
    '応答 記録だけを残す',
  ]);

  expect(latest.messages[0]).toMatchObject({ role: 'assistant', speech: true });

  const { conversation: earlier } = await json(`state?target=director&beforeSequence=${latest.next!.sequence}&beforeRole=${latest.next!.reply ? 'assistant' : 'user'}`);
  expect(earlier.preparedNotices).toEqual(latest.preparedNotices);
  expect(earlier.messages).toMatchObject([
    { role: 'user', text: '質問 1' }, { role: 'assistant', text: '応答 質問 1', speech: true }, { role: 'user', text: '質問 2' },
  ]);
  expect(earlier.next).toBeNull();
  expect(earlier.clearedThrough).toBeUndefined();

  expect(await tui.submit({ kind: 'message', text: ' /clear ' })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const { conversation: afterClear } = await json('state?target=director');
  expect(afterClear.messages).toHaveLength(2);
  expect(afterClear.messages[0]).toMatchObject({ role: 'user', text: ' /clear ' });
  expect(afterClear.messages[0]).not.toHaveProperty('speech');
  expect(afterClear.messages[1]).toMatchObject({ role: 'assistant', text: expect.stringMatching(/\S/u) });
  expect(afterClear.messages[1]).not.toHaveProperty('speech');
  expect(afterClear.clearedThrough).toBe(afterClear.messages[0]?.sequence);
  const page = `state?target=director&beforeSequence=${latest.next!.sequence}&beforeRole=assistant` as const;
  const archive = deferred<void>();
  const freshNotice = 'new-notice-after-clear';
  const path = join(directory, 'director-notifications', `${createHash('sha256').update(freshNotice).digest('hex')}.json`);
  const readFile = privateFiles.readEntirePrivateFile;
  const read = vi.spyOn(privateFiles, 'readEntirePrivateFile').mockImplementation(async (file) => {
    if (file === path) await archive.promise;
    return readFile(file);
  });
  onTestFinished(() => { read.mockRestore(); });
  try {
    await notifications.save({ ...prepared, id: freshNotice }, signal);
    expect((await json(page)).conversation).toMatchObject({
      historyStatus: 'preparing', clearedThrough: afterClear.clearedThrough, messages: [], next: null,
    });
  } finally {
    archive.resolve();
  }
  await readyDirectorNoticeState();
  const { conversation: expiredPage } = await json(page);
  expect(expiredPage).toMatchObject({ clearedThrough: afterClear.clearedThrough, messages: [], next: null });
});

it('returns current Director state before the saved notification index is ready', async () => {
  const directorId = conversationId(director);
  const managerId = conversationId(manager(repository));
  const operationId = randomUUID();
  executeDirectorEvent = async (input) => ({ message: 'Internal reply', summary: null, sessionId: 'test', assignment: input.assignment });
  const saved = await fixture.dispatcher.accept({ eventId: randomUUID(), requestId: randomUUID(), conversationId: directorId,
    source: 'daemon', occurredAt: new Date().toISOString(), event: { kind: 'manager_result', managerId, operationId, outcome: 'completed' } });
  if (saved.kind !== 'accepted') throw new Error('Could not save the Director report turn');
  await fixture.settled();

  const execution = deferred<void>();
  executionGate = execution.promise;
  const archive = deferred<void>();
  const entered = deferred<void>();
  const notices = new DaemonNotifications(directory);
  const noticeId = managerResultNotificationId(operationId);
  const preparedId = 'prepared-pr-' + 'a'.repeat(64);
  const reportPath = join(directory, 'director-notifications', `${createHash('sha256').update(noticeId).digest('hex')}.json`);
  const signal = new AbortController().signal;
  try {
    const accepted = await api('commands', { kind: 'message', target: 'director', text: 'Current Director response' });
    expect(accepted.status).toBe(202);
    await fixture.executing(2);
    await notices.save({ id: noticeId, turnOperationId: saved.operationId, message: 'Saved Director report' }, signal);
    await notices.save({ id: preparedId, message: 'Prepared separately' }, signal);
    const readFile = privateFiles.readEntirePrivateFile;
    const read = vi.spyOn(privateFiles, 'readEntirePrivateFile').mockImplementation(async (path) => {
      if (path === reportPath) {
        entered.resolve();
        await archive.promise;
      }
      return readFile(path);
    });
    onTestFinished(() => { read.mockRestore(); });
    const state = api('state');
    await entered.promise;
    const current = await state;
    expect(current.status, 'Director state must arrive while the archive read is blocked').toBe(200);
    const observed = await current.json() as State;
    expect(observed.inventory.running).toBe(true);
    expect(observed).not.toHaveProperty('preparedNotices');
    const { conversation: preparing } = await json('state?target=director');
    expect(preparing).toMatchObject({ historyStatus: 'preparing', running: true, incomplete: false, messages: [],
      runningResponse: { operationId: expect.any(String), generation: expect.any(Number) } });
    expect(preparing.conversationModel).toBeDefined();
    const { operationId: running, generation } = preparing.runningResponse!;
    const interrupt = (revision: number) => api('commands', { kind: 'interrupt-response', target: 'director',
      operationId: running, generation: revision });
    expect((await interrupt(generation + 1)).status).toBe(409);
    expect((await interrupt(generation)).status).toBe(202);

    archive.resolve();
    await vi.waitFor(async () => {
      const { conversation: ready, preparedNotices } = await json('state?target=director');
      expect(ready.historyStatus).toBeUndefined();
      expect(ready.messages.map(({ text }) => text)).toEqual(['Saved Director report', 'Current Director response']);
      expect(preparedNotices?.map(({ id }) => id)).toEqual([preparedId]);
    });
  } finally {
    archive.resolve();
    execution.resolve();
  }
});

it('keeps page-external Director notification bodies out of warm Web history reads', async () => {
  const notifications = new DaemonNotifications(directory);
  const signal = new AbortController().signal;
  const directorId = conversationId(director);
  const olderReport = managerResultNotificationId(randomUUID());
  const storedPath = (id: string) => join(directory, 'director-notifications', `${createHash('sha256').update(id).digest('hex')}.json`);
  await notifications.save({ id: olderReport, conversationId: directorId, turnOperationId: randomUUID(),
    message: 'x'.repeat(16 * 1024 * 1024 + 1) }, signal);
  const first = 'prepared-pr-' + 'a'.repeat(64);
  await notifications.save({ id: first, conversationId: directorId, message: 'First prepared notice' }, signal);
  const read = vi.spyOn(privateFiles, 'readEntirePrivateFile');
  onTestFinished(() => { read.mockRestore(); });

  const path = 'state?target=director';
  expect((await readyDirectorNoticeState()).preparedNotices?.map(({ id }) => id)).toEqual([first]);
  expect(read.mock.calls.filter(([file]) => file === storedPath(olderReport))).toHaveLength(1);
  read.mockClear();
  expect((await json(path)).preparedNotices?.map(({ id }) => id)).toEqual([first]);
  expect(read.mock.calls.map(([file]) => file)).not.toContain(storedPath(olderReport));

  const added = 'prepared-pr-' + 'b'.repeat(64);
  await fixture.conversations.notifications.save({ id: added, conversationId: directorId, message: 'Second prepared notice' }, signal);
  expect((await readyDirectorNoticeState()).preparedNotices?.map(({ id }) => id).sort()).toEqual([first, added]);
  await rm(storedPath(first));
  expect((await readyDirectorNoticeState()).preparedNotices?.map(({ id }) => id)).toEqual([added]);
  expect(read.mock.calls.map(([file]) => file)).not.toContain(storedPath(olderReport));
});

it('reconciles Web notification projections after a concurrent save and a failed read', async () => {
  const writer = new DaemonNotifications(directory);
  const ownStore = fixture.conversations.notifications;
  const signal = new AbortController().signal;
  const preparedId = (name: string) => 'prepared-pr-' + name.repeat(64);
  const storedPath = (id: string) => join(directory, 'director-notifications', `${createHash('sha256').update(id).digest('hex')}.json`);
  const path = 'state?target=director';
  const visible = async () => (await readyDirectorNoticeState()).preparedNotices?.map(({ id }) => id).sort();
  const first = preparedId('a');
  const blocked = preparedId('b');
  const concurrent = preparedId('c');
  const faulty = preparedId('d');
  const added = preparedId('e');
  await writer.save({ id: first, message: 'First prepared notice' }, signal);
  expect(await visible()).toEqual([first]);
  await writer.save({ id: blocked, message: 'Paused background read' }, signal);

  const entered = deferred<void>();
  const proceed = deferred<void>();
  const finishAdded = deferred<void>();
  let pause = true;
  let fail = false;
  let failedReads = 0;
  const readFile = privateFiles.readEntirePrivateFile;
  const read = vi.spyOn(privateFiles, 'readEntirePrivateFile').mockImplementation(async (file) => {
    if (file === storedPath(blocked) && pause) {
      pause = false;
      entered.resolve();
      await proceed.promise;
    }
    if (file === storedPath(faulty) && fail) {
      failedReads++;
      throw new Error('Temporary notification read failure');
    }
    if (file === storedPath(added)) await finishAdded.promise;
    return readFile(file);
  });
  onTestFinished(() => { read.mockRestore(); });
  try {
    const pending = await json(path);
    expect(pending.conversation.historyStatus).toBe('preparing');
    expect(pending).not.toHaveProperty('preparedNotices');
    await entered.promise;
    await ownStore.save({ id: concurrent, message: 'Saved during notification scan' }, signal);
    proceed.resolve();
    expect(await visible()).toEqual([first, blocked, concurrent]);

    await writer.save({ id: faulty, message: 'Prepared notice with a transient read failure' }, signal);
    fail = true;
    await vi.waitFor(async () => {
      const state = await json(path);
      expect(state.conversation.historyStatus).toBe('unavailable');
      expect(state).not.toHaveProperty('preparedNotices');
    });
    await vi.waitFor(() => expect(failedReads).toBeGreaterThanOrEqual(2));
    fail = false;
    await rm(storedPath(first));
    const restored: string[] = [];
    for await (const { id } of ownStore.iterate()) restored.push(id);
    expect(restored.sort()).toEqual([blocked, concurrent, faulty]);
    const recovered = await json(path);
    expect(recovered.conversation.historyStatus).toBeUndefined();
    expect(recovered.preparedNotices?.map(({ id }) => id).sort()).toEqual([blocked, concurrent, faulty]);

    await writer.save({ id: added, message: 'Prepared notice after the index recovered' }, signal);
    expect((await json(path)).conversation.historyStatus).toBe('preparing');
    finishAdded.resolve();
    expect(await visible()).toEqual([blocked, concurrent, faulty, added]);
  } finally {
    proceed.resolve();
    finishAdded.resolve();
  }
});

it('formats Director report bodies only for messages on the requested page', async () => {
  const notifications = new DaemonNotifications(directory);
  const signal = new AbortController().signal;
  const directorId = conversationId(director);
  const managerId = conversationId(manager(repository));
  const operations: string[] = [];
  for (let sequence = 1; sequence <= 24; sequence++) {
    const eventId = randomUUID();
    const operationId = randomUUID();
    const resultId = randomUUID();
    operations.push(operationId);
    const event = { eventId, requestId: eventId, operationId, conversationId: directorId, acceptedSequence: sequence,
      source: 'daemon', lane: 'other', occurredAt: new Date().toISOString(),
      event: { kind: 'manager_result', managerId, operationId: resultId, outcome: 'completed' } } as const;
    const turn = { conversationId: directorId, operationId, generation: sequence };
    const result: TurnResult = { ...turn, event, outcome: { kind: 'completed', result: { kind: 'reply', message: '' } } };
    await fixture.events.accept(event);
    await fixture.events.markStarted(eventId, turn);
    await fixture.events.saveResult(eventId, result);
    await fixture.events.markSettled(eventId, result);
    const ids = [resultId, randomUUID(), randomUUID(), randomUUID()].map(managerResultNotificationId)
      .map((id) => ({ id, file: createHash('sha256').update(id).digest('hex') }))
      .sort((a, b) => a.file.localeCompare(b.file));
    await notifications.save({ id: ids[0]!.id, message: 'Earlier version', turnOperationId: operationId }, signal);
    await notifications.save({ id: ids[1]!.id, message: `\u001b[32mReport ${sequence}\u001b[0m`, turnOperationId: operationId }, signal);
    await notifications.save({ id: ids[2]!.id, message: ' \u001b[31m \u001b[0m ', turnOperationId: operationId }, signal);
    await notifications.save({ id: ids[3]!.id, message: 'Separate proposal', turnOperationId: operationId, proposalEvent: { proposals: [] } }, signal);
  }
  const format = vi.spyOn(directorNoticeDisplay, 'directorReportFromNotice');
  onTestFinished(() => { format.mockRestore(); });
  const { conversation: latest } = await readyDirectorNoticeState();
  expect(latest.messages.map(({ text }) => text)).toEqual(operations.slice(14).map((_, index) => `Report ${index + 15}`));
  expect([...new Set(format.mock.calls.flatMap(([{ turnOperationId }]) => turnOperationId === undefined ? [] : [turnOperationId]))].sort())
    .toEqual(operations.slice(14).sort());
  format.mockClear();
  const { conversation: older } = await json(`state?target=director&beforeSequence=${latest.next!.sequence}&beforeRole=assistant`);
  expect(older.messages.map(({ text }) => text)).toEqual(operations.slice(4, 14).map((_, index) => `Report ${index + 5}`));
  expect([...new Set(format.mock.calls.flatMap(([{ turnOperationId }]) => turnOperationId === undefined ? [] : [turnOperationId]))].sort())
    .toEqual(operations.slice(4, 14).sort());
});

it.each(['current', 'legacy'] as const)('shows saved Director reports in their conversation turns over %s IPC', async (ipcFormat) => {
  const notifications = new DaemonNotifications(directory);
  const signal = new AbortController().signal;
  const directorId = conversationId(director);
  const managerId = conversationId(manager(repository));
  const legacySnapshot = new Set<string>();
  if (ipcFormat === 'legacy') {
    const hello = useLegacyHello();
    onTestFinished(() => { hello.mockRestore(); });
    const displayEvent = z.looseObject({ kind: z.literal('display_event'), event: z.looseObject({ id: z.string() }),
      directorNotificationRecordedAt: z.string(), directorNotice: z.unknown() });
    async function* withoutAttribution(items: AsyncIterable<unknown>): AsyncGenerator<unknown> {
      for await (const item of items) {
        const parsed = displayEvent.safeParse(item);
        if (!parsed.success) {
          yield item;
          continue;
        }
        const { directorNotice: _attribution, ...legacyItem } = parsed.data;
        legacySnapshot.add(legacyItem.event.id);
        yield legacyItem;
      }
    }
    const transfer = conversationFrames.conversationTransferFrames;
    const wire = vi.spyOn(conversationFrames, 'conversationTransferFrames').mockImplementation((id, metadata, purpose, items) =>
      transfer(id, metadata, purpose, id === directorId && purpose === 'snapshot' ? withoutAttribution(items) : items));
    onTestFinished(() => { wire.mockRestore(); });
  }
  const tui = await openTui(director);
  await openTui(manager(repository));

  const reportTurn = async (body: string, outcome: 'legacy' | 'completed' | 'failed') => {
    const target = { managerId, cwd: repository, goalId: randomUUID() };
    const message = outcome === 'completed' ? directorNotificationTargetPrefix(target) + body : body;
    const delegationId = randomUUID();
    const id = managerResultNotificationId(delegationId);
    executeDirectorEvent = async (input) => {
      if (outcome !== 'legacy') {
        expect(await input.requestDaemon?.({ kind: 'notify_director', notificationId: randomUUID(), message,
          ...(outcome === 'completed' ? { subject: { key: id, state: 'completed', target } } : {}) }))
          .toMatchObject({ kind: 'notification_saved', notificationId: id });
      }
      if (outcome === 'failed') throw new Error('Report processing stopped');
      return { message: 'Internal Director output', summary: null, sessionId: 'test', assignment: input.assignment };
    };
    const eventId = randomUUID();
    const admitted = await fixture.dispatcher.accept({ eventId, requestId: eventId, conversationId: directorId,
      source: 'daemon', occurredAt: new Date().toISOString(),
      event: { kind: 'manager_result', managerId, operationId: delegationId, outcome: 'completed' } });
    if (admitted.kind !== 'accepted') throw new Error(`Could not admit Manager result: ${JSON.stringify(admitted)}`);
    await fixture.settled();
    if (outcome === 'legacy') {
      await notifications.save({ id, message, turnOperationId: admitted.operationId }, signal);
    }
    return { turnId: admitted.operationId, noticeId: id };
  };

  const legacyText = '**Earlier report**';
  const { turnId: legacy, noticeId: legacyNotice } = await reportTurn(legacyText, 'legacy');
  const questionMessages: Array<{ id: string; role: 'user' | 'assistant'; text: string }> = [];
  for (let index = 1; index <= 5; index++) {
    const text = `Question ${index}`;
    const question = await tui.submit({ kind: 'message', text });
    if (question.kind !== 'accepted') throw new Error(`Could not submit question ${index}`);
    questionMessages.push({ id: question.operationId, role: 'user', text },
      { id: question.operationId, role: 'assistant', text: `応答 ${text}` });
    await fixture.settled();
  }
  const completedText = '## Director report\n\n- First finding\n- Second finding';
  const { turnId: completed, noticeId: completedNotice } = await reportTurn(completedText, 'completed');
  const failedText = '## Saved before failure\n\nReport findings';
  const { turnId: failed, noticeId: failedNotice } = await reportTurn(failedText, 'failed');
  const preparedId = 'prepared-pr-' + 'a'.repeat(64);
  await notifications.save({ id: preparedId, conversationId: directorId, message: 'Prepared separately' }, signal);
  const rawId = managerResultNotificationId(randomUUID());
  await notifications.save({ id: rawId, message: 'Internal Manager output' }, signal);
  const unmatchedId = managerResultNotificationId(randomUUID());
  await notifications.save({ id: unmatchedId, message: 'Unmatched report', turnOperationId: randomUUID() }, signal);

  const reopened = await openTui(director);
  const lastResult = reopened.getSnapshot().items.find((item) => item.kind === 'turn_result' && item.operationId === failed);
  if (lastResult?.kind !== 'turn_result' || lastResult.result.kind !== 'error') throw new Error('The native turn failure was not recorded');
  const readNotice = vi.spyOn(DaemonNotifications.prototype, 'read');
  onTestFinished(() => { readNotice.mockRestore(); });
  const { conversation: latest, preparedNotices } = await json('state?target=director');
  expect([...new Set(readNotice.mock.calls.map(([id]) => id))].sort()).toEqual(ipcFormat === 'legacy'
    ? [legacyNotice, completedNotice, failedNotice, unmatchedId, rawId].sort() : [completedNotice, failedNotice, preparedId].sort());
  expect(latest.messages).toMatchObject([
    ...questionMessages.slice(2),
    { id: completed, role: 'assistant', speech: true, text: `project\n\n${completedText}` },
    { id: failed, sequence: lastResult.acceptedSequence, role: 'assistant', speech: true,
      text: `${failedText}\n\n${lastResult.result.message}` },
  ]);
  if (ipcFormat === 'legacy') expect(legacySnapshot.has(rawId)).toBe(true);
  expect(latest.messages.at(-1)).not.toHaveProperty('operationNotice');
  expect(preparedNotices?.map(({ id }) => id)).toEqual([preparedId]);
  expect((await json('state?target=director')).conversation.messages).toEqual(latest.messages);
  expect((await json('state?target=director&board=1')).conversation.messages).toEqual(latest.messages);
  expect((await json(`state?target=${managerId}`)).conversation.messages).toEqual([]);

  if (latest.next === null) throw new Error('Earlier report was not pageable');
  const olderPath = `state?target=director&beforeSequence=${latest.next.sequence}&beforeRole=${latest.next.reply ? 'assistant' : 'user'}` as const;
  const { conversation: earlier } = await json(olderPath);
  expect(earlier.messages).toMatchObject([
    { id: legacy, role: 'assistant', speech: true, text: legacyText }, ...questionMessages.slice(0, 2),
  ]);
  expect(earlier.next).toBeNull();

  expect(await tui.submit({ kind: 'message', text: '/clear' })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  expect((await json(olderPath)).conversation.messages).toEqual([]);
  expect((await json('state?target=director')).conversation.messages
    .filter(({ id }) => [legacy, completed, failed].includes(id))).toEqual([]);
});

it.each(['current', 'legacy'] as const)('consults only the exact stored prepared notification with the %s daemon', async (daemon) => {
  const notificationStore = new DaemonNotifications(directory);
  const signal = new AbortController().signal;
  const preparedNotice = 'prepared-pr-' + 'a'.repeat(64);
  const url = 'https://github.com/example/project/pull/7';
  const title = '仕上げ完了 · project · PR #7';
  await notificationStore.save({ id: preparedNotice, conversationId: conversationId(director),
    message: `${title}\n\nStored preparation result\n\n${url}` }, signal);
  await notificationStore.save({ id: 'prepared-pr-' + 'b'.repeat(64), conversationId: conversationId(director),
    message: 'Other PR #7\n\nOther repository result\n\nhttps://github.com/other/project/pull/7' }, signal);
  const managerId = conversationId(manager(repository));
  const managerNotice = 'prepared-pr-' + 'c'.repeat(64);
  await notificationStore.save({ id: managerNotice, conversationId: managerId, message: `Manager notice\n${url}` }, signal);
  const legacy = daemon === 'legacy' ? useLegacyHello() : undefined;
  if (legacy !== undefined) onTestFinished(() => { legacy.mockRestore(); });

  const text = 'What did the checks establish?';
  const command = { kind: 'message', target: 'director', text, preparedNotice };
  expect((await api('commands', { ...command, target: managerId })).status).toBe(400);
  expect((await api('commands', { ...command, detail: 'Unverified text' })).status).toBe(400);
  expect((await api('commands', { ...command, preparedNotice: managerNotice })).status).toBe(404);
  expect((await api('commands', { ...command, preparedNotice: 'prepared-pr-' + 'd'.repeat(64) })).status).toBe(404);
  const accepted = await api('commands', command);
  expect(accepted.status, await accepted.clone().text()).toBe(202);
  await fixture.settled();
  const turns = await fixture.events.readTurns(conversationId(director));
  const [, storedContext] = turns.find(({ message }) => message?.endsWith(text))?.message?.split('\n') ?? [];
  expect(JSON.parse(storedContext!)).toMatchObject({ pullRequest: url, notice: 'Stored preparation result', recordedAt: expect.any(String) });
  const { conversation } = await json('state?target=director');
  expect(conversation.messages).toMatchObject([
    { role: 'user', text, attachment: { kind: 'notice', id: preparedNotice, title } },
    { role: 'assistant', text: `応答 ${text}` },
  ]);
});

function directorInquiryWatcher(publish: ConstructorParameters<typeof FileDaemonWatchSource>[1] = async () => {}, now = Date.now) {
  const records = new FileWatchRecords(directory);
  return new FileDaemonWatchSource(fixture.conversations, publish, (error) => { throw error; },
    new WatchObservations(records, fixture.dispatcher, Date.now), undefined, undefined, undefined,
    new DirectorInquiryReminders(records, new FileEventStore(directory), fixture.dispatcher, new DirectorManagerStateStore(directory), now));
}

async function observeDirectorInquiries(publish?: ConstructorParameters<typeof FileDaemonWatchSource>[1], now = Date.now) {
  const watcher = directorInquiryWatcher(publish, now);
  try { await watcher.inquiries(); }
  finally { await watcher.close(); }
}

async function observeAndSettleDirectorInquiries(publish?: ConstructorParameters<typeof FileDaemonWatchSource>[1], now = Date.now) {
  await observeDirectorInquiries(publish, now);
  await fixture.settled();
}

it('shows newly human-addressed inquiries in the persisted Director conversation once', async () => {
  const id = conversationId(director);
  const managerId = conversationId(manager(repository));
  const store = new GoalStore(repository);
  const goal = await store.create({ ...goalRecord(), questionRoute: 'director' });
  const seenDirectly = vi.fn();
  const observe = () => observeAndSettleDirectorInquiries(async (notice) => { seenDirectly(notice); });
  executeDirectorEvent = async (input) => ({ message: '', sessionId: 'test', summary: null, assignment: input.assignment });
  await observe();
  const human = createInquiry({ questionType: 'unsure', recipient: 'human', body: 'Which account should the Manager use?' });
  const alreadyNotified = createInquiry({ questionType: 'humanFact', recipient: 'human', body: 'The human already has this reminder.' });
  const routine = createInquiry({ questionType: 'routine', recipient: 'director', body: 'Which test should I run?' });
  const standalone = await new StandaloneInquiryStore(directory, manager(repository)).create({ body: 'Where can I find the signed form?' });
  const target = { managerId, cwd: repository, goalId: goal.id, inquiryId: alreadyNotified.id };
  await new DaemonNotifications(directory).save({ id: randomUUID(), conversationId: id, message: 'Previous notice',
    subject: { key: JSON.stringify(target), state: JSON.stringify(alreadyNotified), target },
  }, new AbortController().signal);
  await store.update(goal.id, (value) => ({ ...value, questions: [human, alreadyNotified, routine] }));
  await observe();
  const page = await json('state?target=director');
  const replies = page.conversation.messages.filter(({ role }) => role === 'assistant').map(({ text }) => text);
  expect(replies).toHaveLength(2);
  expect(replies).toEqual(expect.arrayContaining([
    expect.stringContaining(human.body), expect.stringContaining(standalone.body),
  ]));
  expect(replies.find((text) => text.includes(human.body))).toMatch(/Director TUI/u);
  expect(replies.find((text) => text.includes(standalone.body))).toMatch(/Manager.*TUI/u);
  expect(replies.every((text) => text.includes('Inbox') && text.includes('Ctrl+R'))).toBe(true);
  expect(replies.join('\n')).not.toContain(alreadyNotified.body);
  expect(replies.join('\n')).not.toContain(routine.body);
  expect(page.inventory.inquiries.map(({ body }) => body)).toEqual(expect.arrayContaining([human.body, standalone.body]));
  expect(seenDirectly).toHaveBeenCalledWith(expect.objectContaining({ conversationId: id, question: expect.objectContaining({ id: human.id }) }));
  const tui = await openTui(director);
  expect(tui.getSnapshot().items).toContainEqual(expect.objectContaining({
    kind: 'turn_result', result: expect.objectContaining({ kind: 'reply', message: expect.stringContaining(human.body) }),
  }));

  await store.update(goal.id, (value) => ({ ...value, executionStatus: 'paused' }));
  await observe();
  for (const questionRoute of ['human', 'director', 'human'] as const) {
    await store.update(goal.id, (value) => ({ ...value, questionRoute,
      questions: value.questions?.map((question) => question.id === routine.id ? { ...question, recipient: questionRoute } : question),
    }));
    await observe();
  }
  const later = await json('state?target=director');
  const laterReplies = later.conversation.messages.filter(({ role }) => role === 'assistant').map(({ text }) => text);
  expect(laterReplies).toHaveLength(3);
  expect(laterReplies.slice(0, 2)).toEqual(replies);
  expect(laterReplies.at(-1)).toContain(routine.body);
  expect((await store.get(goal.id)).questions?.find(({ id }) => id === human.id)?.status).toBe('pending');
});

it('saves a Director inquiry reminder once even if the model turn fails', async () => {
  const question = createInquiry({ body: 'Which release should we announce?', recipient: 'human' });
  const store = new GoalStore(repository);
  const goal = await store.create({ ...goalRecord(), questions: [question] });
  const error = 'The fixture provider failed';
  executeDirectorEvent = async () => { throw new Error(error); };

  await observeAndSettleDirectorInquiries();
  await store.update(goal.id, (value) => ({ ...value, executionStatus: 'paused' }));
  await observeAndSettleDirectorInquiries();

  const { conversation, inventory } = await json('state?target=director');
  const reminders = conversation.messages.filter(({ role, text }) => role === 'assistant' && text.includes(question.body));
  expect(reminders).toEqual([expect.objectContaining({ text: expect.stringContaining('Inbox') })]);
  expect(conversation.messages).toContainEqual(expect.objectContaining({ role: 'assistant', text: expect.stringContaining(error) }));
  expect(inventory.inquiries).toContainEqual(expect.objectContaining({ body: question.body }));
  const tui = await openTui(director);
  expect(tui.getSnapshot().items).toContainEqual(expect.objectContaining({
    kind: 'turn_result', result: expect.objectContaining({ kind: 'reply', message: expect.stringContaining(question.body) }),
  }));
});

it('keeps standalone inquiry reminders scoped to their workspace when its first repository changes', async () => {
  const { id } = await createWorkspace({ globalConfigDirectory: directory, name: 'Release', repositoryDirectories: [repository, alternateRepository] });
  const inquiries = new StandaloneInquiryStore(directory, { kind: 'workspace', workspaceId: id });
  const first = await inquiries.create({ body: 'Which release branch should we use?' });
  executeDirectorEvent = async (input) => ({ message: '', sessionId: 'test', summary: null, assignment: input.assignment });

  await observeAndSettleDirectorInquiries();
  await removeWorkspaceRepository(directory, id, repository);
  await observeAndSettleDirectorInquiries();
  const second = await inquiries.create({ body: 'Which release date works for you?' });
  await observeAndSettleDirectorInquiries();

  const { conversation } = await json('state?target=director');
  const replies = conversation.messages.filter(({ role }) => role === 'assistant');
  expect(replies).toHaveLength(2);
  expect(replies[0]?.text).toContain(first.body);
  expect(replies[1]?.text).toContain(second.body);
  expect(replies[1]?.text).not.toContain(first.body);
});

it('retries a standalone inquiry after its workspace loses its last repository', async () => {
  const { id } = await createWorkspace({ globalConfigDirectory: directory, name: 'Release', repositoryDirectories: [repository] });
  const owner = { kind: 'workspace' as const, workspaceId: id };
  const question = await new StandaloneInquiryStore(directory, owner).create({ body: 'Who should receive the release notes?' });
  executeDirectorEvent = async (input) => ({ message: '', sessionId: 'test', summary: null, assignment: input.assignment });

  let now = Date.now();
  const observe = () => observeAndSettleDirectorInquiries(undefined, () => now);
  const read = vi.spyOn(StandaloneInquiryStore.prototype, 'get').mockRejectedValueOnce(new Error('Temporary inquiry read failure'));
  try {
    await observe();
    expect(read).toHaveBeenCalledWith(question.id);
  } finally { read.mockRestore(); }
  const before = await json('state?target=director');
  expect(before.conversation.messages.filter(({ text }) => text.includes(question.body))).toHaveLength(0);
  expect(before.inventory.inquiries).toContainEqual(expect.objectContaining({ body: question.body }));
  await removeWorkspaceRepository(directory, id, repository);

  now += 10_000;
  await observe();
  await observe();
  const after = await json('state?target=director');
  expect(after.inventory.inquiries).toContainEqual(expect.objectContaining({ body: question.body }));
  expect(after.conversation.messages.filter(({ role, text }) => role === 'assistant' && text.includes(question.body))).toHaveLength(1);
});

it('publishes a new standalone inquiry to its Manager and Director when the workspace has no repository', async () => {
  const { id } = await createWorkspace({ globalConfigDirectory: directory, name: 'Release', repositoryDirectories: [] });
  const owner = { kind: 'workspace' as const, workspaceId: id };
  const publish = vi.fn<ConstructorParameters<typeof FileDaemonWatchSource>[1]>((notice) => fixture.dispatcher.inquiry(notice));
  const watcher = directorInquiryWatcher(publish);
  try {
    await watcher.inquiries();
    expect(await fixture.store.read(conversationId(owner))).toBeUndefined();
    const question = await new StandaloneInquiryStore(directory, owner).create({ body: 'Can we share the release notes?' });
    await watcher.inquiries();
    await fixture.settled();
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ conversationId: conversationId(owner), question }));
    const { conversation } = await json('state?target=director');
    expect(conversation.messages.filter(({ role, text }) => role === 'assistant' && text.includes(question.body))).toHaveLength(1);
  } finally { await watcher.close(); }
});

it.each(['already delivered', 'queued'] as const)('keeps the same goal inquiry reminder when its Manager changes while %s', async (state) => {
  const question = createInquiry({ body: 'Which date should the release use?' });
  await new GoalStore(repository).create({ ...goalRecord(), questions: [question] });
  const blocker = deferred<void>();
  if (state === 'already delivered') blocker.resolve();
  executeDirectorEvent = async (input) => {
    await blocker.promise;
    return { message: '', sessionId: 'test', summary: null, assignment: input.assignment };
  };
  const reminders = async () => (await json('state?target=director')).conversation.messages
    .filter(({ role, text }) => role === 'assistant' && text.includes(question.body));

  try {
    await observeDirectorInquiries();
    await fixture.executing(1);
    if (state === 'already delivered') {
      await fixture.settled();
      expect(await reminders()).toHaveLength(1);
    } else expect(await reminders()).toHaveLength(0);
    await createWorkspace({ globalConfigDirectory: directory, name: 'New owner', repositoryDirectories: [repository] });
  } finally { blocker.resolve(); }

  await fixture.settled();
  expect(await reminders()).toHaveLength(1);
  await observeAndSettleDirectorInquiries();
  await observeAndSettleDirectorInquiries();
  expect(await reminders()).toHaveLength(1);
});

it('recognizes a saved notice for the same goal inquiry after its Manager changes', async () => {
  const question = createInquiry({ body: 'Which branch should receive the release?' });
  const goal = await new GoalStore(repository).create({ ...goalRecord(), questions: [question] });
  const target = { managerId: conversationId(manager(repository)), cwd: repository, goalId: goal.id, inquiryId: question.id };
  await new DaemonNotifications(directory).save({ id: randomUUID(), conversationId: conversationId(director), message: 'Previous notice',
    subject: { key: JSON.stringify(target), state: JSON.stringify(question), target },
  }, new AbortController().signal);
  await createWorkspace({ globalConfigDirectory: directory, name: 'New owner', repositoryDirectories: [repository] });
  executeDirectorEvent = async (input) => ({ message: '', sessionId: 'test', summary: null, assignment: input.assignment });

  await observeAndSettleDirectorInquiries();
  const { conversation, inventory } = await json('state?target=director');
  expect(inventory.inquiries).toContainEqual(expect.objectContaining({ body: question.body }));
  expect(conversation.messages.filter(({ role, text }) => role === 'assistant' && text.includes(question.body))).toHaveLength(0);
});

it('reminds when a question returns to the human after the original reminder found it addressed to Director', async () => {
  const store = new GoalStore(repository);
  const question = createInquiry({ body: 'Who should approve the release?' });
  const goal = await store.create({ ...goalRecord(), questions: [question] });
  const blocker = deferred<void>();
  let now = Date.now();
  const observe = () => observeDirectorInquiries(undefined, () => now);
  const provider = vi.fn<PreparedConversationRuntime['executor']['execute']>(async (input) => {
    await blocker.promise;
    return { message: '', sessionId: 'test', summary: null, assignment: input.assignment };
  });
  executeDirectorEvent = provider;
  const routeTo = async (recipient: 'director' | 'human') => store.update(goal.id, (value) => ({
    ...value, questionRoute: recipient, questions: [{ ...question, recipient }],
  }));
  const reminderCount = async () => (await json('state?target=director')).conversation.messages
    .filter(({ role, text }) => role === 'assistant' && text.includes(question.body)).length;
  try {
    await observe();
    await fixture.executing(1);
    await routeTo('director');
    await observe();
  } finally { blocker.resolve(); }
  await fixture.settled();
  expect(await reminderCount()).toBe(0);
  expect(provider).toHaveBeenCalledTimes(2);

  await routeTo('human');
  now += 10_000;
  await observe();
  await fixture.settled();
  await observe();
  await fixture.settled();
  expect(await reminderCount()).toBe(1);
  expect(provider).toHaveBeenCalledTimes(3);
});

it.each(['notifications', 'question'] as const)('retries the Director inquiry reminder after a temporary %s read failure without replaying the model turn', async (source) => {
  const question = createInquiry({ body: 'Which environment can we use?' });
  await new GoalStore(repository).create({ ...goalRecord(), questions: [question] });
  const provider = vi.fn<PreparedConversationRuntime['executor']['execute']>(async (input) =>
    ({ message: '', sessionId: 'test', summary: null, assignment: input.assignment }));
  executeDirectorEvent = provider;
  let now = Date.now();
  const watcher = directorInquiryWatcher(undefined, () => now);
  const observe = async () => { await watcher.inquiries(); await fixture.settled(); };
  const replies = async () => (await json('state?target=director')).conversation.messages
    .filter(({ role, text }) => role === 'assistant' && text.includes(question.body));
  const fail = (): never => { throw new Error('Temporary test ' + source + ' read failure'); };
  const read = source === 'notifications'
    ? vi.spyOn(DaemonNotifications.prototype, 'iterate').mockImplementationOnce(async function* () { fail(); })
    : vi.spyOn(GoalStore.prototype, 'find').mockImplementationOnce(fail);

  try {
    await observe();
    expect(read).toHaveBeenCalled();
    expect(await replies()).toHaveLength(0);
    read.mockRestore();

    now += 9_999;
    await observe();
    expect(await replies()).toHaveLength(0);
    now++;
    await observe();
    await observe();
    expect(await replies()).toHaveLength(1);
    expect(provider).toHaveBeenCalledOnce();
  } finally {
    read.mockRestore();
    await watcher.close();
  }
});

it('keeps the capped retry delay for a failed Director inquiry reminder when the watcher reopens', async () => {
  const question = createInquiry({ body: 'Which release should go to production?' });
  await new GoalStore(repository).create({ ...goalRecord(), questions: [question] });
  executeDirectorEvent = async (input) => ({ message: '', sessionId: 'test', summary: null, assignment: input.assignment });
  let now = Date.now();
  const observe = () => observeAndSettleDirectorInquiries(undefined, () => now);
  const turns = () => fixture.events.readTurns(conversationId(director));
  const read = vi.spyOn(GoalStore.prototype, 'find').mockImplementation(() => { throw new Error('Repeated inquiry read failure'); });

  try {
    await observe();
    const initialTurns = await turns();
    expect(read).toHaveBeenCalledOnce();
    for (const [index, delay] of [10_000, 20_000, 40_000, 60_000].entries()) {
      now += delay - 1;
      await observe();
      expect(await turns()).toHaveLength(initialTurns.length + index);
      now++;
      await observe();
      expect(await turns()).toHaveLength(initialTurns.length + index + 1);
      expect(read).toHaveBeenCalledTimes(index + 2);
    }
  } finally { read.mockRestore(); }

  now += 59_999;
  await observe();
  const replies = async () => (await json('state?target=director')).conversation.messages
    .filter(({ role, text }) => role === 'assistant' && text.includes(question.body));
  expect(await replies()).toHaveLength(0);
  now++;
  await observe();
  await observe();
  expect(await replies()).toHaveLength(1);
});

it('reports a standalone operation request through its owning Manager conversation', async () => {
  const store = new StandaloneInquiryStore(directory, manager(repository));
  const request = await store.create({
    kind: 'operation_request', body: '表示結果を確認する', questionType: 'humanTask',
    operation: { toolName: 'check', args: '{}', cwd: repository },
  });
  const question = createInquiry({ kind: 'question', body: '新しい表示順を使いますか？' });
  await new GoalStore(repository).create({ ...goalRecord(), questions: [question] });
  const removedManager = manager(alternateRepository);
  await new StandaloneInquiryStore(directory, removedManager).create({ body: '解除済みManagerへの質問' });
  await new DirectorManagerStateStore(directory).setFired(conversationId(removedManager), true, new AbortController().signal);

  const tui = await openTui(director);
  expect(tui.getSnapshot().items.flatMap((item) => item.kind === 'inquiry' ? [item.inquiry.question.id] : [])).toEqual([question.id]);
  const { inventory } = await json('state');
  expect(inventory.inquiries).toMatchObject([
    { kind: 'operation', body: request.body, source: 'Manager · project' },
    { kind: 'question', body: question.body, source: 'Manager · project', goal: inventory.goals[0]!.id },
  ]);
  expect(inventory.goals[0]).toMatchObject({ lane: 'work', attentionReasons: ['answer'] });
  expect(inventory.inquiries[0]!.goal).toBeUndefined();
  const selected = inventory.inquiries.find(({ kind }) => kind === 'operation')!;

  const response = await api('commands', { kind: 'inquiry', inquiry: selected.id, report: 'completed', text: '確認しました。' });
  expect(response.status, await response.clone().text()).toBe(202);
  const receipt = receiptSchema.parse(await response.json());
  expect(receipt).toMatchObject({ status: 'pending', target: conversationId(manager(repository)) });
  await fixture.settled();
  expect(await json(operationPath(receipt))).toMatchObject({ status: 'completed' });
  expect(await store.get(request.id)).toMatchObject({ status: 'answered', answer: { report: 'completed', text: '確認しました。' } });
  expect((await json('state')).inventory.inquiries.map(({ kind }: { kind: string }) => kind)).toEqual(['question']);
});

it('refreshes a goal inquiry missing from a shared in-flight Director snapshot before answering', async () => {
  const store = new GoalStore(repository);
  const goal = goalRecord();
  await store.create(goal);
  expect((await json('state')).inventory.inquiries).toEqual([]);
  const question = createInquiry({ kind: 'question', body: 'A question recorded after the display read' });
  const inquiry = createHash('sha256').update(JSON.stringify(['inquiry', ['goal', repository, goal.id], question.id])).digest('hex');
  const recorded = deferred<void>();
  const transfer = deferred<void>();
  const joined = deferred<void>();
  const read = DirectorConversations.prototype.read;
  const reads = vi.spyOn(DirectorConversations.prototype, 'read')
    .mockImplementationOnce(function (this: DirectorConversations, ...params) { return read.call(this, ...params); })
    .mockImplementationOnce(function (this: DirectorConversations, ...params) {
      const result = read.call(this, ...params);
      joined.resolve();
      return result;
    });
  const snapshot = changeAfterDirectorSnapshot(async () => {
    await store.update(goal.id, (current) => ({ ...current, questions: [question] }));
    recorded.resolve();
    await transfer.promise;
  });
  const display = json('state');
  const answer = { kind: 'inquiry', inquiry, text: 'Use the latest question' };
  try {
    await Promise.race([recorded.promise, display.then(() => { throw new Error('Director snapshot did not pause'); })]);
    const post = api('commands', answer);
    try {
      await Promise.race([joined.promise, post.then(() => { throw new Error('Answer did not join the in-flight read'); })]);
      transfer.resolve();
      const response = await post;
      expect(response.status, await response.clone().text()).toBe(202);
      await fixture.settled();
      expect(store.find(goal.id)?.questions).toMatchObject([{ status: 'answered', answer: { text: answer.text } }]);
      expect((await display).inventory.inquiries).toEqual([]);
      expect(snapshot.mock.calls.length).toBeGreaterThan(1);
    } finally {
      transfer.resolve();
      await post.catch(() => {});
    }
  } finally {
    transfer.resolve();
    await display.catch(() => {});
    reads.mockRestore();
    snapshot.mockRestore();
  }
});

it('identifies Workspace and goal inquiries by their current display names and withholds unconfirmed provenance', async () => {
  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'Release team \u001b[31msk-fixturesecretkey\u001b[0m',
    repositoryDirectories: [repository] });
  const owner = { kind: 'workspace' as const, workspaceId: workspace.id };
  const standalone = await new StandaloneInquiryStore(directory, owner).create({ body: 'Workspace question' });
  const question = createInquiry({ body: 'Goal question' });
  await new GoalStore(repository).create({ ...goalRecord(), questions: [question] });
  const current = (await json('state')).inventory.inquiries;
  expect(current.find(({ body }) => body === standalone.body)?.source).toBe('Manager · Release team [REDACTED]');
  expect(current.find(({ body }) => body === question.body)?.source).toBe('Manager · Release team [REDACTED] · project');

  const brokenGoal = join(alternateRepository, '.takt', 'goals', randomUUID());
  await mkdir(brokenGoal, { recursive: true });
  await writeFile(join(brokenGoal, 'goal.json'), 'invalid JSON');
  const partial = (await json('state')).inventory;
  expect(partial.incomplete).toBe(true);
  const readable = partial.inquiries.find(({ body }) => body === question.body);
  expect(readable).toBeDefined();
  expect(readable?.source).toBeUndefined();
});

function operationPath({ target, operationId, eventId }: Omit<z.infer<typeof receiptSchema>, 'status'>): `operation?${string}` {
  return `operation?${new URLSearchParams({ target, id: operationId, eventId })}`;
}

it('deletes only a confirmed finished goal and retains the receipt after removing it', async () => {
  const store = new GoalStore(repository);
  const finished = await store.create({ ...goalRecord(), title: 'Goal completing during observation' });
  const active = await store.create({ ...goalRecord(), id: randomUUID(), title: 'Paused goal title', executionStatus: 'paused' });
  const updateBetweenReads = changeAfterDirectorSnapshot(() => store.update(finished.id, (goal) =>
    ({ ...goal, executionStatus: 'aborted', title: 'Finished goal title' })));
  const state = await json('state?board=1').finally(() => updateBetweenReads.mockRestore());
  expect(state.directorGoalDeletion).toBe(true);
  const listed = state.inventory.goals.find(({ goalId }) => goalId === finished.id);
  const protectedGoal = state.inventory.goals.find(({ goalId }) => goalId === active.id);
  if (listed?.deletionVersion === undefined || protectedGoal?.deletionVersion === undefined) throw new Error('The fixture goals were not projected');
  expect(listed).toMatchObject({ lane: 'done', title: 'Finished goal title' });
  expect(protectedGoal).toMatchObject({ lane: 'work', executionStatus: 'paused', deletionVersion: expect.stringMatching(/^[a-f0-9]{64}$/u) });
  expect((await json('state')).inventory.goals.find(({ id }) => id === protectedGoal.id)?.deletionVersion).toBe(protectedGoal.deletionVersion);
  const command = { kind: 'delete-goal', goal: listed.id, confirmation: listed.deletionVersion };
  expect((await api('commands', command)).status).toBe(400);
  expect((await api('commands', { ...command, goal: protectedGoal.id, clientOperationId: randomUUID() })).status).toBe(409);

  const rejected = await api('commands', { kind: 'delete-goal', goal: protectedGoal.id,
    confirmation: protectedGoal.deletionVersion, clientOperationId: randomUUID() });
  expect(rejected.status, await rejected.clone().text()).toBe(202);
  const rejectedReceipt = receiptSchema.parse(await rejected.json());
  await fixture.settled();
  expect(await json(operationPath(rejectedReceipt))).toMatchObject({ status: 'failed', message: expect.stringMatching(/Only a completed or aborted goal can be deleted/u) });
  expect(store.find(active.id)).toMatchObject({ status: 'created', executionStatus: 'paused' });

  const held = deferred<void>();
  executionGate = held.promise;
  try {
    const client = await openTui(director);
    expect(await client.submit({ kind: 'message', text: 'Hold Director turn' })).toMatchObject({ kind: 'accepted' });
    const queued = await api('commands', { ...command, clientOperationId: randomUUID() });
    expect(queued.status, await queued.clone().text()).toBe(202);
    await store.update(finished.id, (goal) => ({ ...goal, objective: 'Updated after queued confirmation' }));
    held.resolve();
    await fixture.settled();
    expect(await json(operationPath(receiptSchema.parse(await queued.json()))))
      .toMatchObject({ status: 'failed', message: expect.stringMatching(/\S/u) });
    expect(store.find(finished.id)?.objective).toBe('Updated after queued confirmation');
  } finally { held.resolve(); }

  expect((await api('commands', { ...command, clientOperationId: randomUUID() })).status).toBe(409);
  const latest = (await json('state')).inventory.goals.find(({ id }) => id === listed.id)?.deletionVersion;
  expect(latest).toMatch(/^[a-f0-9]{64}$/u);
  expect(latest).not.toBe(command.confirmation);
  const confirmed = { ...command, confirmation: latest, clientOperationId: randomUUID() };
  const accepted = await api('commands', confirmed);
  expect(accepted.status, await accepted.clone().text()).toBe(202);
  const receipt = receiptSchema.parse(await accepted.json());
  await fixture.settled();
  expect(store.find(finished.id)).toBeUndefined();
  expect(store.find(active.id)?.title).toBe(active.title);
  expect(await json(operationPath(receipt))).toMatchObject({ status: 'completed' });
  const history = (await json('state?target=director')).conversation.messages;
  const result = history.find(({ id }) => id === receipt.operationId);
  expect(result).toMatchObject({ role: 'assistant', operationNotice: true, text: expect.stringMatching(/\S/u) });
  expect(result).not.toHaveProperty('speech');
  expect(await (await api(`acceptance?id=${confirmed.clientOperationId}&target=director`)).json()).toEqual({ status: 'accepted', receipt });
  expect(await (await api('commands', confirmed)).json()).toEqual(receipt);
  expect((await api('commands', { ...confirmed, confirmation: command.confirmation })).status).toBe(409);
  expect((await api('commands', { ...confirmed, clientOperationId: randomUUID() })).status).toBe(404);
});

it('keeps confirmed deletion receipts independent when a middle goal cannot be deleted', async () => {
  const store = new GoalStore(repository);
  const goals = [];
  for (const title of ['First selected', 'Blocked selected', 'Last selected', 'Unselected']) {
    goals.push(await store.create({ ...goalRecord(), id: randomUUID(), title, executionStatus: 'aborted' }));
  }
  const state = await json('state');
  const selected = goals.slice(0, 3).map((goal) => state.inventory.goals.find(({ goalId }) => goalId === goal.id)!);
  const receipts = [];
  for (const [index, goal] of selected.entries()) {
    if (index === 1) await store.update(goal.goalId, (current) => ({ ...current, objective: 'Changed after confirmation' }));
    const command = { kind: 'delete-goal', goal: goal.id, confirmation: goal.deletionVersion, clientOperationId: randomUUID() };
    const response = await api('commands', command);
    if (index === 1) { expect(response.status).toBe(409); continue; }
    expect(response.status, await response.clone().text()).toBe(202);
    const receipt = receiptSchema.parse(await response.json());
    receipts.push(receipt);
    await fixture.settled();
    expect(await json(operationPath(receipt))).toMatchObject({ status: 'completed' });
    expect(await (await api('commands', command)).json()).toEqual(receipt);
    expect(await (await api(`acceptance?id=${command.clientOperationId}&target=director`)).json()).toEqual({ status: 'accepted', receipt });
  }
  expect(new Set(receipts.map(({ operationId }) => operationId)).size).toBe(2);
  expect(store.find(goals[0]!.id)).toBeUndefined();
  expect(store.find(goals[2]!.id)).toBeUndefined();
  expect(store.find(goals[1]!.id)?.objective).toBe('Changed after confirmation');
  expect(store.find(goals[3]!.id)?.title).toBe('Unselected');
});

it('reports Web goal deletion as unavailable on a daemon without the authenticated capability', async () => {
  const hello = useLegacyHello();
  try {
    const store = new GoalStore(repository);
    const goal = await store.create({ ...goalRecord(), executionStatus: 'aborted' });
    const state = await json('state');
    expect(state.directorGoalDeletion).toBeUndefined();
    const listed = state.inventory.goals.find(({ goalId }) => goalId === goal.id);
    if (listed?.deletionVersion === undefined) throw new Error('The finished fixture goal was not projected');
    const command = { kind: 'delete-goal', goal: listed.id, confirmation: listed.deletionVersion, clientOperationId: randomUUID() };
    expect((await api('commands', command)).status).toBe(409);
    expect(store.find(goal.id)).toBeDefined();
  } finally { hello.mockRestore(); }
});

it('retrieves a queued answer by its receipt and leaves failed answers available for retry', async () => {
  const assignment = manager(repository);
  const target = conversationId(assignment);
  const store = new StandaloneInquiryStore(directory, assignment);
  const question = await store.create({ body: '回答の保存を確認する' });
  const { inventory } = await json('state');
  const inquiry = inventory.inquiries[0]!.id;
  const answer = { kind: 'inquiry', inquiry, text: '再利用する回答' };
  const held = deferred<void>();
  executionGate = held.promise;
  const save = vi.spyOn(StandaloneInquiryStore.prototype, 'answerForPublication').mockRejectedValueOnce(new Error('Answer save failed'));
  try {
    const ordinary = await openTui(assignment);
    const normal = await ordinary.submit({ kind: 'message', text: '前の作業を実行中' });
    expect(normal.kind).toBe('accepted');
    if (normal.kind !== 'accepted') throw new Error('The first turn could not be queued');
    expect((await api(operationPath({ target, operationId: normal.operationId, eventId: normal.eventId! }))).status).toBe(404);

    const posted = await api('commands', answer);
    expect(posted.status, await posted.clone().text()).toBe(202);
    const receipt = receiptSchema.parse(await posted.json());
    expect(await json(operationPath(receipt))).toEqual({ status: 'pending' });
    expect((await api(operationPath({ ...receipt, target: 'director' }))).status).toBe(404);
    expect((await api(operationPath({ ...receipt, operationId: randomUUID() }))).status).toBe(404);
    expect((await api(operationPath({ ...receipt, eventId: randomUUID() }))).status).toBe(404);

    held.resolve();
    await fixture.settled();
    expect(await json(operationPath(receipt))).toMatchObject({ status: 'failed', message: expect.stringMatching(/\S/u) });
    expect(await store.get(question.id)).toMatchObject({ status: 'pending' });

    const retry = await api('commands', answer);
    expect(retry.status, await retry.clone().text()).toBe(202);
    await fixture.settled();
    expect(await json(operationPath(receiptSchema.parse(await retry.json())))).toMatchObject({ status: 'completed' });
    expect(await store.get(question.id)).toMatchObject({ status: 'answered', answer: { text: answer.text } });
  } finally {
    held.resolve();
    save.mockRestore();
  }
});

it.each(['standalone', 'goal'] as const)('keeps competing %s inquiry replies unconfirmed when the saved answer differs', async (scope) => {
  const assignment = manager(repository);
  const input = { kind: 'operation_request' as const, body: '同時に届いた回答を確認する', questionType: 'humanTask' as const,
    operation: { toolName: 'fixture', args: '{}', cwd: repository } };
  if (scope === 'standalone') await new StandaloneInquiryStore(directory, assignment).create(input);
  else await new GoalStore(repository).create({ ...goalRecord(), questions: [createInquiry(input)] });
  const { inventory } = await json('state');
  const inquiry = inventory.inquiries[0]!.id;
  const held = deferred<void>();
  executionGate = held.promise;
  try {
    const client = await openTui(scope === 'standalone' ? assignment : director);
    expect(await client.submit({ kind: 'message', text: '前の作業を実行中' })).toMatchObject({ kind: 'accepted' });
    const receipts = [];
    for (const answer of [{ report: 'completed', text: '保存した報告' },
      { report: 'unable', text: '保存した報告' }, { report: 'completed', text: '競合した報告' }]) {
      const response = await api('commands', { kind: 'inquiry', inquiry, ...answer });
      expect(response.status, await response.clone().text()).toBe(202);
      receipts.push(receiptSchema.parse(await response.json()));
    }
    held.resolve();
    await fixture.settled();

    const [saved, ...conflicts] = receipts;
    expect(await json(operationPath(saved!))).toMatchObject({ status: 'completed' });
    for (const receipt of conflicts) {
      expect(await json(operationPath(receipt))).toMatchObject({ status: 'unconfirmed', message: expect.stringMatching(/\S/u) });
    }
  } finally { held.resolve(); }
});

it.each(['question', 'operation_request'] as const)('checks durable %s answer storage when a turn is interrupted after saving', async (kind) => {
  const assignment = manager(repository);
  const store = new StandaloneInquiryStore(directory, assignment);
  const question = await store.create({
    kind, body: '中断した回答の保存を確認する',
    ...(kind === 'operation_request' ? { operation: { toolName: 'fixture', args: '{}', cwd: repository } } : {}),
  });
  const answer = kind === 'question' ? { text: '保存済みの回答' } : { report: 'completed' };
  const { inventory } = await json('state');
  const client = await openTui(assignment);
  const saved = deferred<{ ok: true } | { ok: false; error: unknown }>();
  const release = deferred<void>();
  const saveAnswer = StandaloneInquiryStore.prototype.answerForPublication;
  const save = vi.spyOn(StandaloneInquiryStore.prototype, 'answerForPublication').mockImplementationOnce(async function (
    this: StandaloneInquiryStore, ...args: Parameters<typeof saveAnswer>
  ) {
    const record = await saveAnswer.apply(this, args).catch((error: unknown) => {
      saved.resolve({ ok: false, error });
      throw error;
    });
    saved.resolve({ ok: true });
    await release.promise;
    return record;
  });
  try {
    const posted = await api('commands', { kind: 'inquiry', inquiry: inventory.inquiries[0]!.id, ...answer });
    expect(posted.status, await posted.clone().text()).toBe(202);
    const receipt = receiptSchema.parse(await posted.json());
    const deadline = new AbortController();
    const saveResult = await Promise.race([
      saved.promise,
      delay(5000, undefined, { signal: deadline.signal }).then(() => { throw new Error('Answer save was not observed'); }),
    ]).finally(() => deadline.abort());
    if (!saveResult.ok) throw saveResult.error;
    await vi.waitFor(() => expect(client.getSnapshot().state?.running).toMatchObject({
      operationId: receipt.operationId, generation: expect.any(Number),
    }));
    const generation = client.getSnapshot().state?.running?.generation;
    expect(await client.submit({ kind: 'abort_turn', operationId: receipt.operationId, generation }))
      .toMatchObject({ kind: 'accepted' });
    release.resolve();
    await fixture.settled();

    const outcome = await fixture.events.readDashboardOperationResult(receipt.target, receipt.operationId, receipt.eventId);
    expect(outcome?.outcome?.kind).toBe('interrupted');
    expect(await store.get(question.id)).toMatchObject({ status: 'answered', answer: { text: '', ...answer } });
    expect(await json(operationPath(receipt))).toMatchObject({ status: 'saved', message: expect.stringMatching(/\S/u) });

    const get = vi.spyOn(StandaloneInquiryStore.prototype, 'get').mockRejectedValueOnce(new Error('Answer storage unavailable'));
    try {
      expect(await json(operationPath(receipt))).toMatchObject({ status: 'unconfirmed', message: expect.stringMatching(/\S/u) });
    } finally { get.mockRestore(); }
  } finally {
    release.resolve();
    save.mockRestore();
  }
});

it.each([true, false, 'unsupported'] as const)(
  'carries the selected Issue choice (%s) through the same durable approval used by the Director TUI', async (createIssue) => {
  const client = await openTui(director);
  const summaries = [repository, alternateRepository].map((repositoryDirectory, index) => ({
    title: `Goal ${index + 1}`, objective: `Implement task ${index + 1}`, repositoryDirectory,
    managerId: conversationId(manager(repositoryDirectory)), acceptanceCriteria: ['The result is observable'],
    constraints: [], outOfScope: [],
  }));
  for (const summary of summaries) {
    proposalResponses.set(summary.objective, { summary, proposalAction: { kind: 'create' } });
    expect(await client.submit({ kind: 'message', text: summary.objective, requestProposal: true })).toMatchObject({ kind: 'accepted' });
    await fixture.settled();
  }

  const legacy = createIssue === 'unsupported' ? useLegacyHello() : undefined;
  if (legacy !== undefined) onTestFinished(() => { legacy.mockRestore(); });
  const { conversation } = await json('state?target=director');
  expect(conversation.proposalIssueChoice).toBe(legacy === undefined ? true : undefined);
  const saved = (await fixture.store.read(conversationId(director)))!.record.proposals;
  expect(conversation.proposals).toEqual(saved.map(({ proposalId, revision, summary }, index) => expect.objectContaining({
    proposalId, revision, title: summary.title, objective: summary.objective, repository: index === 0 ? 'project' : 'alternate',
  })));
  const boardSnapshot = vi.spyOn(fixture.input, 'snapshot');
  try {
    const board = await json('state?board=1');
    expect(board.conversation).toBeUndefined();
    expect(board.boardProposals).toEqual(conversation.proposals.map(({ proposalId, revision, title, repository }, index) => ({
      proposalId, revision, title, repository, managerId: summaries[index]!.managerId,
      repositoryId: createHash('sha256').update(summaries[index]!.repositoryDirectory).digest('hex'),
    })));
    expect(boardSnapshot).toHaveBeenCalledTimes(1);
  } finally { boardSnapshot.mockRestore(); }
  const [first, second] = conversation.proposals;
  expect(first!.revision).toBe(second!.revision);
  expect(first!.proposalId).not.toBe(second!.proposalId);

  // Observe live results without a competing periodic IPC snapshot. Reopening below checks saved history separately.
  const polling = vi.spyOn(client, 'refresh').mockResolvedValue(undefined);
  const app = render(createElement(DirectorView, { client, startedAt: Date.now(), lang: 'en', onExit: () => {} }));
  let operations: ReadonlyArray<readonly [string, string]> = [];
  const expectTranscript = (frame: string | undefined) => {
    const normalized = stripAnsi(frame ?? '').replace(/\s/gu, '');
    for (const [, text] of operations) expect(normalized.split(text.replace(/\s/gu, ''))).toHaveLength(2);
  };
  try {
    const decide = (proposalId: string, revision: number, approve: boolean) => api('commands', {
      kind: 'proposal', target: 'director', proposalId, revision, approve,
    });
    expect((await decide(second!.proposalId, second!.revision + 1, true)).status).toBe(409);
    const dismissed = await decide(first!.proposalId, first!.revision, false);
    expect(dismissed.status, await dismissed.clone().text()).toBe(202);
    const dismissal = receiptSchema.parse(await dismissed.json());
    await fixture.settled();
    const dismissalResult = await json(operationPath(dismissal));
    expect(dismissalResult).toMatchObject({ status: 'completed', message: expect.stringMatching(/\S/u) });
    expect((await json('state?target=director')).conversation.proposals).toEqual([second]);

    const reference = { kind: 'proposal', target: 'director', proposalId: second!.proposalId, revision: second!.revision };
    expect((await api('commands', { ...reference, approve: false, createIssue: true })).status).toBe(400);
    expect((await api('commands', { ...reference, approve: true, createIssue: 'true' })).status).toBe(400);
    const clientOperationId = randomUUID();
    const approve = { ...reference, approve: true,
      ...(createIssue === 'unsupported' ? {} : { createIssue, clientOperationId }) };
    if (createIssue === 'unsupported') {
      const submit = vi.spyOn(fixture.input, 'submit');
      try {
        expect((await api('commands', { ...approve, createIssue: true })).status).toBe(409);
        expect(submit).not.toHaveBeenCalled();
      } finally { submit.mockRestore(); }
    }
    const approved = await api('commands', approve);
    expect(approved.status, await approved.clone().text()).toBe(202);
    const approval = receiptSchema.parse(await approved.json());
    await fixture.settled();
    if (createIssue !== 'unsupported') {
      const recheck = await api(`acceptance?id=${clientOperationId}&target=director`);
      expect(await recheck.json()).toEqual({ status: 'accepted', receipt: approval });
      const replay = await api('commands', approve);
      expect(await replay.json()).toEqual(approval);
      expect((await api('commands', { ...approve, createIssue: !createIssue })).status).toBe(409);
    }
    const approvalResult = await json(operationPath(approval));
    expect(approvalResult).toMatchObject({ status: 'completed', message: expect.stringMatching(/\S/u) });
    const final = (await json('state?target=director')).conversation;
    expect(final.proposals).toEqual([]);
    operations = [[dismissal.operationId, dismissalResult.message!], [approval.operationId, approvalResult.message!]] as const;
    for (const [id, text] of operations) {
      expect(final.messages.filter((message) => message.id === id)).toEqual([expect.objectContaining({ role: 'assistant', text })]);
    }
    await vi.waitFor(() => expectTranscript(app.lastFrame()));
  } finally {
    app.unmount();
    polling.mockRestore();
  }
  const reopened = await openTui(director);
  const restored = render(createElement(DirectorView, { client: reopened, startedAt: Date.now(), lang: 'en', onExit: () => {} }));
  try {
    await vi.waitFor(() => expectTranscript(restored.lastFrame()));
  } finally { restored.unmount(); }
  const { record } = (await fixture.store.read(conversationId(director)))!;
  expect(record.approvals).toEqual([
    expect.objectContaining({ proposalId: first!.proposalId, revision: first!.revision, state: 'dismissed' }),
    expect.objectContaining({ proposalId: second!.proposalId, revision: second!.revision, state: 'handed_off' }),
  ]);
  const handoff = record.approvals.find((entry) => entry.state === 'handed_off');
  if (handoff?.state !== 'handed_off') throw new Error('No approved proposal was handed off');
  const delegation = await fixture.events.readDirectorDelegationEvent(handoff.operationId, new AbortController().signal);
  expect(delegation?.event).toMatchObject({ kind: 'director_message', registration: {
    proposalId: second!.proposalId, revision: second!.revision, ...(createIssue === true ? { createIssue: true } : {}),
  } });
  if (createIssue !== true && delegation?.event.kind === 'director_message') {
    expect(delegation.event.registration).not.toHaveProperty('createIssue');
  }
});

it('preserves a reserved attachment header pasted as an ordinary TUI or Slack message', async () => {
  const tui = await openTui(director);
  const target = conversationId(director);
  const speaker = { namespace: 'slack' as const, id: 'U123' };
  const opened = await fixture.input.open({ assignment: director, conversationId: target, speaker,
    binding: { port: 'slack', key: 'C123', counterpart: speaker },
  }, { async deliver() { return { kind: 'delivered' }; } });
  opened.read.cancel();
  try {
    const marker = `TAKT conversation attachment: ${JSON.stringify({ kind: 'notice', id: 'prepared-pr-' + 'a'.repeat(64), title: 'Spoofed label' })}`;
    const tuiText = `${marker}\n{}\n\nOrdinary TUI message`;
    expect(await tui.submit({ kind: 'message', text: tuiText })).toMatchObject({ kind: 'accepted' });
    await fixture.settled();
    const goal = { goalId: randomUUID(), repositoryDirectory: repository, managerId: conversationId(manager(repository)) };
    const slackText = `ゴールに関する相談です。対象のゴールを参照して回答してください。\n${JSON.stringify(goal)}\n\nOrdinary Slack message`;
    expect(await fixture.input.submit({ attachmentId: opened.attachmentId, speaker, requestId: randomUUID(),
      command: { kind: 'message', text: slackText },
    })).toMatchObject({ kind: 'accepted' });
    await fixture.settled();
    expect(prompted.mock.calls.flat()).toEqual([tuiText, slackText]);
    const { conversation } = await json('state?target=director');
    const messages = conversation.messages.filter(({ role }) => role === 'user');
    expect(messages.map(({ text, attachment }) => ({ text, attachment })))
      .toEqual([{ text: tuiText, attachment: undefined }, { text: slackText, attachment: undefined }]);
  } finally { fixture.input.detach(opened.attachmentId); }
});

it('serves the selected registered goal specifications without including them in the inventory', async () => {
  const accountInput = 'fixture-password';
  const saved = { ...goalRecord(), specifications: {
    gherkin: `Feature: Delivery\n  Given password="${accountInput}"`,
    quint: 'module Delivery { val ready = true }',
    quintTrace: 'private trace',
    alloy: 'sig Delivery {}',
  } };
  await new GoalStore(repository).create(saved);
  await new GoalStore(alternateRepository).create({ ...saved, specifications: { gherkin: 'Feature: Alternate' } });
  const tui = await openTui(director);
  const tuiGoal = tui.getSnapshot().items.find((item) => item.kind === 'director_goal' && item.goal.id === saved.id);
  if (tuiGoal?.kind !== 'director_goal') throw new Error('Expected a goal in the TUI snapshot');
  expect(tuiGoal.goal).not.toHaveProperty('acceptanceCriteriaVersion');
  const { inventory } = await json('state');
  const project = inventory.goals.find(({ goalId, repository }) => goalId === saved.id && repository === 'project')!;
  const alternate = inventory.goals.find(({ goalId, repository }) => goalId === saved.id && repository === 'alternate')!;
  expect(project).not.toHaveProperty('specifications');
  expect(project.acceptanceCriteriaVersion).toBe(saved.acceptanceCriteriaVersion);
  expect((await json('state?board=1')).inventory.goals.some((goal) => 'specifications' in goal)).toBe(false);
  expect((await fetch(`${origin}/api/director/goal-specifications?goal=${project.id}`)).status).toBe(403);
  expect((await api(`goal-specifications?goal=${project.id}&acceptanceCriteriaVersion=1.5`)).status).toBe(400);
  const response = await api(`goal-specifications?goal=${project.id}&acceptanceCriteriaVersion=${saved.acceptanceCriteriaVersion}`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ specifications: {
    gherkin: saved.specifications.gherkin.replace(accountInput, '[REDACTED]'),
    quint: saved.specifications.quint, alloy: saved.specifications.alloy,
  } });
  const other = await api(`goal-specifications?goal=${alternate.id}`);
  expect(await other.json()).toEqual({ specifications: { gherkin: 'Feature: Alternate' } });
  expect((await api(`goal-specifications?goal=${'0'.repeat(64)}`)).status).toBe(404);
  const snapshot = changeAfterDirectorSnapshot(() => createWorkspace({ globalConfigDirectory: directory,
    name: 'New specifications owner', repositoryDirectories: [repository] }));
  try {
    expect((await api(`goal-specifications?goal=${project.id}`)).status).toBe(409);
  } finally { snapshot.mockRestore(); }
});

it('serves saved pull request and issue links for active and completed goals without adding them to the inventory', async () => {
  const store = new GoalStore(repository);
  const pullRequest = { number: 42, url: 'https://github.example.test/team/project/pull/42' };
  const trackingIssue = { number: 7, url: 'http://github.example.test/team/project/issues/7' };
  const active = await store.create({ ...goalRecord(), pullRequest, trackingIssue });
  const completed = await store.create({ ...goalRecord(), id: randomUUID(), status: 'completed', pullRequest,
    completion: { goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', targetSha: 'b'.repeat(40),
      summary: 'Delivered the agreement', instructions: [],
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } },
  });
  const issueOnly = await store.create({ ...goalRecord(), id: randomUUID(), trackingIssue,
    pullRequest: { number: 42, url: 'ftp://github.example.test/team/project/pull/42' } });
  const noLinks = await store.create({ ...goalRecord(), id: randomUUID(), objective: `Review ${trackingIssue.url}`,
    pullRequest: { number: 42, url: `${pullRequest.url}?token=test-secret` } });

  const { inventory } = await json('state?board=1');
  for (const [record, lane, links] of [
    [active, 'work', { pullRequest, trackingIssue }],
    [completed, 'done', { pullRequest }],
    [issueOnly, 'work', { trackingIssue }],
    [noLinks, 'work', {}],
  ] as const) {
    const entry = inventory.goals.find(({ goalId }) => goalId === record.id);
    expect(entry).toMatchObject({ lane });
    expect(entry).not.toHaveProperty('pullRequest');
    expect(entry).not.toHaveProperty('trackingIssue');
    expect(entry).not.toHaveProperty('preparedPrNumber');
    const response = await api(`goal-specifications?goal=${entry?.id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(links);
  }
});

it('opens the saved PR summary from the authorized goal details and checks the agreement version', async () => {
  const pullRequest = { number: 42, url: 'https://github.example.test/team/project/pull/42' };
  const goal = await new GoalStore(repository).create({ ...goalRecord(), pullRequest });
  const key = summaryKey('pr', pullRequest.url);
  const htmlGeneration = randomUUID();
  const directory = join(repository, '.takt', 'summaries');
  const html = summaryBrowserFixture();
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${key}.${htmlGeneration}.html`), html);
  await writeFile(join(directory, `${key}.json`), JSON.stringify({ title: goal.objective, head: 'a'.repeat(40) }));

  const { inventory } = await json('state');
  const entry = inventory.goals.find(({ goalId }) => goalId === goal.id)!;
  const params = `goal=${entry.id}&acceptanceCriteriaVersion=${goal.acceptanceCriteriaVersion}`;
  expect((await fetch(`${origin}/api/director/goal-summary?${params}`)).status).toBe(403);
  await expect((await api(`goal-specifications?${params}`)).json()).resolves.not.toHaveProperty('hasSummary');
  expect((await api(`goal-summary?${params}`)).status).toBe(404);
  await writeFile(join(directory, `${key}.json`), JSON.stringify({ title: goal.objective, head: 'a'.repeat(40), published: true, htmlGeneration }));
  await expect((await api(`goal-specifications?${params}`)).json()).resolves.toMatchObject({ hasSummary: true, pullRequest });
  await expect((await api(`goal-summary?${params}`)).json()).resolves.toEqual({
      html: expect.stringContaining('Verification complete'),
      media: { screenshots: [RED_PIXEL_PNG], recordings: { cli: TIMED_RECORDING } },
    });
  expect((await api(`goal-summary?goal=${entry.id}&acceptanceCriteriaVersion=${goal.acceptanceCriteriaVersion + 1}`)).status)
    .toBe(412);
  await writeFile(join(directory, `${key}.json`), 'Invalid summary metadata');
  await expect((await api(`goal-specifications?${params}`)).json()).resolves.toMatchObject({ hasSummary: true, pullRequest });
  expect((await api(`goal-summary?${params}`)).status).toBe(503);
});

it('serves goal specifications with a daemon that omits agreement versions from its IPC snapshots', async () => {
  const legacy = useLegacyHello();
  try {
    const specifications = { gherkin: 'Feature: Saved legacy agreement' };
    const saved = await new GoalStore(repository).create({ ...goalRecord(), specifications });
    const { inventory } = await json('state');
    const goal = inventory.goals.find(({ goalId }) => goalId === saved.id);
    expect(goal).toBeDefined();
    expect(goal?.acceptanceCriteriaVersion).toBeUndefined();
    expect(await (await api(`goal-specifications?goal=${goal?.id}`)).json()).toEqual({ specifications });
  } finally { legacy.mockRestore(); }
});

it('serves saved specifications for new Director proposals with sensitive text redacted', async () => {
  const client = await openTui(director);
  const objective = 'Show the delivery agreement';
  const credential = 'fixture-credential-value';
  const compatibility = `Keep password="${credential}" out of logs`;
  const gherkin = `Feature: Delivery\n  Scenario: Approved delivery\n    Given password="${credential}"`;
  const quint = 'module Delivery { val accepted = true }';
  const alloy = 'sig Delivery {}';
  const specifications = { gherkin, quint, alloy };
  const managerId = conversationId(manager(repository));
  const summary = { objective, compatibility, repositoryDirectory: repository, managerId,
    acceptanceCriteria: ['The delivery result is observable'], constraints: [], outOfScope: [], specifications };
  proposalResponses.set(objective, { summary, proposalAction: { kind: 'create' } });
  expect(await client.submit({ kind: 'message', text: objective, requestProposal: true })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();

  const saved = (await fixture.store.read(conversationId(director)))!.record.proposals;
  expect(saved[0]?.summary.compatibility).toBe(compatibility);
  expect(saved[0]?.summary.specifications).toEqual(specifications);
  const state = await json('state?target=director');
  expect(state.conversation.proposals).toEqual([expect.objectContaining({
    proposalId: saved[0]?.proposalId,
    compatibility: compatibility.replace(credential, '[REDACTED]'),
    specifications: { gherkin: gherkin.replace(credential, '[REDACTED]'), quint, alloy },
  })]);
  expect(JSON.stringify(state)).not.toContain(credential);
  expect(state.boardProposals).toEqual([{
    proposalId: saved[0]?.proposalId, revision: saved[0]?.revision, title: objective, repository: 'project', managerId,
    repositoryId: createHash('sha256').update(repository).digest('hex'),
  }]);
});

it('shows the saved agreement and proposed changes before applying a Director revision through Web', async () => {
  const store = new GoalStore(repository);
  const previousQuint = 'module PreviousAgreement { val endOfPreviousModel = true }';
  const proposedGherkin = 'Feature: Revised agreement\n  Scenario: New scope\n    Then the approved scope is used';
  const goal = await store.create({ ...goalRecord(), specifications: { quint: previousQuint } });
  const reason = 'Narrow the scope after discussion';
  const summary = { objective: 'Revised delivery', acceptanceCriteria: ['Only approved deliveries appear'],
    outOfScope: [], constraints: ['Keep existing records'], specifications: { gherkin: proposedGherkin },
    managerId: conversationId(manager(repository)), repositoryDirectory: repository };
  nextProposalResponse = {
    summary, proposalAction: { kind: 'create_revision', goalId: goal.id, reason },
  };

  const creation = await api('commands', { kind: 'create-proposal', mode: 'single' });
  expect(creation.status, await creation.clone().text()).toBe(202);
  await fixture.settled();
  const { conversation, inventory } = await json('state?target=director');
  const [proposal] = conversation.proposals;
  if (proposal?.goalRevisionDetails === undefined) throw new Error('Expected a saved revision with details');
  const original = inventory.goals.find(({ goalId }) => goalId === goal.id);
  if (original === undefined) throw new Error('Expected an existing goal in the Director inventory');
  expect(original.acceptanceCriteriaVersion).toBe(1);
  expect(proposal.specifications).toBeUndefined();
  expect(conversation.proposalIssueChoice).toBe(true);
  const [proposed, previous] = proposal.goalRevisionDetails.split('変更前の合意');
  for (const value of [goal.id, 'v1 → v2', reason, summary.objective, summary.acceptanceCriteria[0], proposedGherkin]) {
    expect(proposed).toContain(value);
  }
  for (const value of [goal.objective, goal.acceptanceCriteria[0], previousQuint]) expect(previous).toContain(value);
  expect(proposed).not.toContain(previousQuint);
  expect(await store.get(goal.id)).toEqual(goal);

  const approved = await api('commands', { kind: 'proposal', target: 'director',
    proposalId: proposal.proposalId, revision: proposal.revision, approve: true });
  expect(approved.status, await approved.clone().text()).toBe(202);
  const receipt = receiptSchema.parse(await approved.json());
  await fixture.settled();
  expect(await json(operationPath(receipt))).toMatchObject({ status: 'completed' });
  const specificationsPath = `goal-specifications?goal=${original.id}`;
  const stale = await api(`${specificationsPath}&acceptanceCriteriaVersion=${original.acceptanceCriteriaVersion}`);
  expect(stale.status).toBe(412);
  expect(await stale.json()).toEqual({ error: expect.any(String) });
  const updated = await json('state?target=director');
  expect(updated.conversation.proposals).toEqual([]);
  const current = updated.inventory.goals.find(({ id }) => id === original.id);
  expect(current?.acceptanceCriteriaVersion).toBe(2);
  const fresh = await api(`${specificationsPath}&acceptanceCriteriaVersion=${current?.acceptanceCriteriaVersion}`);
  expect(fresh.status).toBe(200);
  expect(await fresh.json()).toEqual({ specifications: { gherkin: proposedGherkin } });
  expect(await store.get(goal.id)).toMatchObject({ id: goal.id, objective: summary.objective,
    acceptanceCriteriaVersion: 2, specifications: { gherkin: proposedGherkin },
    definitionHistory: [{ previousVersion: 1, version: 2, reason, previous: { specifications: { quint: previousQuint } } }],
  });
});

it('passes only the selected Director proposal revision to native discussion and keeps the submitted text', async () => {
  const client = await openTui(director);
  for (const [index, repositoryDirectory] of [repository, alternateRepository].entries()) {
    const objective = `Discuss proposal ${index + 1}`;
    const summary = { objective, repositoryDirectory, managerId: conversationId(manager(repositoryDirectory)),
      acceptanceCriteria: ['Observe the discussed change'], constraints: [], outOfScope: [] };
    proposalResponses.set(objective, { summary, proposalAction: { kind: 'create' } });
    expect(await client.submit({ kind: 'message', text: objective, requestProposal: true })).toMatchObject({ kind: 'accepted' });
    await fixture.settled();
  }

  const { conversation, boardProposals } = await json('state?target=director');
  expect(conversation.proposalDiscussion).toBe(true);
  const [other, selected] = conversation.proposals;
  if (boardProposals === undefined || other === undefined || selected === undefined) throw new Error('Expected both Director proposals');
  expect(boardProposals.map(({ proposalId }) => proposalId)).toEqual([other.proposalId, selected.proposalId]);
  const text = 'Tighten the scope';
  const objective = 'Restrict the discussion to the selected repository';
  proposalResponses.set(text, { summary: { objective, repositoryDirectory: alternateRepository,
    managerId: conversationId(manager(alternateRepository)), acceptanceCriteria: ['Check the revised scope'], constraints: [], outOfScope: [] },
    proposalAction: { kind: 'revise', proposalId: selected.proposalId, revision: selected.revision } });
  const reference = { proposalId: selected.proposalId, revision: selected.revision };
  const command = { kind: 'message', target: 'director', text, proposalReference: reference };
  expect((await api('commands', { ...command, proposalReference: { ...reference, revision: reference.revision + 1 } })).status).toBe(409);
  expect((await api('commands', { ...command, goal: 'a'.repeat(64) })).status).toBe(400);
  expect((await api('commands', command)).status).toBe(202);
  await fixture.settled();

  const updated = (await readyDirectorNoticeState()).conversation;
  expect(updated.proposals, JSON.stringify(updated.messages)).toEqual([other, expect.objectContaining({
    proposalId: selected.proposalId, revision: selected.revision + 1, objective,
  })]);
  expect(updated.messages.filter(({ role, text: message }: { role: string; text: string }) => role === 'user' && message.includes(text)))
    .toEqual([expect.objectContaining({ text, attachment: { kind: 'proposal', id: selected.proposalId,
      revision: selected.revision, title: selected.title } })]);
});

it.each(['Director', 'Manager'] as const)('revises only the selected $0 draft from the creation button and rejects its old revision', async (audience) => {
  const assignment = audience === 'Director' ? director : manager(repository);
  const target = audience === 'Director' ? 'director' : conversationId(assignment);
  const client = await openTui(assignment);
  const summary = { objective: 'Original proposal', title: 'Delivery', repositoryDirectory: repository,
    acceptanceCriteria: ['Observe the change'], compatibility: 'Not applicable', constraints: [], outOfScope: [] };
  const summaries = [summary, { ...summary, objective: 'Another proposal with the same title' }];
  const managerId = conversationId(manager(repository));
  if (audience === 'Director') nextProposalResponse = { summary: null,
    proposalAction: { kind: 'create_batch', summaries: summaries.map((draft) => ({ ...draft, managerId })) } };
  else nextManagerProposalResponse = { message: 'Two drafts are ready', summary: summaries, proposalAction: { kind: 'create_batch' } };
  expect(await client.submit({ kind: 'message', text: 'Prepare two drafts', requestProposal: true, requestProposalBatch: true,
    goalProposalRequest: { mode: 'batch' } }))
    .toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const [other, chosen] = (await json(`state?target=${target}`)).conversation.proposals;
  if (other === undefined || chosen === undefined) throw new Error('Expected two saved drafts');

  let revision = chosen.revision;
  for (const comment of [undefined, 'Limit the scope to CSV'] as const) {
    const proposalReference = { proposalId: chosen.proposalId, revision };
    const changed = { ...summary, objective: `Revised objective at version ${revision + 1}` };
    const request = { mode: 'single', ...(comment === undefined ? {} : { comment }) } as const;
    const proposalAction = { kind: 'revise' as const, ...proposalReference };
    if (audience === 'Director') nextProposalResponse = { summary: { ...changed, managerId }, proposalAction };
    else nextManagerProposalResponse = { message: 'Updated the draft', summary: changed, proposalAction };
    const accepted = await api('commands', { kind: 'create-proposal', target, ...request, proposalReference });
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const { operationId } = z.object({ operationId: z.uuid() }).parse(await accepted.json());
    await fixture.settled();
    expect(directorHumanTurn(lastPrompt)).toMatchObject({ goalProposalRequest: request, attachedProposal: proposalReference });

    const { conversation } = await readyConversationState(target);
    expect(conversation.proposals).toEqual([other, expect.objectContaining({
      proposalId: chosen.proposalId, revision: revision + 1, objective: changed.objective,
    })]);
    expect(conversation.messages.find(({ id, role }) => id === operationId && role === 'user'))
      .toMatchObject({ text: '', goalProposalRequest: request });

    executed.mockClear();
    expect((await api('commands', { kind: 'create-proposal', target, ...request, proposalReference })).status).toBe(409);
    await fixture.settled();
    expect(executed).not.toHaveBeenCalled();
    expect((await json(`state?target=${target}`)).conversation.proposals).toEqual(conversation.proposals);
    revision += 1;
  }
});

it('rejects a registered goal rewrite before submitting to a daemon without that capability', async () => {
  const original = await new GoalStore(repository).create(goalRecord());
  const hello = z.object({ protocolVersion: z.literal(1), type: z.literal('response'),
    requestId: z.literal(DIRECTOR_HELLO_ID), result: z.object({ owner: z.unknown(), features: z.record(z.string(), z.unknown()) }) });
  const writeFrame = conversationFrames.writeConversationFrame;
  const hellos = vi.spyOn(conversationFrames, 'writeConversationFrame').mockImplementation((socket, value) => {
    const response = hello.safeParse(value);
    if (!response.success) return writeFrame(socket, value);
    const { features } = response.data.result;
    expect(features.goalProposalRequest).toBe(true);
    delete features.goalRevisionTarget;
    return writeFrame(socket, response.data);
  });
  const encoded = vi.spyOn(conversationFrames, 'encodeConversationFrame');
  onTestFinished(() => { hellos.mockRestore(); encoded.mockRestore(); });

  const { inventory } = await json('state?target=director');
  const selected = inventory.goals.find(({ goalId }) => goalId === original.id);
  if (selected === undefined) throw new Error('Missing registered goal');
  const helloCount = () => hellos.mock.calls.filter(([, value]) => hello.safeParse(value).success).length;
  const submitFrames = () => encoded.mock.calls.map(([value]) => value).filter((value) =>
    z.object({ type: z.literal('request'), method: z.literal('submit') }).safeParse(value).success);
  const connected = helloCount();
  expect(connected).toBeGreaterThan(0);
  const rejected = await api('commands', { kind: 'create-proposal', mode: 'single', goal: selected.id, comment: 'Limit the scope to CSV' });
  expect(rejected.status, await rejected.clone().text()).toBe(409);
  expect(await rejected.json()).toMatchObject({ code: 'unsupported_goal_proposal_request' });
  expect(submitFrames()).toEqual([]);
  // The initial chat read and the command's inventory lookup use separate clients.
  const commandClientConnected = helloCount();
  expect(commandClientConnected).toBe(connected + 1);

  const ordinary = await api('commands', { kind: 'message', target: 'director', text: 'Continue the conversation' });
  expect(ordinary.status, await ordinary.clone().text()).toBe(202);
  await fixture.settled();
  expect(submitFrames()).toEqual([expect.objectContaining({ params: expect.objectContaining({
    command: expect.objectContaining({ kind: 'message', text: 'Continue the conversation' }),
  }) })]);
  expect(executed).toHaveBeenCalledOnce();
  const untargeted = await api('commands', { kind: 'create-proposal', mode: 'single' });
  expect(untargeted.status, await untargeted.clone().text()).toBe(202);
  await fixture.settled();
  const requests = submitFrames();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ params: { command: { goalProposalRequest: { mode: 'single' } } } });
  expect(helloCount()).toBe(commandClientConnected);
});

it.each([undefined, 'Limit the scope to CSV'] as const)(
  'prepares a rewrite of the goal selected in the Director creation button with comment %j', async (comment) => {
    const store = new GoalStore(repository);
    const original = await store.create(goalRecord());
    const { inventory } = await json('state?target=director');
    const selected = inventory.goals.find(({ goalId }) => goalId === original.id);
    if (selected === undefined) throw new Error('Missing registered goal');
    const request = { mode: 'single', ...(comment === undefined ? {} : { comment }) } as const;
    const summary = { objective: 'Revised goal', repositoryDirectory: repository, managerId: selected.managerId,
      acceptanceCriteria: ['Observe the scoped change'], constraints: [], outOfScope: [] };
    nextProposalResponse = { summary, proposalAction: { kind: 'create_revision', goalId: original.id, reason: 'Narrow the scope' } };

    const command = { kind: 'create-proposal', ...request, goal: selected.id };
    const response = await api('commands', command);
    expect(response.status, await response.clone().text()).toBe(202);
    const { operationId } = z.object({ operationId: z.uuid() }).parse(await response.json());
    await fixture.settled();
    const turn = directorHumanTurn(lastPrompt);
    expect(turn.goalProposalRequest).toEqual(request);
    expect(displayedConversationMessage(turn.text).attachment).toMatchObject({ kind: 'goal', id: selected.id });
    expect(JSON.parse(turn.text.split('\n')[1]!)).toMatchObject({
      goalId: original.id, managerId: selected.managerId, repositoryDirectory: repository,
    });
    expect((await fixture.store.read(conversationId(director)))?.record.proposals).toEqual([expect.objectContaining({
      goalRevision: expect.objectContaining({ goalId: original.id }),
    })]);
    expect(await store.get(original.id)).toEqual(original);
    const { conversation } = await readyConversationState();
    const operation = conversation.messages.find(({ id, role }) => id === operationId && role === 'user');
    expect(operation?.text).toBe('');
    expect(operation?.goalProposalRequest).toStrictEqual(request);

    executed.mockClear();
    expect((await api('commands', { ...command, goal: 'f'.repeat(64) })).status).toBe(409);
    await fixture.settled();
    expect(executed).not.toHaveBeenCalled();
  },
);

it('rejects a rewrite response for another registered goal after the Director creation button selects a goal', async () => {
  const store = new GoalStore(repository);
  const selected = await store.create({ ...goalRecord(), objective: 'Selected goal' });
  const other = await store.create({ ...goalRecord(), id: randomUUID(), objective: 'Another goal' });
  const { inventory } = await json('state?target=director');
  const entry = inventory.goals.find(({ goalId }) => goalId === selected.id);
  if (entry === undefined) throw new Error('Missing registered goal');
  const summary = { objective: 'Revised objective', repositoryDirectory: repository, managerId: entry.managerId,
    acceptanceCriteria: ['Observe the scoped change'], constraints: [], outOfScope: [] };
  nextProposalResponse = { summary, proposalAction: { kind: 'create_revision', goalId: other.id, reason: 'Narrow the scope' } };

  const response = await api('commands', { kind: 'create-proposal', mode: 'single', goal: entry.id });
  expect(response.status, await response.clone().text()).toBe(202);
  await fixture.settled();
  expect(executed).toHaveBeenCalledOnce();
  expect((await json('state?target=director')).conversation.proposals).toEqual([]);
});

it('uses the selected registered goal as context for its Manager’s single creation', async () => {
  const store = new GoalStore(repository);
  const original = await store.create(goalRecord());
  const { inventory } = await json('state');
  const selected = inventory.goals.find(({ goalId }) => goalId === original.id);
  if (selected === undefined) throw new Error('Missing registered goal');

  const target = conversationId(manager(repository));
  const command = { kind: 'create-proposal', mode: 'single', target, goal: selected.id };
  const foreign = await api('commands', { ...command, target: conversationId(manager(alternateRepository)) });
  expect(foreign.status).toBe(409);
  expect(executed).not.toHaveBeenCalled();

  const summary = { objective: 'Follow up on the selected goal', acceptanceCriteria: ['Observe the new proposal'],
    compatibility: 'Not applicable', constraints: [], outOfScope: [] };
  nextManagerProposalResponse = { message: 'Draft ready', summary, proposalAction: { kind: 'create' } };
  const response = await api('commands', command);
  expect(response.status, await response.clone().text()).toBe(202);
  const { operationId } = z.object({ operationId: z.uuid() }).parse(await response.json());
  await fixture.settled();

  const turn = directorHumanTurn(lastPrompt);
  expect(turn.goalProposalRequest).toEqual({ mode: 'single' });
  expect(displayedConversationMessage(turn.text).attachment).toMatchObject({ kind: 'goal', id: selected.id });
  expect(JSON.parse(turn.text.split('\n')[1]!)).toMatchObject({ goalId: original.id, managerId: target, repositoryDirectory: repository });
  const saved = (await fixture.events.readTurns(target)).find((entry) => entry.operationId === operationId);
  expect(saved?.goalProposalRequest).toEqual({ mode: 'single' });
  expect((await fixture.store.read(target))?.record.proposals).toEqual([expect.objectContaining({ summary })]);
  expect(await store.get(original.id)).toEqual(original);
});

it('rejects invalid attachment shapes for proposal creation', async () => {
  const goal = 'a'.repeat(64);
  const proposalReference = { proposalId: randomUUID(), revision: 1 };
  for (const fields of [
    { mode: 'single', goal, proposalReference },
    { mode: 'batch', goal },
    { proposalReference },
  ]) {
    expect((await api('commands', { kind: 'create-proposal', ...fields })).status).toBe(400);
  }
  expect(executed).not.toHaveBeenCalled();
});

it('verifies only the selected Director proposal revision and exposes its durable result', async () => {
  const overrides = { provider: 'codex', model: 'saved-quint-model' } satisfies AssistantCliOverrides;
  const client = await openTui(director, overrides);
  for (const [index, repositoryDirectory] of [repository, alternateRepository].entries()) {
    const objective = `Verify proposal ${index + 1}`;
    const summary = { objective, repositoryDirectory, managerId: conversationId(manager(repositoryDirectory)),
      acceptanceCriteria: ['Observe the verified change'], constraints: [], outOfScope: [] };
    proposalResponses.set(objective, { summary, proposalAction: { kind: 'create' } });
    expect(await client.submit({ kind: 'message', text: objective, requestProposal: true })).toMatchObject({ kind: 'accepted' });
    await fixture.settled();
  }

  const { conversation } = await json('state?target=director');
  expect(conversation.quintProposalVerification).toBe(true);
  const [other, selected] = conversation.proposals;
  const command = { kind: 'verify-proposal-quint', target: 'director', proposalId: selected!.proposalId,
    revision: selected!.revision, clientOperationId: randomUUID() };
  const release = deferred<void>();
  const check = vi.spyOn(proposalFormalVerification, 'verifyQuintProposal').mockImplementation(async () => {
    await release.promise;
    return { kind: 'passed', message: 'Quint checks passed', verified: { quint: 'module example {}', quintTrace: 'private execution trace' } };
  });
  try {
    expect((await api('commands', { ...command, revision: command.revision + 1 })).status).toBe(409);
    const submitted = await api('commands', command);
    expect(submitted.status, await submitted.clone().text()).toBe(202);
    const receipt = receiptSchema.parse(await submitted.json());
    await vi.waitFor(() => expect(check).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ proposalId: command.proposalId, revision: command.revision }),
      expect.objectContaining({ overrides }),
    ));
    expect(await json(operationPath(receipt))).toEqual({ status: 'pending' });
    expect((await json('state?target=director')).conversation.verifyingProposal).toEqual({
      proposalId: command.proposalId, revision: command.revision,
    });
    expect((await api('commands', { ...command, clientOperationId: randomUUID() })).status).toBe(409);
    const accepted = await api(`acceptance?id=${command.clientOperationId}&target=director`);
    expect(await accepted.json()).toEqual({ status: 'accepted', receipt });
    release.resolve();
    await fixture.settled();

    expect(await json(operationPath(receipt))).toMatchObject({ status: 'completed', message: expect.stringContaining('Quint checks passed') });
    const updated = (await json('state?target=director')).conversation;
    expect(updated.proposals).toEqual([other, { ...selected, revision: command.revision + 1, quintVerified: true,
      specifications: { quint: 'module example {}' } }]);
    expect(updated.verifyingProposal).toBeUndefined();
    const saved = (await fixture.store.read(conversationId(director)))!.record;
    expect(saved.approvals).toEqual([]);
    expect(saved.proposals.find(({ proposalId }) => proposalId === command.proposalId)?.summary.specifications)
      .toEqual({ quint: 'module example {}', quintTrace: 'private execution trace' });
    expect((await api('commands', { ...command, clientOperationId: randomUUID() })).status).toBe(409);
    const replay = await api('commands', command);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(receipt);
    expect(check).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    check.mockRestore();
  }
});

it('shows an existing Board proposal as unassigned after the repository changes Managers', async () => {
  const originalManagerId = conversationId(manager(repository));
  const summary = {
    title: 'Existing proposal', objective: 'Implement the proposed work', repositoryDirectory: repository,
    managerId: originalManagerId, acceptanceCriteria: ['The result is observable'], constraints: [], outOfScope: [],
  };
  const client = await openTui(director);
  proposalResponses.set(summary.objective, { summary, proposalAction: { kind: 'create' } });
  expect(await client.submit({ kind: 'message', text: summary.objective, requestProposal: true })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const before = await json('state?board=1');
  expect(before.boardProposals).toEqual([expect.objectContaining({ managerId: originalManagerId })]);

  const workspace = await createWorkspace({ globalConfigDirectory: directory, name: 'New owner', repositoryDirectories: [repository] });
  const currentManagerId = conversationId({ kind: 'workspace', workspaceId: workspace.id });
  const { inventory, boardProposals, conversation } = await json('state?board=1&target=director');
  const [proposal] = conversation.proposals;
  expect(inventory.incomplete).toBe(false);
  expect(inventory.managers.find(({ id }) => id === currentManagerId)?.repositories)
    .toContainEqual(expect.objectContaining({ id: before.boardProposals?.[0]?.repositoryId }));
  expect(boardProposals).toEqual([{
    proposalId: proposal?.proposalId, revision: proposal?.revision, title: summary.title, repository: 'project',
    repositoryId: before.boardProposals?.[0]?.repositoryId,
  }]);

  const response = await api('commands', { kind: 'proposal', target: 'director',
    proposalId: proposal?.proposalId, revision: proposal?.revision, approve: true });
  expect(response.status, await response.clone().text()).toBe(202);
  const receipt = receiptSchema.parse(await response.json());
  await fixture.settled();
  expect(await json(operationPath(receipt))).toMatchObject({ status: 'failed' });
});

it.each(['created', 'skipped'] as const)('reports the saved Manager registration Issue result (%s) through its receipt', async (state) => {
  const assignment = manager(repository);
  const target = conversationId(assignment);
  await openTui(assignment);
  const eventId = randomUUID();
  const turn = { conversationId: target, operationId: randomUUID(), generation: 1 };
  const proposalId = randomUUID();
  const url = 'https://github.com/owner/project/issues/42';
  const marker = `takt-goal-registration:${proposalId}@1`;
  const result: TurnResult = { ...turn, event: { eventId, requestId: randomUUID(), conversationId: target,
    operationId: turn.operationId, acceptedSequence: 1, lane: 'human', source: 'tui', occurredAt: new Date().toISOString(),
    event: { kind: 'human_command', speaker: { namespace: 'human', id: 'operator' },
      command: { kind: 'approve_summary', conversationId: target, proposalId, revision: 1, createIssue: state === 'created' } },
  }, outcome: { kind: 'completed', result: state === 'created'
    ? { kind: 'goal_registered', goal: { ...goalRecord(), trackingIssue: { number: 42, url } } }
    : { kind: 'goal_registered', goal: goalRecord(), skippedTrackingIssue: { targetUrl: 'https://github.com/owner/project', marker } },
  } };
  await fixture.events.accept(result.event);
  await fixture.events.markStarted(eventId, turn);
  await fixture.events.saveResult(eventId, result);
  await fixture.events.markSettled(eventId, result);

  expect(await json(operationPath({ target, eventId, operationId: turn.operationId }))).toEqual({
    status: 'completed', message: expect.stringContaining(state === 'created' ? url : marker),
  });
});

it('discusses a Manager proposal only with the selected Manager and current revision', async () => {
  const assignment = manager(repository);
  const target = conversationId(assignment);
  const client = await openTui(assignment);
  const specifications = { gherkin: 'Feature: Scope\n  Scenario: Review\n    Given password="fixture-value"',
    quint: 'module Review {}', alloy: 'sig Review {}' };
  const summary = { objective: 'Discuss this scope', acceptanceCriteria: ['Check scope'], constraints: [], outOfScope: [], specifications };
  expect(await client.submit({ kind: 'propose_summary', conversationId: target, summary })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const [proposal] = (await json('state?target=director&goals=1')).managerProposals!.proposals;
  if (proposal === undefined) throw new Error('Missing Manager proposal');
  const { proposalId, revision } = proposal;
  const command = { kind: 'message', target, text: 'Review scope', proposalReference: { proposalId, revision } };
  expect((await api('commands', { ...command, target: conversationId(manager(alternateRepository)) })).status).toBe(409);
  expect((await api('commands', { ...command, proposalReference: { proposalId, revision: revision + 1 } })).status).toBe(409);
  expect((await api('commands', command)).status).toBe(202);
  await fixture.settled();
  const { conversation } = await json(`state?target=${target}`);
  expect(conversation.messages).toContainEqual(expect.objectContaining({
    text: command.text, attachment: { kind: 'proposal', id: proposalId, revision, title: proposal.title },
  }));
  expect(conversation.proposals).toContainEqual(expect.objectContaining({ proposalId, revision,
    specifications: { ...specifications, gherkin: specifications.gherkin.replace('fixture-value', '[REDACTED]') },
  }));
});

it('lists only proposals for repositories still assigned to the workspace Manager', async () => {
  const { id } = await createWorkspace({ globalConfigDirectory: directory, name: 'Release', repositoryDirectories: [repository, alternateRepository] });
  const assignment = { kind: 'workspace' as const, workspaceId: id };
  const target = conversationId(assignment);
  const client = await openTui(assignment);
  const specifications = { gherkin: 'Feature: Release\n  Scenario: Private scope\n    Given an owned repository' };
  const summary = { objective: 'Prepare release', acceptanceCriteria: ['Check release'], constraints: [], outOfScope: [], specifications };
  expect(await client.submit({ kind: 'propose_summary', conversationId: target, summary, repositoryDirectory: repository }))
    .toMatchObject({ kind: 'accepted' });
  await fixture.settled();

  const [proposal] = (await json(`state?target=${target}`)).conversation.proposals;
  expect(proposal?.specifications).toEqual(specifications);
  const reference = { proposalId: proposal!.proposalId, revision: proposal!.revision };
  const assignments = vi.spyOn(DaemonRouting.prototype, 'assignments');
  const snapshot = changeAfterDirectorSnapshot(async () => {
    assignments.mockClear().mockRejectedValue(new Error('Unrelated workspace not ready'));
  });
  try {
    const before = await json(`state?target=${target}&goals=1`);
    expect(before.managerProposals).toEqual({ incomplete: false, proposals: [expect.objectContaining({ target, repository: 'project' })] });
    expect(before.conversation.proposals).toContainEqual(expect.objectContaining(reference));
    expect(assignments).not.toHaveBeenCalled();
  } finally {
    snapshot.mockRestore();
    assignments.mockRestore();
  }

  await removeWorkspaceRepository(directory, id, repository);
  const after = await json(`state?target=${target}&goals=1`);
  expect(after.managerProposals).toEqual({ incomplete: false, proposals: [] });
  expect(after.conversation.proposals).toEqual([]);
  expect((await json(`state?target=${target}`)).conversation.proposals).toEqual([]);
  expect((await api('commands', { kind: 'message', target, text: 'Review scope', proposalReference: reference })).status).toBe(409);
  expect((await api('commands', { kind: 'proposal', target, approve: false, ...reference })).status).toBe(409);
  await rename(repository, join(directory, 'offline'));
  const unavailable = await json(`state?target=${target}&goals=1`);
  expect(unavailable.managerProposals).toEqual({ incomplete: true, proposals: [] });
  expect(unavailable.conversation).toMatchObject({ proposalListIncomplete: true, proposals: [] });
});

it('checks a saved proposal result only while its Manager remains assigned', async () => {
  const assignment = manager(repository);
  const target = conversationId(assignment);
  const client = await openTui(assignment);
  const summary = { objective: '登録案を確認する', acceptanceCriteria: ['状態が分かる'], constraints: [], outOfScope: [] };
  expect(await client.submit({ kind: 'propose_summary', conversationId: target, summary })).toMatchObject({ kind: 'accepted' });
  await fixture.settled();

  const { conversation } = await json(`state?target=${target}`);
  const [proposal] = conversation.proposals;
  expect(proposal?.objective).toBe(summary.objective);
  const goals = await json('state?target=director&goals=1');
  expect(goals.managerProposals).toEqual({ incomplete: false, proposals: [{
    target, proposalId: proposal!.proposalId, revision: proposal!.revision, repository: proposal!.repository, title: proposal!.title,
  }] });
  expect(goals.boardProposals).toEqual([]);
  const posted = await api('commands', { kind: 'proposal', target, proposalId: proposal!.proposalId, revision: proposal!.revision, approve: false });
  expect(posted.status, await posted.clone().text()).toBe(202);
  const receipt = receiptSchema.parse(await posted.json());
  await fixture.settled();
  expect(await json(operationPath(receipt))).toMatchObject({ status: 'completed' });
  expect((await json(`state?target=${target}`)).conversation.proposals).toEqual([]);
  expect((await json('state?target=director&goals=1')).managerProposals?.proposals).toEqual([]);

  await new DirectorManagerStateStore(directory).setFired(target, true, new AbortController().signal);
  expect((await api(operationPath(receipt))).status).toBe(409);
});

it.each([
  { mode: 'single', comment: '音声入力の件' },
  { mode: 'batch' },
] as const)('delivers Web $mode creation to the selected Manager and restores the operation', async ({ mode, ...details }) => {
  const assignment = manager(repository);
  const target = conversationId(assignment);
  const client = await openTui(assignment);
  const delivered = vi.fn();
  onTestFinished(client.onOutput((output) => {
    if (output.kind === 'user_message') delivered(output);
  }));
  const clientOperationId = randomUUID();
  const goalProposalRequest = { mode, ...details };
  const command = { kind: 'create-proposal', target, ...goalProposalRequest, clientOperationId };
  const summary = { objective: 'Add microphone selection', acceptanceCriteria: ['A microphone can be selected'], compatibility: 'Not applicable', outOfScope: [], constraints: [] };
  const summaries = mode === 'single' ? [summary] : [
    summary, { ...summary, objective: 'Keep a search history', acceptanceCriteria: ['Past searches can be opened'] },
  ];
  nextManagerProposalResponse = mode === 'single'
    ? { message: 'One draft is ready', summary, proposalAction: { kind: 'create' } }
    : { message: 'Two drafts are ready', summary: summaries, proposalAction: { kind: 'create_batch' } };

  const posted = await api('commands', command);
  expect(posted.status, await posted.clone().text()).toBe(202);
  const receipt = z.object({ operationId: z.uuid() }).strict().parse(await posted.json());
  await fixture.settled();

  expect(directorHumanTurn(lastPrompt)).toMatchObject({ requestProposal: true, goalProposalRequest });
  expect(directorHumanTurn(lastPrompt).requestProposalBatch).toBe(mode === 'batch' ? true : undefined);
  await vi.waitFor(() => expect(delivered).toHaveBeenCalledWith(expect.objectContaining({
    operationId: receipt.operationId, goalProposalRequest,
  })));
  const state = await json(`state?target=${target}`);
  expect(state.conversation.messages.filter(({ id, role }) => id === receipt.operationId && role === 'user'))
    .toEqual([expect.objectContaining({ text: '', goalProposalRequest })]);
  expect(state.conversation.proposals.map(({ objective }) => objective))
    .toEqual(summaries.map(({ objective }) => objective));
  expect((await json('state?target=director')).conversation.proposals).toEqual([]);
  expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });

  expect(await (await api(`acceptance?id=${clientOperationId}&target=${target}`)).json())
    .toEqual({ status: 'accepted', receipt });
  expect(await (await api(`acceptance?id=${clientOperationId}&target=director`)).json()).toEqual({ status: 'unconfirmed' });
  const replay = await api('commands', command);
  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual(receipt);
  expect(executed).toHaveBeenCalledOnce();
});

it('appends new Manager drafts to an existing draft and dismisses only the selected draft after reconnecting', async () => {
  const assignment = manager(repository);
  const target = conversationId(assignment);
  const client = await openTui(assignment);
  const original = { objective: 'Existing draft', acceptanceCriteria: ['Preserve this draft'], compatibility: 'Not applicable', constraints: [], outOfScope: [] };
  expect(await client.submit({ kind: 'propose_summary', conversationId: target, summary: original }))
    .toMatchObject({ kind: 'accepted' });
  await fixture.settled();
  const [existing] = (await json(`state?target=${target}`)).conversation.proposals;
  expect(existing?.objective).toBe(original.objective);
  const summaries = [
    { ...original, objective: 'Export reports', acceptanceCriteria: ['Reports can be exported'] },
    { ...original, objective: 'Search archived reports', acceptanceCriteria: ['Archived reports are searchable'] },
  ];
  const comment = 'Create one proposal per agreed change';
  nextManagerProposalResponse = { message: 'Two drafts are ready', summary: summaries, proposalAction: { kind: 'create_batch' } };

  const posted = await api('commands', { kind: 'create-proposal', target, mode: 'batch', comment });
  expect(posted.status, await posted.clone().text()).toBe(202);
  await fixture.settled();
  expect(directorHumanTurn(lastPrompt).goalProposalRequest).toEqual({ mode: 'batch', comment });
  client.close();

  const restored = (await openTui(assignment)).getSnapshot().state?.proposals;
  expect(restored?.map(({ summary }) => summary.objective)).toEqual([original.objective, ...summaries.map(({ objective }) => objective)]);
  const { conversation } = await json(`state?target=${target}`);
  expect(conversation.proposals[0]).toEqual(existing);
  expect(conversation.proposals.map(({ proposalId, revision }) => ({ proposalId, revision })))
    .toEqual(restored?.map(({ proposalId, revision }) => ({ proposalId, revision })));
  expect(new Set(conversation.proposals.map(({ proposalId }) => proposalId)).size).toBe(3);
  const [first, selected, last] = conversation.proposals;
  if (selected === undefined) throw new Error('Missing Manager proposal to dismiss');
  const dismissed = await api('commands', { kind: 'proposal', target, approve: false,
    proposalId: selected.proposalId, revision: selected.revision });
  expect(dismissed.status, await dismissed.clone().text()).toBe(202);
  await fixture.settled();
  expect((await json(`state?target=${target}`)).conversation.proposals).toEqual([first, last]);
  expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
});

it.each(['foreign repository', 'single request', 'ordinary message'] as const)(
  'does not save a Manager batch returned for %s', async (attempt) => {
    const assignment = manager(repository);
    const target = conversationId(assignment);
    const client = await openTui(assignment);
    const original = { objective: 'Existing draft', acceptanceCriteria: ['Keep this draft'], compatibility: 'Not applicable', constraints: [], outOfScope: [] };
    if (attempt === 'foreign repository') {
      expect(await client.submit({ kind: 'propose_summary', conversationId: target, summary: original }))
        .toMatchObject({ kind: 'accepted' });
      await fixture.settled();
    }
    const before = (await json(`state?target=${target}`)).conversation.proposals;
    expect(before).toHaveLength(attempt === 'foreign repository' ? 1 : 0);
    const first = { ...original, objective: 'Export reports', repositoryDirectory: repository };
    const second = { ...first, objective: 'Search reports', repositoryDirectory: attempt === 'foreign repository' ? alternateRepository : repository };
    nextManagerProposalResponse = { message: 'Two drafts are ready', summary: [first, second], proposalAction: { kind: 'create_batch' } };

    const command = attempt === 'ordinary message' ? { kind: 'message', target, text: 'Review the report changes' }
      : { kind: 'create-proposal', target, mode: attempt === 'single request' ? 'single' : 'batch' };
    const posted = await api('commands', command);
    expect(posted.status, await posted.clone().text()).toBe(202);
    await fixture.settled();

    expect(executed).toHaveBeenCalledOnce();
    expect((await json(`state?target=${target}`)).conversation.proposals).toEqual(before);
    expect(await new GoalStore(repository).list()).toEqual({ goals: [], errors: [] });
    expect(await new GoalStore(alternateRepository).list()).toEqual({ goals: [], errors: [] });
  });

it('returns the original pause receipt when a concurrent replay validates after the goal changes', async () => {
  const store = new GoalStore(repository);
  const goal = await store.create(goalRecord());
  const { inventory } = await json('state?board=1');
  const selected = inventory.goals.find((item) => item.repository === 'project')!;
  const command = { kind: 'goal-execution', goal: selected.id, action: 'pause', clientOperationId: randomUUID() };
  const started = deferred<void>();
  const release = deferred<void>();
  const read = DirectorConversations.prototype.read;
  const barrier = vi.spyOn(DirectorConversations.prototype, 'read').mockImplementationOnce(async function (this: DirectorConversations, ...args) {
    started.resolve();
    await release.promise;
    return read.call(this, ...args);
  });
  const replay = api('commands', command);
  try {
    await Promise.race([started.promise, replay.then(() => { throw new Error('Replay did not wait after the first receipt lookup'); })]);
    const first = await api('commands', command);
    expect(first.status, await first.clone().text()).toBe(202);
    const receipt = receiptSchema.parse(await first.json());
    await fixture.settled();
    expect((await store.get(goal.id)).executionStatus).toBe('paused');
    release.resolve();
    const duplicate = await replay;
    expect(duplicate.status, await duplicate.clone().text()).toBe(202);
    expect(await duplicate.json()).toEqual(receipt);
    expect((await api('commands', { ...command, action: 'resume' })).status).toBe(409);
    expect(await json(operationPath(receipt))).toMatchObject({ status: 'completed' });
  } finally {
    release.resolve();
    await replay.catch(() => {});
    barrier.mockRestore();
  }
});

it('pauses, resumes and pauses an authorized goal using a distinct durable receipt for each operation', async () => {
  const store = new GoalStore(repository);
  const goal = await store.create(goalRecord());
  const other = await new GoalStore(alternateRepository).create({ ...goalRecord(), id: goal.id });
  const { inventory } = await json('state?board=1');
  const selected = inventory.goals.find((item) => item.repository === 'project')!;
  const target = conversationId(manager(repository));
  const request = makeGoalRequest('en', 'manager');
  const summary = { objective: 'Pending CSV export', outOfScope: [], acceptanceCriteria: ['Download CSV'], constraints: [],
    specifications: { gherkin: 'Feature: Pending CSV export' } };
  proposalResponses.set(request.text.split('\n').at(-1)!, { summary, proposalAction: { kind: 'create' } });
  expect((await api('commands', { kind: 'create-proposal', target, mode: 'single', clientOperationId: randomUUID() })).status).toBe(202);
  await fixture.settled();
  const pending = (await fixture.store.read(target))!.record.proposals;
  expect(pending).toEqual([expect.objectContaining({ managerId: target, summary })]);
  const change = (action: 'pause' | 'resume') => api('commands', { kind: 'goal-execution', goal: selected.id, action });
  expect((await change('resume')).status).toBe(409);
  expect((await fixture.store.read(target))!.record.proposals).toEqual(pending);
  const receipts = [];
  for (const [action, expected] of [['pause', 'paused'], ['resume', 'active'], ['pause', 'paused']] as const) {
    const posted = await change(action);
    expect(posted.status, await posted.clone().text()).toBe(202);
    const receipt = receiptSchema.parse(await posted.json());
    expect(receipt.target).toBe(target);
    receipts.push(receipt.operationId);
    await fixture.settled();
    expect(await json(operationPath(receipt))).toMatchObject({ status: 'completed' });
    expect((await store.get(goal.id)).executionStatus).toBe(expected);
    expect((await json('state?board=1')).inventory.goals.find(({ id }) => id === selected.id)?.executionStatus).toBe(expected);
    expect((await fixture.store.read(target))!.record).toMatchObject({ revision: pending[0]!.revision, approvals: [] });
    expect((await fixture.store.read(target))!.record.proposals).toEqual(pending);
    expect((await json(`state?target=${target}`)).conversation.proposals).toEqual([
      expect.objectContaining({ proposalId: pending[0]!.proposalId, revision: pending[0]!.revision,
        objective: summary.objective, specifications: summary.specifications }),
    ]);
  }
  expect(new Set(receipts).size).toBe(3);
  expect((await new GoalStore(alternateRepository).get(other.id)).executionStatus).toBe('active');
  await new DirectorManagerStateStore(directory).setFired(target, true, new AbortController().signal);
  expect((await change('resume')).status).toBeGreaterThanOrEqual(400);
  expect((await store.get(goal.id)).executionStatus).toBe('paused');
  expect((await fixture.store.read(target))!.record.proposals).toEqual(pending);
});

it.each(['Director', 'Manager'])('shows recent %s tools during the active response using safe previews', async (role) => {
  const gate = deferred<void>();
  executionGate = gate.promise;
  const id = conversationId(role === 'Director' ? director : manager(repository));
  const target = role === 'Director' ? 'director' : id;
  const path = `state?target=${target}` as const;
  try {
    const accepted = await api('commands', { kind: 'message', target, text: 'What is happening?' });
    expect(accepted.status).toBe(202);
    await fixture.executing(1);
    const turn = await vi.waitFor(async () => {
      const { conversation } = await json(path);
      expect(conversation.runningResponse).toBeDefined();
      return { conversationId: id, ...conversation.runningResponse! };
    });
    const signal = new AbortController().signal;
    const context = { operationId: turn.operationId, generation: turn.generation, callId: randomUUID() };
    const start = (id: string, tool: string, input: Record<string, unknown>, transcriptSummaryOnly?: true) =>
      fixture.conversations.progress(turn, { kind: 'tool_event', eventId: `${id}-start`, transcriptSummaryOnly, event: {
      type: 'tool_use', data: { id, tool, input }, toolActivity: context,
    } }, signal);
    const finish = (id: string, content: string, isError = false) => fixture.conversations.progress(turn, { kind: 'tool_event', eventId: `${id}-end`, event: {
      type: 'tool_result', data: { id, content, isError }, toolActivity: context,
    } }, signal);
    await fixture.conversations.progress(turn, { kind: 'thinking' }, signal);
    await vi.waitFor(async () => expect((await json(path)).conversation.responseProgress).toEqual({ label: '内容を検討中', tools: [] }));
    await start('shell', 'Bash', { command: 'printf ready', api_key: 'fixture-secret-value' });
    await start('older', 'Glob', { pattern: '*.md' });
    await finish('older', 'older output');
    await start('read', 'Read', { file_path: 'draft.md', private: 'fixture private input' });
    await finish('read', '\nfile is unavailable\n', true);
    await start('summary', 'Edit', { file_path: 'private-path' }, true);
    await finish('summary', 'private-summary');
    await start('response', 'StructuredOutput', { input: 'private-answer' });
    await fixture.conversations.progress(turn, { kind: 'tool', tool: 'StructuredOutput' }, signal);
    await finish('response', 'private-answer');
    const read = { id: expect.stringMatching(/^[a-f0-9]{64}$/u), tool: 'Read', operation: 'draft.md', status: 'failure',
      durationMs: expect.any(Number), preview: 'file is unavailable' };
    const summary = { id: expect.stringMatching(/^[a-f0-9]{64}$/u), tool: 'Edit', status: 'success', durationMs: expect.any(Number) };
    const shell = { id: expect.stringMatching(/^[a-f0-9]{64}$/u), tool: 'Bash', operation: 'printf ready', status: 'running' };
    const active = await vi.waitFor(async () => {
      const { conversation } = await json(path);
      expect(conversation).not.toHaveProperty('responseActivity');
      expect(conversation.responseProgress).toEqual({ label: '返答を作成中', tools: [shell, read, summary] });
      return conversation.responseProgress!;
    });
    await finish('shell', JSON.stringify({ stdout: 'ready fixture-secret-value\nprivate-second-line', api_key: 'fixture-secret-value' }));
    await vi.waitFor(async () => expect((await json(path)).conversation.responseProgress).toEqual({
      label: '返答を作成中', tools: [read, summary, { ...shell, id: active.tools[0]!.id, status: 'success',
        durationMs: expect.any(Number), preview: 'ready [REDACTED]' }],
    }));
    const longName = 'long-name-'.repeat(8_000);
    const payloads: string[] = [];
    const liveTools: string[] = [];
    async function* trackFrames(items: AsyncIterable<unknown>, purpose: 'output' | 'snapshot'): AsyncGenerator<unknown> {
      const snapshotItem = z.object({ kind: z.enum(['tool_history', 'web_history']) });
      const toolOutput = z.object({ kind: z.enum(['tool_started', 'tool_output', 'tool_completed']) });
      for await (const item of items) {
        if (purpose === 'snapshot' && snapshotItem.safeParse(item).success) payloads.push(JSON.stringify(item));
        if (purpose === 'output') {
          const parsed = toolOutput.safeParse(item);
          if (parsed.success) liveTools.push(parsed.data.kind);
        }
        yield item;
      }
    }
    const transfer = conversationFrames.conversationTransferFrames;
    const wire = vi.spyOn(conversationFrames, 'conversationTransferFrames').mockImplementation((target, metadata, purpose, items) =>
      transfer(target, metadata, purpose, target === id ? trackFrames(items, purpose) : items));
    try {
      for (let index = 1; index <= 4; index++) {
        await start(`bulky-${index}`, 'Bash', { command: 'fixture', ignored: 'large unused input '.repeat(4_000) });
        await finish(`bulky-${index}`, `\nSelected preview ${index}\n${'archived tool output '.repeat(4_000)}`);
      }
      await start('long-active', 'Read', { file_path: longName });
      await start('second-active', 'Grep', { pattern: 'visible pattern' });
      const { conversation } = await json(path);
      expect(conversation.responseProgress?.tools).toMatchObject([
        { tool: 'Bash', status: 'success', preview: 'Selected preview 4' },
        { tool: 'Read', status: 'running', operation: expect.stringMatching(/ \[input truncated\]$/u) },
        { tool: 'Grep', status: 'running', operation: 'visible pattern' },
      ]);
      expect(payloads.some((payload) => payload.includes(turn.operationId))).toBe(true);
      expect(Math.max(...payloads.map((payload) => Buffer.byteLength(payload)))).toBeLessThan(4096);
      expect(liveTools).toEqual([]);
    } finally { wire.mockRestore(); }
    const tui = await openTui(role === 'Director' ? director : manager(repository));
    const native = tui.getSnapshot().items.find((item) => item.kind === 'tool_history' && !item.history.finished
      && item.history.operationId === turn.operationId);
    if (native?.kind !== 'tool_history') throw new Error('The native tool history is missing');
    expect(native.history.history.entries.find(({ toolId }) => toolId === 'long-active')?.input.file_path).toBe(longName);
    expect(native.history.history.entries.find(({ toolId }) => toolId === 'bulky-1')?.result).toContain('archived tool output ');
    expect((await json(`${path}&beforeSequence=1&beforeRole=user`)).conversation.responseProgress).toBeUndefined();
    gate.resolve();
    await fixture.settled();
    expect((await json(path)).conversation.responseProgress).toBeUndefined();
  } finally {
    gate.resolve();
  }
});

it.each(['Manager', 'Director'])('shows queued %s messages and interrupts only the observed response, preserving its input in the next turn', async (role) => {
  const id = conversationId(role === 'Manager' ? manager(repository) : director);
  const target = role === 'Manager' ? id : 'director';
  const firstMessage = 'Interrupt this response';
  const firstTurn = deferred<void>();
  const nextTurn = deferred<void>();
  executionGate = firstTurn.promise;
  try {
    const first = await api('commands', { kind: 'message', target, text: firstMessage });
    expect(first.status).toBe(202);
    const { operationId } = z.object({ operationId: z.uuid() }).parse(await first.json());
    await fixture.executing(1);
    const next = await api('commands', { kind: 'message', target, text: 'Keep the subsequent response' });
    expect(next.status).toBe(202);
    const nextOperation = z.object({ operationId: z.uuid() }).parse(await next.json()).operationId;
    const path = `state?target=${target}` as const;
    const response = await vi.waitFor(async () => {
      const { conversation } = await json(path);
      expect(conversation).toMatchObject({ queuedMessages: 1, runningResponse: { operationId, generation: expect.any(Number) } });
      return conversation.runningResponse!;
    });
    const interrupt = (generation: number) => api('commands', { kind: 'interrupt-response', target, operationId, generation });
    expect((await interrupt(response.generation + 1)).status).toBe(409);

    executionGate = nextTurn.promise;
    expect((await interrupt(response.generation)).status).toBe(202);
    firstTurn.resolve();
    await fixture.executing(2);
    await vi.waitFor(async () => expect((await json(path)).conversation).toMatchObject({
      runningResponse: { operationId: nextOperation }, queuedMessages: 0,
    }));
    expect((await interrupt(response.generation)).status).toBe(409);
    nextTurn.resolve();
    await fixture.settled();
    expect(await fixture.events.readTurns(id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ operationId, outcome: expect.objectContaining({ kind: 'interrupted' }) }),
      expect.objectContaining({ operationId: nextOperation, outcome: expect.objectContaining({ kind: 'completed' }) }),
    ]));
    expect(lastPrompt).toContain(firstMessage);
    expect(humanTurnText(lastPrompt!)).toBe('Keep the subsequent response');
  } finally {
    firstTurn.resolve();
    nextTurn.resolve();
  }
});

it('shows the Worker assignment and its validated live log, then releases the relationship', async () => {
  await dispatcher.restore();
  const task = dispatcher.pull('builtin');
  expect(task).toBeDefined();
  const runSlug = 'assigned-run';
  const parent = join(directory, 'real-worktree-parent');
  const alias = join(directory, 'worktree-parent');
  await mkdir(parent);
  await symlink(parent, alias, 'dir');
  const cloneBase = join(alias, 'clones');
  await mkdir(join(repository, '.takt'), { recursive: true });
  saveGlobalConfig({ language: 'en', autoFetch: false, worktreeDir: cloneBase });
  const worktreePath = join(cloneBase, 'fixture');
  const paths = buildRunPaths(worktreePath, runSlug);
  const runDirectory = paths.runRootAbs;
  await mkdir(paths.logsAbs, { recursive: true });
  saveCloneMeta(repository, 'takt/fixture', worktreePath);
  const taskRecord = {
    name: task!.taskName, status: 'running', worker_name: 'builtin', run_slug: runSlug, execution_id: 'local-execution',
    worktree: true, worktree_path: worktreePath, branch: 'takt/fixture',
    created_at: '2026-11-02T10:00:00Z', started_at: '2026-11-02T10:00:00Z', completed_at: null,
  };
  const taskFile = join(repository, '.takt', 'tasks.yaml');
  await writeFile(taskFile, stringify({ tasks: [taskRecord] }));
  const meta = new RunMetaManager(paths, 'internal-task-instruction', 'test-workflow', undefined, {
    startTime: '2026-11-02T10:00:00Z',
  });
  meta.updatePhase('build', 1, 1);
  const session = join(runDirectory, 'logs', 'session.jsonl');
  await writeFile(session, [
    { type: 'step_start', step: 'build', timestamp: '2026-11-02T10:00:00Z' },
    { type: 'phase_start', step: 'build', phase: 1, timestamp: '2026-11-02T10:00:01Z', instruction: 'internal-phase-instruction' },
  ].map((event) => JSON.stringify(event) + '\n').join(''));

  const { workers } = await json('workers');
  expect(workers).toEqual([
    { name: 'builtin', kind: 'builtin', status: 'ready', tasks: [
      { id: expect.any(String), managerId: conversationId(manager(repository)), name: task!.taskName, repository: 'project', status: 'running' },
    ] },
    { name: 'remote', kind: 'remote', status: 'disconnected', tasks: [] },
  ]);
  const selected = workers[0]!.tasks[0]!.id;
  const goal = await new GoalStore(repository).create(goalRecord());
  const enqueue = { name: 'Waiting for a worker', goal_id: goal.id, status: 'pending',
    created_at: taskRecord.created_at, started_at: null, completed_at: null };
  await writeFile(taskFile, stringify({ tasks: [{ ...taskRecord, goal_id: goal.id }, enqueue] }));
  const board = (await json('state?board=1')).inventory.goals.find(({ goalId }) => goalId === goal.id);
  expect(board?.activity).toMatchObject({ status: 'running', tasks: [
    { name: taskRecord.name, currentStep: 'build', run: { taskId: selected, workerName: 'builtin' } }, { name: enqueue.name },
  ] });
  expect(board?.activity && 'tasks' in board.activity ? board.activity.tasks[1]?.run : null).toBeUndefined();
  expect(await json(`log?task=${selected}`)).toEqual({
    status: 'available', run: { workflow: 'test-workflow', currentStep: 'build', phase: 1 },
    events: [
      { type: 'phase_start', step: 'build', phase: 1, timestamp: '2026-11-02T10:00:01Z', message: '' },
      { type: 'step_start', step: 'build', timestamp: '2026-11-02T10:00:00Z', message: '' },
    ],
  });

  await appendFile(session, [
    { type: 'phase_complete', step: 'build', phase: 1, status: 'done', content: '検証が完了しました。\nsk-\u001b[31mfixture-secret-key\u001b[0m' },
    { type: 'phase_complete', step: 'build', phase: 3, content: 'internal-judgment' },
    { type: 'phase_judge_stage', step: 'build', response: 'internal-judge-response' },
    { type: 'step_complete', step: 'build', status: 'error', content: 'Superseded output', error: 'コンパイルに失敗しました。' },
    { type: 'workflow_abort', reason: '実行が中止されました。' },
  ].map((event) => JSON.stringify(event) + '\n').join(''));
  await writeFile(join(runDirectory, 'logs', 'session-provider-events.jsonl'), JSON.stringify({
    type: 'step_complete', content: 'internal-provider-event',
  }) + '\n');
  const activity = await json(`log?task=${selected}`);
  expect(activity.events?.map(({ type, message }) => [type, message])).toEqual([
    ['workflow_abort', '実行が中止されました。'],
    ['step_complete', 'コンパイルに失敗しました。'],
    ['phase_complete', ''],
    ['phase_complete', '検証が完了しました。\n[REDACTED]'],
    ['phase_start', ''],
    ['step_start', ''],
  ]);
  expect(JSON.stringify(activity)).not.toMatch(/internal-|fixture-secret-key/u);

  const logs = join(runDirectory, 'logs');
  const realLogs = join(runDirectory, 'real-logs');
  await rename(logs, realLogs);
  await symlink(realLogs, logs, 'dir');
  expect((await json(`log?task=${selected}`)).status).toBe('incomplete');
  await rm(logs);
  await rename(realLogs, logs);

  await writeFile(taskFile, stringify({ tasks: [{ ...taskRecord, execution_id: 'new-local-execution' }] }));
  expect(await json(`log?task=${selected}`)).toEqual({ status: 'unavailable' });
  const newId = (await json('workers')).workers[0]!.tasks[0]!.id;
  await writeFile(taskFile, stringify({ tasks: [{ ...taskRecord, execution_id: 'new-local-execution', worktree_path: alternateRepository }] }));
  expect(await json(`log?task=${newId}`)).toEqual({ status: 'incomplete' });

  await writeFile(taskFile, 'tasks: [invalid');
  const partial = (await json('workers')).workers[0]!.tasks[0]!;
  expect(partial).toMatchObject({ status: 'incomplete' });
  expect(await json(`log?task=${partial.id}`)).toEqual({ status: 'incomplete' });

  dispatcher.release(task!);
  const unknown = (await json('workers')).workers[0]!;
  expect(unknown).toMatchObject({ tasks: [], historyIncomplete: true });
  expect(unknown.lastTask).toBeUndefined();
  expect(await json(`log?task=${selected}`)).toEqual({ status: 'unavailable' });

  const completedAt = '2026-11-02T10:05:00.000Z';
  await writeFile(taskFile, stringify({ tasks: [
    { ...taskRecord, name: 'older-task', status: 'failed', execution_id: 'older-execution', completed_at: '2026-11-02T10:01:00Z' },
    { ...taskRecord, status: 'completed', completed_at: completedAt },
  ] }));
  const idle = (await json('workers')).workers[0]!;
  expect(idle).toMatchObject({ tasks: [], lastTask: { name: task!.taskName, repository: 'project', status: 'completed', completedAt } });
  expect(idle.historyIncomplete).toBeUndefined();
  expect(idle.lastTask?.id).not.toBe(selected);
  const last = idle.lastTask!.id;
  expect(await json(`log?task=${last}`)).toMatchObject({ status: 'available',
    events: expect.arrayContaining([expect.objectContaining({ message: 'コンパイルに失敗しました。' })]) });

  await createWorkspace({ globalConfigDirectory: directory, name: 'New owner of completed task', repositoryDirectories: [repository] });
  expect(await json(`log?task=${last}`)).toEqual({ status: 'unavailable' });
  const currentOwner = (await json('workers')).workers[0]!;
  expect(currentOwner.lastTask?.id).toBeDefined();
  expect(currentOwner.lastTask?.id).not.toBe(last);
});

it('reads state-relative merge logs and the frozen workflow for the Local Worker task', async () => {
  await dispatcher.restore();
  const task = dispatcher.pull('builtin')!;
  const runSlug = 'merge-worker-run';
  const runsDirectory = join(repository, '.takt', 'runs');
  const paths = buildRunPathsFromRunsDirectory(runsDirectory, runSlug);
  const worktreePath = join(repository, '.takt', 'worktrees', 'merge-worker');
  await mkdir(worktreePath, { recursive: true });
  await mkdir(paths.logsAbs, { recursive: true });
  const startedAt = '2026-11-02T10:00:00Z';
  const completedAt = '2026-11-02T10:05:00.000Z';
  const before = 'token=first-fixture';
  const current = 'token=second-fixture';
  const meta = new RunMetaManager(paths, 'Merge instructions', 'merge-workflow', undefined, { startTime: startedAt });
  meta.updateStep(current, 1);
  await writeFile(join(paths.logsAbs, 'session.jsonl'), JSON.stringify({
    type: 'step_complete', content: 'Merge result',
  }) + '\n');
  const taskRecord = {
    name: task.taskName, status: 'running', worker_name: 'builtin', execution_id: 'merge-execution', run_slug: runSlug,
    worktree: true, worktree_path: worktreePath, merge_task: true,
    created_at: startedAt, started_at: startedAt, completed_at: null,
  };
  const taskFile = join(repository, '.takt', 'tasks.yaml');
  await writeFile(taskFile, stringify({ tasks: [taskRecord] }));

  const active = (await json('workers')).workers.find(({ name }) => name === 'builtin')!;
  const activeId = active.tasks[0]!.id;
  const expected = {
    status: 'available', run: { workflow: 'merge-workflow', currentStep: 'token=[REDACTED]' },
    events: [{ type: 'step_complete', message: 'Merge result' }],
  };
  expect(await json(`log?task=${activeId}`)).toEqual(expected);
  const diagram = `worker-workflow?task=${activeId}`;
  expect((await api(diagram)).status).toBe(404);

  publishWorkflowExecutionBundle(paths, prepareWorkflowExecutionBundle({
    rootWorkflow: { name: 'merge-workflow', initialStep: before, maxSteps: 4, steps: [
      { name: before, kind: 'agent', persona: 'prompt', personaDisplayName: 'sync', instruction: 'Internal instructions',
        rules: [{ condition: { kind: 'semantic', label: 'Ready' }, next: current }] },
      { name: current, kind: 'agent', persona: 'prompt', personaDisplayName: 'wait', instruction: 'Internal instructions',
        rules: [{ condition: { kind: 'semantic', label: 'CI passed' }, next: 'COMPLETE' }] },
    ] },
    workflowCallResolver: () => null,
    projectCwd: repository,
    lookupCwd: repository,
  }));
  const response = await api(diagram);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    name: 'merge-workflow', initialStep: 'step:0', currentStep: 1,
    steps: [
      { name: 'step:0', title: 'token=[REDACTED]', rules: [{ condition: 'Ready', next: 'step:1' }] },
      { name: 'step:1', title: 'token=[REDACTED]', rules: [{ condition: 'CI passed', next: 'COMPLETE' }] },
    ],
  });
  expect((await fetch(`${origin}/api/director/${diagram}`)).status).toBe(403);
  expect((await api(`worker-workflow?task=${'a'.repeat(64)}`)).status).toBe(404);

  const manifestHash = await readFile(paths.workflowBundleManifestHashAbs);
  await writeFile(paths.workflowBundleManifestHashAbs, '0'.repeat(64));
  expect((await api(diagram)).status).toBe(404);
  await writeFile(paths.workflowBundleManifestHashAbs, manifestHash);

  const firstStarted = deferred<ThreadWorker>();
  const secondStarted = deferred<ThreadWorker>();
  const client = new AbortController();
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  const mockTimeout = vi.spyOn(AbortSignal, 'timeout')
    .mockImplementation((milliseconds) => milliseconds === 30_000 ? deadline.signal : timeout(milliseconds));
  doubles.pauseWorkflowReader = firstStarted.resolve;
  const first = api(diagram, undefined, client.signal).catch((error: unknown) => error);
  try {
    const firstWorker = await firstStarted.promise;
    const firstExit = once(firstWorker, 'exit');
    expect(firstWorker.resourceLimits).toMatchObject({ maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 16 });
    doubles.pauseWorkflowReader = secondStarted.resolve;
    const second = api(diagram);
    const secondWorker = await secondStarted.promise;
    const secondExit = once(secondWorker, 'exit');
    doubles.pauseWorkflowReader = undefined;

    expect((await api('workers')).status).toBe(200);
    expect((await api(diagram)).status).toBe(503);
    client.abort();
    expect(await first).toMatchObject({ name: 'AbortError' });
    await firstExit;

    doubles.pauseWorkflowReader = (worker) => worker.postMessage('ERR_WORKER_OUT_OF_MEMORY');
    const failedDiagram = await api(diagram);
    expect(failedDiagram.status).toBe(404);
    expect(await failedDiagram.json()).toEqual({ error: 'このrunのWorkflow定義を取得できません。' });
    doubles.pauseWorkflowReader = undefined;
    expect((await api(diagram)).status).toBe(200);

    deadline.abort(new DOMException('Workflow read timed out', 'TimeoutError'));
    expect((await second).status).toBe(503);
    await secondExit;
    mockTimeout.mockRestore();
    expect((await api(diagram)).status).toBe(200);
  } finally {
    doubles.pauseWorkflowReader = undefined;
    client.abort();
    deadline.abort();
    mockTimeout.mockRestore();
  }

  const otherRun = buildRunPathsFromRunsDirectory(runsDirectory, 'unrelated-run');
  await mkdir(otherRun.logsAbs, { recursive: true });
  const linkedLogs = join(paths.runRootRel, 'linked-logs');
  await symlink(paths.logsAbs, join(paths.runRootAbs, 'linked-logs'), 'dir');
  const metadata = JSON.parse(await readFile(paths.metaAbs, 'utf8')) as Record<string, unknown>;
  for (const logsDirectory of [otherRun.logsRel, paths.logsAbs, linkedLogs]) {
    await writeFile(paths.metaAbs, JSON.stringify({ ...metadata, logsDirectory }));
    expect(await json(`log?task=${activeId}`)).toEqual({ status: 'incomplete' });
  }

  meta.projectTerminal({ status: 'completed', iterations: 1, endTime: completedAt });
  dispatcher.release(task);
  await writeFile(taskFile, stringify({ tasks: [{ ...taskRecord, status: 'completed', completed_at: completedAt }] }));
  const idle = (await json('workers')).workers.find(({ name }) => name === 'builtin')!;
  expect(idle.lastTask).toMatchObject({ name: task.taskName, status: 'completed', completedAt });
  expect(await json(`log?task=${idle.lastTask!.id}`)).toEqual(expected);
});

it('links the active remote Board run and reads Worker logs only for the recorded execution', async () => {
  const runSlug = 'remote-completed';
  const runDirectory = join(repository, '.takt', 'runs', runSlug);
  await mkdir(join(runDirectory, 'logs'), { recursive: true });
  await saveBoardRun(repository, runSlug, 'completed-remote-workflow');
  await writeFile(join(runDirectory, 'logs', 'session.jsonl'), JSON.stringify({
    type: 'step_complete', content: 'Remote work result',
  }) + '\n');
  const executionId = randomUUID();
  const taskName = 'remote task';
  const completedAt = '2026-11-02T10:00:00.000Z';
  const assignment = {
    projectId: repository, taskName, workerName: 'remote', workerId: 'remote', registrationGeneration: remoteGeneration,
    executionId, assignmentGeneration: 1, requestId: 'remote-request', originalSha: 'a'.repeat(40),
    origin: 'https://github.com/example/project', branch: 'takt/test', leaseExpiresAt: 1,
    lastAcknowledgedLogSequence: 0, controlSequence: 0, workLocation: executionId, retryReservation: false,
  };
  const task = {
    name: taskName, worker_name: 'remote', status: 'completed', execution_id: executionId, run_slug: runSlug,
    completed_at: completedAt, created_at: completedAt, started_at: completedAt, remote_assignment: assignment,
  };
  const taskFile = join(repository, '.takt', 'tasks.yaml');
  const goal = await new GoalStore(repository).create(goalRecord());
  const remoteWorker = { name: 'remote', kind: 'remote', status: 'connected', registrationGeneration: remoteGeneration } as const;
  const running = { ...task, goal_id: goal.id, status: 'running', completed_at: null,
    remote_assignment: { ...assignment, leaseExpiresAt: Date.now() + 3_600_000 } };
  const inspection = vi.spyOn(dispatcher, 'inspectWorkers').mockReturnValue({ workers: [remoteWorker],
    assignments: [{ projectId: repository, taskName, workerName: remoteWorker.name, registrationGeneration: remoteGeneration }] });
  try {
    await writeFile(taskFile, stringify({ tasks: [running] }));
    const { workers } = await json('workers');
    const workerTask = workers[0]?.tasks[0];
    expect(workerTask).toMatchObject({ name: taskName, status: 'running' });
    const board = (await json('state?board=1')).inventory.goals.find(({ goalId }) => goalId === goal.id);
    expect(board?.activity).toMatchObject({ status: 'running', tasks: [{ name: taskName, run: { taskId: workerTask?.id, workerName: 'remote' } }] });
    expect(await json(`log?task=${workerTask?.id}`)).toMatchObject({ status: 'available',
      events: [{ type: 'step_complete', message: 'Remote work result' }],
    });
    await writeFile(taskFile, stringify({ tasks: [{ ...running, remote_assignment: { ...assignment, leaseExpiresAt: 1 } }] }));
    const expired = (await json('state?board=1')).inventory.goals.find(({ goalId }) => goalId === goal.id)?.activity;
    expect(expired).toEqual({ status: 'unavailable' });
    expect(await json(`log?task=${workerTask?.id}`)).toEqual({ status: 'unavailable' });
  } finally { inspection.mockRestore(); }
  await writeFile(taskFile, stringify({ tasks: [task] }));
  const current = (await json('workers')).workers.find(({ name }) => name === 'remote')!;
  expect(current.lastTask).toMatchObject({ name: taskName, completedAt, repository: 'project' });
  expect(await json(`log?task=${current.lastTask!.id}`)).toMatchObject({
    status: 'available', events: [{ type: 'step_complete', message: 'Remote work result' }],
  });

  remoteGeneration = randomUUID();
  expect((await json('workers')).workers.find(({ name }) => name === 'remote')?.lastTask).toBeUndefined();
  expect(await json(`log?task=${current.lastTask!.id}`)).toEqual({ status: 'unavailable' });
});
