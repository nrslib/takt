import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { Client } from './helpers/conversation-ipc-client.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { readDaemonOwner, isDaemonOwnerRunning } from '../infra/daemon/owner.js';
import { readDaemonIpcState } from '../infra/daemon/ipcEndpoint.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import { writeLegacyConversation, conversationRecord } from './helpers/conversation-fixtures.js';
import { captureOwnedProcess, terminateOwnedProcess } from './helpers/owned-process.js';
import { expectDaemonSurvivesIdle, managerDaemonFixture, submitManagerText, waitForManager, type ManagerTuiProcess } from './helpers/manager-daemon-tui.js';
import { concurrentTuiFixture } from './helpers/concurrent-tui-ipc.js';
import { getLabel } from '../shared/i18n/index.js';
import { GoalStore } from '../infra/goals/store.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { goalRecord } from './helpers/goal-fixtures.js';
import { StandaloneInquiryStore } from '../infra/goals/standalone-inquiries.js';
import { createHash, randomUUID } from 'node:crypto';
import { conversationId } from '../infra/conversations/identity.js';
import { ConversationImageStore } from '../infra/conversations/imageAttachments.js';
import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { removeManagerRepository } from '../features/manager/workspaceOperations.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { TaskStore } from '../infra/task/store.js';
import { ConversationIpcClient } from '../features/manager/conversationIpcClient.js';
import { createSessionImageAttachmentStore } from '../features/interactive/imageAttachments.js';
import { TAKT_MANAGER_MCP_SERVER_NAME } from '../features/manager/managerMcp.js';
import { readImageSaveDiagnostics, writeImageSaveProbe } from './helpers/image-save-diagnostics.js';

const lifecycle = await import(pathToFileURL(join(process.cwd(), 'dist/features/daemon/lifecycle.js')).href) as typeof import('../features/daemon/lifecycle.js');

it.each(['quiet', 'metadata', 'task-metadata', 'copy', 'read', 'retry', 'copy-error', 'log-error'] as const)(
  'reports image task publication from the real Manager turn child (%s)', async (probe) => {
    const fixture = managerDaemonFixture('en', []);
    const assignment = { kind: 'repository' as const, repositoryDirectory: fixture.repository };
    const id = conversationId(assignment);
    const images = new ConversationImageStore(fixture.repository, id);
    const client = new ConversationIpcClient(assignment, { provider: 'mock' }, {
      reconnect: false, globalConfigDirectory: fixture.directory,
      connectDaemon: (configDirectory) => lifecycle.ensureDaemon({ retainConnection: true, configDirectory }),
    });
    const temporary = createSessionImageAttachmentStore(fixture.repository);
    let unlock: (() => Promise<void>) | undefined;
    try {
      await registerProject({ globalConfigDirectory: fixture.directory, projectDirectory: fixture.repository, command: 'manager', managerUsed: true });
      const goal = await new GoalStore(fixture.repository).create(goalRecord());
      execFileSync('git', ['update-ref', `refs/heads/${goal.branch}`, 'HEAD'], { cwd: fixture.repository, stdio: 'pipe' });
      mkdirSync(join(fixture.repository, '.takt', 'workflows'), { recursive: true });
      writeFileSync(join(fixture.repository, '.takt', 'config.yaml'),
        'provider: mock\nmanager:\n  auto_run: false\n  workflows: [inspect-image]\nbranch_name_strategy: romaji\n');
      writeFileSync(join(fixture.repository, '.takt', 'workflows', 'inspect-image.yaml'),
        'name: inspect-image\ninitial_step: inspect\nsteps:\n  - name: inspect\n    persona: coder\n    instruction: "{task}"\n    rules:\n      - condition: "when(true)"\n        next: COMPLETE\n');
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('private test image')]);
      const expectedImage = images.path('image-1.png');
      const preload = writeImageSaveProbe(fixture.directory, 'daemon-turn', probe, expectedImage);
      appendFileSync(join(fixture.directory, 'observe.mjs'), `\nimport ${JSON.stringify(preload)};\n`);
      writeFileSync(join(fixture.directory, 'scenario.json'), JSON.stringify([{
        persona: 'manager', content: '', structured_output: { message: 'Registered image task', summary: null },
        mcp_tool_calls: [{ server: TAKT_MANAGER_MCP_SERVER_NAME, tool: 'takt_enqueue_goal_task', arguments: {
          cwd: fixture.repository, goalId: goal.id, purpose: 'Inspect screenshot', workflow: 'inspect-image',
          task: `Inspect private task body \`${expectedImage}\``,
        } }],
      }]));
      await fixture.startDaemon(true);
      await client.connect();
      const source = await temporary.saveImage(png, 'image/png');
      const image = await client.prepareImage(source.tempPath);
      expect(image.path).toBe(expectedImage);
      const admission = await client.submit({ kind: 'message', text: `Inspect ${image.placeholder}`, imageAttachmentIds: [image.id] });
      if (admission.kind !== 'accepted') throw new Error(`Image message was not accepted (${admission.kind})`);
      if (probe === 'retry') unlock = await new FileAsyncLock().acquire(join(images.directory, '.lock'), {
        signal: new AbortController().signal, timeoutMs: 5_000,
      });
      fixture.release();
      if (unlock !== undefined) {
        await vi.waitFor(() => expect(readImageSaveDiagnostics(fixture.directory)).toEqual([
          expect.stringMatching(/attempt=1 outcome=retry lockWaitMs=30000 writeMs=0$/u),
        ]), { timeout: 15_000 });
        await unlock();
        unlock = undefined;
      }
      const events = new FileEventStore(fixture.directory);
      await vi.waitFor(async () => expect((await events.readTurns(id)).find(({ operationId }) =>
        operationId === admission.operationId)?.outcome).toMatchObject({
        kind: 'completed', result: { kind: probe === 'copy-error' ? 'error' : 'reply' },
      }),
      { timeout: 15_000 });
      const tasks = new TaskStore(fixture.repository).read().tasks;
      const references = (await images.read()).workflows ?? [];
      if (probe === 'copy-error') {
        expect(tasks).toEqual([]);
        expect(references).toEqual([]);
        const taskDirectory = join(fixture.repository, '.takt', 'tasks');
        expect(existsSync(taskDirectory) ? readdirSync(taskDirectory) : []).toEqual([]);
      } else {
        expect(tasks).toHaveLength(1);
        expect(references).toHaveLength(1);
        expect(references[0]?.imageIds).toEqual([image.id]);
        expect(readFileSync(join(fixture.repository, tasks[0]!.task_dir!, 'attachments', 'image-1.png'))).toEqual(png);
        expect((await new GoalStore(fixture.repository).get(goal.id)).workLog).toHaveLength(1);
      }
      client.close();
      expect((await fixture.runCli(['daemon', 'stop'])).code).toBe(0);
      const messages = readImageSaveDiagnostics(fixture.directory);
      if (probe === 'retry') {
        expect(messages).toEqual([
          expect.stringMatching(/attempt=1 outcome=retry lockWaitMs=30000 writeMs=0$/u),
          expect.stringMatching(/attempt=2 outcome=saved lockWaitMs=0 writeMs=0$/u),
        ]);
      } else if (probe === 'quiet' || probe === 'read' || probe === 'log-error') {
        expect(messages).toEqual([]);
        if (probe === 'log-error') expect(existsSync(join(fixture.directory, 'image-save-log-failed'))).toBe(true);
      } else {
        const outcome = probe === 'copy-error' ? 'failed' : 'saved';
        expect(messages).toEqual([expect.stringMatching(new RegExp(`attempt=1 outcome=${outcome} lockWaitMs=0 writeMs=6000$`, 'u'))]);
      }
      for (const message of messages) {
        expect(message).not.toContain('private test image');
        expect(message).not.toContain('private task body');
        expect(message).not.toContain(fixture.repository);
      }
    } finally {
      await unlock?.();
      client.close();
      await fixture.cleanup();
      temporary.cleanup();
    }
  }, 60_000);

it('reuses the same resident daemon for a conversation after idle startup and keeps it alive after TUI exit', async () => {
  const fixture = managerDaemonFixture('en', ['Resident conversation completed']);
  fixture.release();
  try {
    const owner = await fixture.startDaemon(true);
    await expectDaemonSurvivesIdle(fixture.directory, owner);
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, 'Discuss your goal');
    expect(await readDaemonOwner(fixture.directory)).toEqual(owner);
    await submitManagerText(tui, 'Talk to the waiting resident daemon');
    await waitForManager(tui, 'Resident conversation completed');
    await vi.waitFor(async () => expect(await fixture.state()).toMatchObject({ proposals: [], running: null, turn: null }), { timeout: 30000 });
    expect(fixture.readObservations()).toContainEqual(expect.objectContaining({ event: 'provider_complete', agent: 'manager' }));

    await tui.exit();

    await expectDaemonSurvivesIdle(fixture.directory, owner);
    expect((await readDaemonIpcState(fixture.directory))?.owner).toEqual(owner);
  } finally { await fixture.cleanup(); }
});

it('automatically stops the daemon started by manager after a completed conversation and TUI exit', async () => {
  const fixture = managerDaemonFixture('en', ['Ordinary conversation completed']);
  fixture.release();
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, 'Discuss your goal');
    const owner = (await readDaemonOwner(fixture.directory))!;
    expect(owner).toBeDefined();
    await submitManagerText(tui, 'Complete this ordinary conversation');
    await waitForManager(tui, 'Ordinary conversation completed');
    await vi.waitFor(async () => expect(await fixture.state()).toMatchObject({ proposals: [], running: null, turn: null }), { timeout: 30000 });

    await tui.exit();

    await vi.waitFor(async () => {
      expect(await isDaemonOwnerRunning(owner, { signal: new AbortController().signal, timeoutMs: 5000 })).toBe(false);
      expect(await readDaemonOwner(fixture.directory)).toBeUndefined();
      expect(await readDaemonIpcState(fixture.directory)).toBeUndefined();
    }, { timeout: 10000 });
  } finally { await fixture.cleanup(); }
});

async function waitForQueuedMessage(tui: ManagerTuiProcess, message: string): Promise<void> {
  const heading = getLabel('tui.ui.queuedCount', 'en', { count: '1' });
  await vi.waitFor(async () => {
    const rows = stripVTControlCharacters(await tui.frame()).split('\n').map((row) => row.trim());
    const headingRow = rows.indexOf(heading);
    expect(headingRow).toBeGreaterThan(-1);
    expect(rows[headingRow + 1]).toBe(`❯ ${message}`);
  }, { timeout: 30000 });
}

async function waitForWaitingCount(tui: ManagerTuiProcess): Promise<void> {
  const status = getLabel('manager.conversation.waiting', 'en', { count: '1' });
  await vi.waitFor(async () => expect(stripVTControlCharacters(await tui.frame())).toContain(status), { timeout: 30000 });
}

async function waitForManagerNormalized(tui: ManagerTuiProcess, text: string): Promise<void> {
  await vi.waitFor(async () => expect((await tui.frame()).replace(/\s+/gu, ' ')).toContain(text), { timeout: 30000 });
}

function addRemoteTrackingMain(repository: string): void {
  const commit = execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: repository, encoding: 'utf8', stdio: 'pipe' }).trim();
  execFileSync('git', ['update-ref', 'refs/remotes/origin/main', commit], { cwd: repository, stdio: 'pipe' });
  expect(execFileSync('git', ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'],
    { cwd: repository, encoding: 'utf8', stdio: 'pipe' }).trim()).toBe(commit);
  expect(execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/heads/origin/main'],
    { cwd: repository, encoding: 'utf8', stdio: 'pipe' }).trim()).toBe('');
}

it('keeps make-goal instructions hidden on both connected manager screens', async () => {
  const fixture = concurrentTuiFixture('manager');
  try {
    const first = await fixture.start(); const second = await fixture.start();
    await first.ready(); await second.ready();
    await first.submit('/make-goal');
    await vi.waitFor(() => expect(fixture.readObservations()).toContainEqual(expect.objectContaining({
      event: 'provider_start', agent: 'manager',
    })), { timeout: 10000 });
    const assertHidden = async (): Promise<void> => {
      for (const client of [first, second]) {
        const screen = await client.inspect();
        for (const frame of screen.frames) {
          const body = stripVTControlCharacters(frame).replace(/[│\s]+/gu, '').toLowerCase();
          for (const instruction of getLabel('manager.goSummaryRequest', 'en').split(/[\n。.!?]+/u).filter((line) => line.trim().length > 20)) {
            expect(body).not.toContain(instruction.replace(/\s+/gu, '').toLowerCase());
          }
        }
      }
    };
    await assertHidden();
    fixture.release();
    await vi.waitFor(async () => {
      for (const client of [first, second]) expect((await client.inspect()).frame).toContain(fixture.reply);
    }, { timeout: 10000 });
    await assertHidden();
  } finally { await fixture.cleanup(); }
});

async function expectCompletedFrames(tui: ManagerTuiProcess, expected: readonly string[]) {
  const samples = await tui.observeFrames();
  expect(samples).toHaveLength(30);
  const failures = samples.flatMap((sample, index) => {
    const screen = stripVTControlCharacters(sample.frame).replace(/\s+/gu, '');
    const readingVisible = screen.includes('会話の情報を読み出しています。');
    const missing = expected.filter((text) => !screen.includes(text.replace(/\s+/gu, '')));
    return sample.readStatus !== 'complete' || readingVisible || missing.length > 0
      ? [{ index, readStatus: sample.readStatus, readingVisible, missing }] : [];
  });
  expect(failures).toEqual([]);
}

it('executes provider calls in a conversation child and saves its result in the daemon after TUI input', async () => {
  const fixture = managerDaemonFixture('en');
  fixture.release();
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, 'Discuss your goal');
    await submitManagerText(tui, 'Prepare a CSV export');
    const owner = (await readDaemonOwner(fixture.directory))!;
    expect(owner).toBeDefined();
    await vi.waitFor(() => expect(fixture.readObservations()).toContainEqual(expect.objectContaining({
      event: 'provider_complete', agent: 'manager', pid: expect.any(Number),
    })), { timeout: 10000 });
    await waitForManager(tui, 'The daemon completed this request.');
    expect(await tui.frame()).not.toContain(fixture.summary.objective);
    const calls = fixture.readObservations().filter(({ event }) => event === 'provider_start');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter(({ pid }) => pid === tui.child.pid)).toEqual([]);
    expect(calls.every(({ pid }) => pid !== owner.pid && pid !== tui.child.pid)).toBe(true);
    expect(calls.filter(({ agent }) => agent === 'manager')).toHaveLength(1);
    expect(calls.filter(({ agent }) => agent === 'director')).toEqual([]);
    await vi.waitFor(async () => expect((await fixture.state())).toMatchObject({ proposals: [], running: null }), { timeout: 30000 });
    const writes = fixture.readObservations().filter(({ event }) => event === 'write');
    expect(writes.some(({ pid, running }) => pid === owner.pid && !running)).toBe(true);
    expect(writes.filter(({ pid }) => pid === tui.child.pid)).toEqual([]);
    expect(fixture.readObservations().filter(({ event, pid }) => event === 'provider_start' && pid === tui.child.pid)).toEqual([]);
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

it('keeps queued image associations, bytes and numbering through TUI detach and a real daemon restart without replay', async () => {
  const fixture = managerDaemonFixture('en', ['Image turn completed', 'Image turn completed', 'Image turn completed']);
  const png = (number: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`image-${number}`)]);
  const id = conversationId({ kind: 'repository', repositoryDirectory: fixture.repository });
  const images = new ConversationImageStore(fixture.repository, id);
  const paste = async (tui: ManagerTuiProcess, number: number) => {
    tui.key(`Message ${number} `);
    tui.key('\x1b]');
    const payload = `1337;File=inline=1:${png(number).toString('base64')}\x07`;
    tui.key(payload.slice(0, 25)); tui.key(payload.slice(25));
    await waitForManager(tui, `Message ${number} [Image #${number}]`);
    tui.key('\r');
    await vi.waitFor(() => expect(fixture.readObservations().filter(({ event, kind }) => event === 'submit_result' && kind === 'accepted')).toHaveLength(number), { timeout: 30000 });
  };
  try {
    const first = await fixture.start(fixture.repository, undefined); await first.ready();
    await paste(first, 1);
    await vi.waitFor(() => expect(fixture.readObservations().filter(({ event }) => event === 'provider_start')).toHaveLength(1), { timeout: 30000 });
    await paste(first, 2); await paste(first, 3);
    const saved = (await images.read()).images;
    expect(saved).toHaveLength(3);
    const expected = saved.map((image, index) => ({ id: image.id, path: images.path(image.fileName),
      digest: createHash('sha256').update(png(index + 1)).digest('hex') }));
    await first.exit();
    for (const [index, image] of expected.entries()) expect(readFileSync(image.path)).toEqual(png(index + 1));
    const owner = (await readDaemonOwner(fixture.directory))!;
    await lifecycle.stopDaemon();
    fixture.release();
    const second = await fixture.start(fixture.repository, undefined); await second.ready();
    expect((await readDaemonOwner(fixture.directory))!.pid).not.toBe(owner.pid);
    await vi.waitFor(() => expect(fixture.readObservations().filter(({ event, agent }) => event === 'provider_complete' && agent === 'manager')).toHaveLength(2), { timeout: 30000 });
    expect(fixture.readObservations().filter(({ event, agent }) => event === 'provider_start' && agent === 'manager').map(({ images }) => images))
      .toEqual([[expected[0]], [expected[1], expected[0]], [expected[2]]]);
    for (const [index, image] of expected.entries()) expect(readFileSync(image.path)).toEqual(png(index + 1));
    await paste(second, 4);
    await vi.waitFor(() => expect(fixture.readObservations().filter(({ event, agent }) => event === 'provider_complete' && agent === 'manager')).toHaveLength(3), { timeout: 30000 });
    const fourth = (await images.read()).images[3]!;
    expect(fourth.placeholder).toBe('[Image #4]');
    expect(fixture.readObservations().filter(({ event }) => event === 'provider_start').at(-1)?.images).toEqual([
      { id: fourth.id, path: images.path(fourth.fileName), digest: createHash('sha256').update(png(4)).digest('hex') },
    ]);
    await second.exit();
    const third = await fixture.start(fixture.repository, undefined); await third.ready(null);
    expect(fixture.readObservations().filter(({ event }) => event === 'provider_start')).toHaveLength(4);
    await third.exit();
  } finally { await fixture.cleanup(); }
});

it('delivers a queued workspace image from the same private path after removing its first repository and restarting the daemon', async () => {
  const fixture = managerDaemonFixture('en', ['Workspace image completed', 'Later text completed']);
  const secondRepository = fixture.createRepository(join(fixture.directory, 'second-repository'));
  const workspace = await createWorkspace({ globalConfigDirectory: fixture.directory, name: 'Image workspace',
    repositoryDirectories: [fixture.repository, secondRepository] });
  const assignment = { kind: 'workspace' as const, workspaceId: workspace.id };
  const id = conversationId(assignment);
  const images = new ConversationImageStore(join(fixture.directory, 'workspaces', workspace.id), id);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const calls = () => fixture.readObservations().filter(({ event, agent }) => event === 'provider_start' && agent === 'manager');
  try {
    const first = await fixture.start(fixture.repository, undefined); await first.ready(null);
    await submitManagerText(first, 'Keep this turn running');
    await vi.waitFor(() => expect(calls()).toHaveLength(1), { timeout: 30000 });
    first.key(`Queued inspection \x1b]1337;File=inline=1:${png.toString('base64')}\x07`);
    await waitForManager(first, 'Queued inspection [Image #1]'); first.key('\r');
    await vi.waitFor(() => expect(fixture.readObservations().filter(({ event, kind }) => event === 'submit_result' && kind === 'accepted')).toHaveLength(2), { timeout: 30000 });
    const saved = (await images.read()).images;
    expect(saved).toHaveLength(1);
    const image = saved[0]!;
    const expected = { id: image.id, path: images.path(image.fileName), digest: createHash('sha256').update(png).digest('hex') };
    const queued = [];
    for await (const entry of (await new FileEventStore(fixture.directory).restore()).pending) {
      if (entry.state === 'queued' && entry.event.conversationId === id) queued.push(entry.event.event);
    }
    expect(queued).toEqual([{ kind: 'human_command', command: { kind: 'message', text: 'Queued inspection [Image #1]', imageAttachmentIds: [image.id] },
      speaker: expect.any(Object), agentOverrides: { provider: 'mock' } }]);
    first.key(`\x1b]1337;File=inline=1:${png.toString('base64')}\x07`);
    await waitForManager(first, '[Image #2]');
    const unused = (await images.read()).images[1]!;
    const updated = await removeManagerRepository({ ...assignment, name: workspace.name, repositoryDirectories: workspace.repositoryDirectories }, fixture.repository, fixture.directory);
    expect(updated.repositoryDirectories).toEqual([secondRepository]);
    await first.exit();
    await vi.waitFor(() => expect(() => readFileSync(images.path(unused.fileName))).toThrow(), { timeout: 10000 });
    expect((await images.read()).images).toEqual(saved);
    expect(readFileSync(expected.path)).toEqual(png);
    const owner = (await readDaemonOwner(fixture.directory))!;
    await lifecycle.stopDaemon(); fixture.release();
    const second = await fixture.start(secondRepository, undefined); await second.ready();
    expect((await readDaemonOwner(fixture.directory))!.pid).not.toBe(owner.pid);
    await waitForManager(second, 'Workspace image completed');
    await second.ready(null);
    expect(calls().map(({ images }) => images)).toEqual([[], [expected]]);
    expect((await images.read()).images).toEqual(saved);
    expect(readFileSync(expected.path)).toEqual(png);
    await submitManagerText(second, 'Unrelated text');
    await waitForManager(second, 'Later text completed'); await second.ready(null);
    expect(calls().map(({ images }) => images)).toEqual([[], [expected], []]);
    await second.exit();
  } finally { fixture.release(); await fixture.cleanup(); }
});

it('restores an interrupted image turn after daemon restart and clears its references before later messages', async () => {
  const fixture = managerDaemonFixture('en', ['Resumed image completed', 'Later text completed']);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const id = conversationId({ kind: 'repository', repositoryDirectory: fixture.repository });
  const images = new ConversationImageStore(fixture.repository, id);
  const calls = () => fixture.readObservations().filter(({ event, agent }) => event === 'provider_start' && agent === 'manager');
  try {
    const first = await fixture.start(fixture.repository, undefined); await first.ready(null);
    first.key(`Inspect \x1b]1337;File=inline=1:${png.toString('base64')}\x07`);
    await waitForManager(first, 'Inspect [Image #1]');
    first.key('\r');
    await vi.waitFor(() => expect(calls()).toHaveLength(1), { timeout: 30000 });
    const image = (await images.read()).images[0]!;
    const expected = { id: image.id, path: images.path(image.fileName), digest: createHash('sha256').update(png).digest('hex') };
    expect(calls()[0]!.images).toEqual([expected]);
    const operationId = (await fixture.state())!.turn!.operationId;
    await first.ready(operationId);
    first.key('\x1b[27u');
    await vi.waitFor(async () => expect(await fixture.state()).toMatchObject({ turn: null, running: null,
      interruptedMessage: 'Inspect [Image #1]', interruptedImageAttachmentIds: [image.id] }), { timeout: 30000 });
    expect(fixture.readObservations().filter(({ event }) => event === 'provider_complete')).toEqual([]);
    await first.exit();
    const owner = (await readDaemonOwner(fixture.directory))!;
    await lifecycle.stopDaemon();
    expect((await new ConversationStateStore(fixture.directory).read(id))?.record).toMatchObject({
      interruptedMessage: 'Inspect [Image #1]', interruptedImageAttachmentIds: [image.id],
    });
    expect(readFileSync(expected.path)).toEqual(png);

    const second = await fixture.start(fixture.repository, undefined); await second.ready(null);
    expect((await readDaemonOwner(fixture.directory))!.pid).not.toBe(owner.pid);
    expect(await fixture.state()).toMatchObject({ interruptedMessage: 'Inspect [Image #1]', interruptedImageAttachmentIds: [image.id] });
    expect(calls()).toHaveLength(1);
    fixture.release();
    await submitManagerText(second, 'Continue the interrupted inspection');
    await waitForManager(second, 'Resumed image completed');
    await vi.waitFor(async () => expect(await fixture.state()).toMatchObject({ turn: null, running: null,
      interruptedMessage: null, interruptedImageAttachmentIds: [] }), { timeout: 30000 });
    expect(calls().map(({ images }) => images)).toEqual([[expected], [expected]]);
    expect((await new ConversationStateStore(fixture.directory).read(id))?.record).toMatchObject({
      interruptedMessage: null, interruptedImageAttachmentIds: [],
    });

    await submitManagerText(second, 'An unrelated text-only request');
    await waitForManager(second, 'Later text completed');
    await vi.waitFor(async () => expect((await fixture.state())?.turn).toBeNull(), { timeout: 30000 });
    expect(calls().map(({ images }) => images)).toEqual([[expected], [expected], []]);
    expect(readFileSync(expected.path)).toEqual(png);
    await second.exit();
  } finally { fixture.release(); await fixture.cleanup(); }
});

it.each(['ja', 'en'] as const)('delivers descriptions and ordered text from the real turn child without replaying or saving text (%s)', async (lang) => {
  const fixture = managerDaemonFixture(lang, ['Activity completed'], true);
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await tui.ready();
    await submitManagerText(tui, 'Show current activity');
    await waitForManager(tui, getLabel('tui.ui.extendedThinking', lang));
    fixture.useTool();
    await waitForManager(tui, '見回りの予定のコードを読む');
    const beforeReconnect = await tui.frame();
    expect(beforeReconnect).toContain('コードを読んでいるところです。');
    expect(beforeReconnect.indexOf('コードを読んでいるところです。')).toBeLessThan(beforeReconnect.indexOf('見回りの予定のコードを読む'));
    expect(await tui.frame()).not.toContain('private-reasoning-marker');
    await tui.exit();
    const reconnected = await fixture.start(fixture.repository, undefined);
    await waitForManager(reconnected, '見回りの予定のコードを読む');
    const during = await reconnected.frame();
    expect(during).not.toContain('private-reasoning-marker');
    expect(during).not.toContain('コードを読んでいるところです。');
    expect(during.split('\n').find((row) => row.includes('見回りの予定のコードを読む'))).toMatch(/\b\d+(?:m\d{2})?s\b/u);
    const owner = (await readDaemonOwner(fixture.directory))!;
    const calls = fixture.readObservations().filter(({ event, agent }) => event === 'provider_start' && agent === 'manager');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.pid).not.toBe(owner.pid);
    expect(calls[0]!.pid).not.toBe(tui.child.pid);
    fixture.release();
    await waitForManager(reconnected, 'Activity completed');
    await vi.waitFor(async () => expect((await fixture.state())?.turn).toBeNull(), { timeout: 10000 });
    const frame = await reconnected.frame();
    expect(frame).not.toContain('見回りの予定のコードを読む');
    expect(frame).not.toContain('調べがつきました。');
    expect(frame.split('Activity completed')).toHaveLength(2);
    expect(frame).not.toContain(getLabel('tui.ui.extendedThinking', lang));
    expect(frame).not.toContain('private-reasoning-marker');
    const saved = JSON.stringify(await fixture.state());
    for (const transient of ['コードを読んでいるところです。', '調べがつきました。', 'private-reasoning-marker']) expect(saved).not.toContain(transient);
    await reconnected.exit();
  } finally { fixture.release(); await fixture.cleanup(); }
});

it('restores a tool completed while the TUI process was closed exactly once without restarting the provider', async () => {
  const fixture = managerDaemonFixture('en', ['Detached tool completed'], true);
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await tui.ready();
    await submitManagerText(tui, 'Keep the tool running after close');
    await waitForManager(tui, getLabel('tui.ui.extendedThinking', 'en'));
    fixture.useTool();
    await waitForManager(tui, '見回りの予定のコードを読む');
    const before = (await fixture.state())!;
    expect(before.turn).not.toBeNull();
    const owner = (await readDaemonOwner(fixture.directory))!;
    const calls = () => fixture.readObservations().filter(({ event, agent }) => event === 'provider_start' && agent === 'manager');
    expect(calls()).toHaveLength(1);
    const workerPid = calls()[0]!.pid;
    expect(workerPid).not.toBe(tui.child.pid);
    expect(workerPid).not.toBe(owner.pid);
    await tui.exit();
    expect(tui.child.exitCode).toBe(0);
    expect((await fixture.state())?.turn).toEqual(before.turn);
    expect(await isDaemonOwnerRunning(owner, { signal: AbortSignal.timeout(5000), timeoutMs: 5000 })).toBe(true);
    fixture.release();
    await vi.waitFor(async () => expect((await fixture.state())?.turn).toBeNull(), { timeout: 30000 });
    expect(fixture.readObservations().filter(({ event, agent }) => event === 'provider_complete' && agent === 'manager'))
      .toEqual([expect.objectContaining({ pid: workerPid })]);

    const reconnected = await fixture.start(fixture.repository, undefined);
    await reconnected.ready(null);
    await waitForManager(reconnected, 'private-result-marker');
    const checkHistory = (value: string): void => {
      const frame = stripVTControlCharacters(value);
      expect(frame.split('private-result-marker')).toHaveLength(2);
      const toolRows = frame.split('\n').filter((row) => row.includes('private-input-marker'));
      expect(toolRows).toHaveLength(1);
      expect(toolRows[0]!.trim()).toMatch(/^◆ Bash Ran private-input-marker ✓ (?:\d+ ms|\d+\.\d s)$/u);
      expect(frame).not.toContain('private-reasoning-marker');
      expect(frame).not.toContain('コードを読んでいるところです。');
      expect(frame).not.toContain('調べがつきました。');
    };
    checkHistory(await reconnected.frame());
    const snapshotsBefore = fixture.readObservations().filter(({ event, method, pid }) =>
      event === 'request' && method === 'snapshot' && pid === reconnected.child.pid).length;
    await vi.waitFor(() => expect(fixture.readObservations().filter(({ event, method, pid }) =>
      event === 'request' && method === 'snapshot' && pid === reconnected.child.pid).length)
      .toBeGreaterThanOrEqual(snapshotsBefore + 2), { timeout: 10000 });
    checkHistory(await reconnected.frame());
    expect(calls()).toHaveLength(1);
    const opens = fixture.readObservations().filter(({ event, method }) => event === 'request' && method === 'open');
    for (const screen of [tui, reconnected]) {
      expect(opens.filter(({ pid }) => pid === screen.child.pid).map(({ conversationId }) => conversationId)).toEqual([before.id]);
    }
    expect(fixture.readObservations().filter(({ event, command }) => event === 'request' && command === 'abort_turn')).toEqual([]);
    await reconnected.exit();
  } finally { fixture.release(); await fixture.cleanup(); }
});

it('finishes an accepted turn after Ctrl+C has exited the TUI process', async () => {
  const fixture = managerDaemonFixture('en');
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, 'Discuss your goal');
    await submitManagerText(tui, 'Continue after I close this screen');
    await vi.waitFor(async () => expect((await fixture.state())?.turn).toMatchObject({ operationId: expect.any(String) }), { timeout: 30000 });
    const owner = (await readDaemonOwner(fixture.directory))!;
    await vi.waitFor(() => expect(fixture.readObservations()).toContainEqual(expect.objectContaining({ event: 'provider_start', agent: 'manager', pid: expect.any(Number) })), { timeout: 30000 });
    await tui.exit();
    expect((await fixture.state())?.turn).toMatchObject({ operationId: expect.any(String) });
    fixture.release();
    await vi.waitFor(async () => expect((await fixture.state())).toMatchObject({ proposals: [], turn: null }), { timeout: 30000 });
    expect(fixture.readObservations()).toContainEqual(expect.objectContaining({ event: 'provider_complete', agent: 'manager', pid: expect.any(Number) }));
  } finally { await fixture.cleanup(); }
});

it('reopens the same conversation and approves its restored summary after confirming the Issue choice', async () => {
  const fixture = managerDaemonFixture('en');
  fixture.release();
  try {
    const first = await fixture.start(fixture.repository, undefined);
    await waitForManager(first, 'Discuss your goal');
    await submitManagerText(first, '/make-goal');
    await waitForManager(first, fixture.summary.objective);
    await vi.waitFor(async () => expect(((await fixture.state())?.proposals[0] ?? null)?.summary).toEqual(fixture.summary), { timeout: 30000 });
    const saved = (await fixture.state())!;
    await first.exit();
    const second = await fixture.start(fixture.repository, undefined);
    await waitForManager(second, fixture.summary.objective);
    const opens = fixture.readObservations().filter(({ event, method }) => event === 'request' && method === 'open');
    expect(opens.filter(({ pid }) => pid === first.child.pid).map(({ conversationId }) => conversationId)).toEqual([saved.id]);
    expect(opens.filter(({ pid }) => pid === second.child.pid).map(({ conversationId }) => conversationId)).toEqual([saved.id]);
    await second.approveSummary((saved.proposals[0] ?? null)!.revision);
    await vi.waitFor(async () => expect(((await fixture.state())?.approvals[0] ?? null)?.state).toBe('registered'), { timeout: 30000 });
    const receipt = ((await fixture.state())!.approvals[0] ?? null)!;
    if (!('goalId' in receipt)) throw new Error('Expected a manager registration receipt');
    expect(receipt.revision).toBe((saved.proposals[0] ?? null)!.revision);
    expect((await new GoalStore(fixture.repository).get(receipt.goalId)).objective).toBe(fixture.summary.objective);
    expect(fixture.readObservations()).toContainEqual(expect.objectContaining({ event: 'request', pid: second.child.pid,
      command: 'approve_summary', revision: (saved.proposals[0] ?? null)!.revision }));
    await second.exit();
  } finally { await fixture.cleanup(); }
});

it('rejects an invalid branch proposal without saving it, then accepts a message and /make-goal', async () => {
  const fixture = managerDaemonFixture('en');
  const saved = conversationRecord(fixture.repository);
  addRemoteTrackingMain(fixture.repository);
  fixture.setResponses([
    { message: 'The proposal uses an unavailable local branch.', summary: { ...fixture.summary, startBranch: 'origin/main' } },
    { message: 'The conversation can continue.', summary: null },
    { message: 'A fresh proposal is ready.', summary: fixture.summary },
  ]);
  fixture.release();
  const conversations = new ConversationStateStore(fixture.directory);
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, 'Discuss your goal');
    await submitManagerText(tui, '/make-goal');
    await waitForManager(tui, 'Unable to resolve local branch');
    await vi.waitFor(async () => expect((await conversations.read(saved.id))?.record)
      .toMatchObject({ proposals: [], approvals: [], running: null }), { timeout: 30000 });

    await submitManagerText(tui, 'Continue after the rejected proposal');
    await waitForManager(tui, 'The conversation can continue.');
    await vi.waitFor(async () => expect((await conversations.read(saved.id))?.record)
      .toMatchObject({ proposals: [], approvals: [], running: null }), { timeout: 30000 });

    await submitManagerText(tui, '/make-goal');
    await waitForManager(tui, fixture.summary.objective);
    await vi.waitFor(async () => expect((await conversations.read(saved.id))?.record)
      .toMatchObject({ proposals: [{ summary: fixture.summary }], approvals: [], running: null }), { timeout: 30000 });
    const observations = fixture.readObservations();
    expect(observations.filter(({ event, summaryRequest }) => event === 'provider_start' && summaryRequest)).toHaveLength(2);
    const submissions = observations.filter(({ event }) => event === 'submit_result');
    expect(submissions.map(({ command }) => command)).toEqual(['message', 'message', 'message']);
    expect(submissions.map(({ kind }) => kind)).toEqual(['accepted', 'accepted', 'accepted']);
    expect(await tui.frame()).not.toContain(getLabel('manager.conversation.registration_recovery', 'en'));
    expect((await new GoalStore(fixture.repository).list()).goals).toEqual([]);
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

it('releases a persisted same-revision reservation and accepts dismissal, messages, and /make-goal', async () => {
  const fixture = managerDaemonFixture('en');
  const saved = conversationRecord(fixture.repository);
  addRemoteTrackingMain(fixture.repository);
  const originalPending = (saved.proposals[0] ?? null)!;
  saved.proposals = [{ ...originalPending, summary: { ...originalPending.summary, startBranch: 'origin/main' } }];
  const goalId = randomUUID();
  saved.approvals = [{ proposalId: originalPending.proposalId, state: 'reserved', revision: originalPending.revision, goalId, repositoryDirectory: fixture.repository }];
  writeLegacyConversation(fixture.directory, saved);
  fixture.setResponses([
    { message: 'The conversation has recovered.', summary: null },
    { message: 'A fresh proposal is ready.', summary: fixture.summary },
  ]);
  fixture.release();
  const conversations = new ConversationStateStore(fixture.directory);
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, originalPending.summary.objective);
    await tui.approveSummary(originalPending.revision);
    await waitForManagerNormalized(tui, 'Unable to resolve local branch "origin/main" to a commit');
    await vi.waitFor(async () => expect((await conversations.read(saved.id))?.record).toMatchObject({
      revision: originalPending.revision,
      proposals: [{ proposalId: originalPending.proposalId, revision: originalPending.revision, summary: { startBranch: 'origin/main' } }],
      approvals: [],
      running: null,
    }), { timeout: 30000 });
    expect((await conversations.read(saved.id))?.state.version).toBeGreaterThan(0);
    expect(execFileSync('git', ['for-each-ref', '--format=%(refname)', `refs/heads/takt/*-goal-${goalId.slice(0, 8)}`],
      { cwd: fixture.repository, encoding: 'utf8', stdio: 'pipe' }).trim()).toBe('');

    await tui.ready(null);
    tui.key('\r');
    const dismissed = [{ proposalId: originalPending.proposalId, revision: originalPending.revision,
      repositoryDirectory: fixture.repository, state: 'dismissed' }];
    await vi.waitFor(async () => expect((await conversations.read(saved.id))?.record)
      .toMatchObject({ proposals: [], approvals: dismissed, running: null }), { timeout: 30000 });
    expect(fixture.readObservations().filter(({ event, command, kind }) => event === 'submit_result'
      && command === 'dismiss_summary').map(({ kind }) => kind)).toEqual(['accepted']);

    await submitManagerText(tui, 'Continue after clearing the reservation');
    await waitForManager(tui, 'The conversation has recovered.');
    await vi.waitFor(async () => expect((await conversations.read(saved.id))?.record)
      .toMatchObject({ proposals: [], approvals: dismissed, running: null }), { timeout: 30000 });

    await submitManagerText(tui, '/make-goal');
    await waitForManager(tui, fixture.summary.objective);
    await vi.waitFor(async () => expect((await conversations.read(saved.id))?.record)
      .toMatchObject({ proposals: [{ summary: fixture.summary }], approvals: dismissed, running: null }), { timeout: 30000 });
    const observations = fixture.readObservations();
    expect(observations.filter(({ event, summaryRequest }) => event === 'provider_start' && summaryRequest)).toHaveLength(1);
    const submissions = observations.filter(({ event }) => event === 'submit_result');
    expect(submissions.map(({ command }) => command)).toEqual(['approve_summary', 'dismiss_summary', 'message', 'message']);
    expect(submissions.map(({ kind }) => kind)).toEqual(['accepted', 'accepted', 'accepted', 'accepted']);
    expect(await tui.frame()).not.toContain(getLabel('manager.conversation.registration_recovery', 'en'));
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

it('connects two TUI processes for the same canonical assignment to the same saved conversation', async () => {
  const fixture = managerDaemonFixture('ja');
  const saved = conversationRecord(fixture.repository);
  writeLegacyConversation(fixture.directory, saved);
  fixture.release();
  try {
    const first = await fixture.start(fixture.repository, undefined);
    await waitForManager(first, (saved.proposals[0] ?? null)!.summary.objective);
    await first.ready(null);
    const second = await fixture.start(fixture.repository, undefined);
    await waitForManager(second, (saved.proposals[0] ?? null)!.summary.objective);
    await second.ready(null);
    const opens = fixture.readObservations().filter(({ event, method }) => event === 'request' && method === 'open');
    for (const tui of [first, second]) {
      expect(opens.filter(({ pid }) => pid === tui.child.pid).map(({ conversationId }) => conversationId)).toEqual([saved.id]);
    }
    expect(((await fixture.state())?.proposals[0] ?? null)).toEqual((saved.proposals[0] ?? null));
    expect(fixture.readObservations().filter(({ event, agent }) => event === 'provider_start' && agent === 'manager')).toEqual([]);
    await expectCompletedFrames(second, [(saved.proposals[0] ?? null)!.summary.objective]);
    await first.exit();
    await waitForManager(second, (saved.proposals[0] ?? null)!.summary.objective);
    const reopened = await fixture.start(fixture.repository, undefined);
    await waitForManager(reopened, (saved.proposals[0] ?? null)!.summary.objective);
    expect((await fixture.state())).toMatchObject({ id: saved.id, revision: 4, proposals: [(saved.proposals[0] ?? null)] });
    expect(fixture.readObservations().filter(({ event, method, pid }) => event === 'request' && method === 'open' && pid === reopened.child.pid)
      .map(({ conversationId }) => conversationId)).toEqual([saved.id]);
    await second.exit(); await reopened.exit();
  } finally { await fixture.cleanup(); }
});

it('finishes reading on the same Japanese screen after a /make-goal request with no prior conversation and a greeting reply', async () => {
  const insufficient = '要約を作るには会話の材料が足りません。';
  const greeting = 'こんにちは。ゴールについて相談できます。';
  const fixture = managerDaemonFixture('ja', [insufficient, greeting]);
  fixture.release();
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, 'ゴールを相談してください');
    await tui.ready(null);
    expect(((await fixture.state())?.proposals[0] ?? null)).toBeNull();
    await submitManagerText(tui, '/make-goal');
    await waitForManager(tui, insufficient);
    await vi.waitFor(async () => expect((await fixture.state())?.turn).toBeNull(), { timeout: 30000 });
    expect(((await fixture.state())?.proposals[0] ?? null)).toBeNull();

    tui.key('こんにちは');
    await waitForManager(tui, 'こんにちは');
    tui.key('\r');
    await waitForManager(tui, greeting);
    await tui.ready(null);
    await expectCompletedFrames(tui, [insufficient, greeting]);
    expect(fixture.readObservations().filter(({ event, agent, pid }) => event === 'provider_complete' && agent === 'manager' && pid !== tui.child.pid)).toHaveLength(2);
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

it('keeps every sampled Japanese screen complete during periodic refresh and accepts one Up and Enter approval', async () => {
  const fixture = managerDaemonFixture('ja');
  const saved = conversationRecord(fixture.repository);
  writeLegacyConversation(fixture.directory, saved);
  fixture.release();
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await tui.ready(null);
    await waitForManager(tui, (saved.proposals[0] ?? null)!.summary.objective);
    await expectCompletedFrames(tui, [(saved.proposals[0] ?? null)!.summary.objective, getLabel('manager.summaryInputHint', 'ja')]);
    await tui.approveSummary((saved.proposals[0] ?? null)!.revision);
    await vi.waitFor(async () => expect(((await fixture.state())?.approvals[0] ?? null)).toMatchObject({ revision: 4, state: 'registered' }), { timeout: 30000 });
    expect(fixture.readObservations().filter(({ event, command, pid }) => event === 'request' && command === 'approve_summary' && pid === tui.child.pid))
      .toEqual([expect.objectContaining({ revision: (saved.proposals[0] ?? null)!.revision })]);
    const receipt = ((await fixture.state())!.approvals[0] ?? null)!;
    if (!('goalId' in receipt)) throw new Error('Expected a manager registration receipt');
    expect((await new GoalStore(fixture.repository).get(receipt.goalId)).objective).toBe((saved.proposals[0] ?? null)!.summary.objective);
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

it('keeps repositories with the same basename in separate conversations', async () => {
  const fixture = managerDaemonFixture('en');
  const other = fixture.createRepository(join(fixture.directory, 'team-b', 'takt3'));
  const saved = conversationRecord(fixture.repository);
  writeLegacyConversation(fixture.directory, saved);
  fixture.release();
  try {
    const first = await fixture.start(fixture.repository, undefined);
    const second = await fixture.start(other, undefined);
    await waitForManager(first, (saved.proposals[0] ?? null)!.summary.objective);
    await waitForManager(second, 'Discuss your goal');
    const opens = fixture.readObservations().filter(({ event, method, pid }) => event === 'request' && method === 'open' && pid === second.child.pid);
    expect(opens).toHaveLength(1);
    expect(opens[0]!.conversationId).not.toBe(saved.id);
    expect(((await fixture.state(other))?.proposals[0] ?? null)).toBeNull();
    expect(await second.frame()).not.toContain((saved.proposals[0] ?? null)!.summary.objective);
    await first.exit(); await second.exit();
  } finally { await fixture.cleanup(); }
});

it('opens the same conversation after daemon stop and restart and accepts a new message', async () => {
  const fixture = managerDaemonFixture('en');
  try {
    const first = await fixture.start(fixture.repository, undefined);
    await waitForManager(first, 'Discuss your goal');
    await submitManagerText(first, 'This turn will be interrupted');
    await vi.waitFor(async () => expect((await fixture.state())?.turn).toMatchObject({ operationId: expect.any(String) }), { timeout: 30000 });
    const before = (await fixture.state())!;
    const owner = (await readDaemonOwner(fixture.directory))!;
    await lifecycle.stopDaemon();
    await first.exit();
    fixture.release();
    const second = await fixture.start(fixture.repository, undefined);
    await waitForManager(second, 'Discuss your goal');
    expect((await readDaemonOwner(fixture.directory))!.pid).not.toBe(owner.pid);
    expect((await fixture.state())).toMatchObject({ id: before.id, running: null,
      interruptedMessage: 'This turn will be interrupted' });
    await submitManagerText(second, 'A new request after restart');
    await waitForManager(second, 'The daemon completed this request.');
    await vi.waitFor(async () => expect((await fixture.state())).toMatchObject({ id: before.id, proposals: [],
      running: null, interruptedMessage: null }), { timeout: 30000 });
    expect(fixture.readObservations().filter(({ event, pid }) => event === 'request' && pid === second.child.pid)
      .filter(({ command }) => command === 'message')).toHaveLength(1);
    expect(fixture.readObservations().filter(({ event, command }) => event === 'request' && command === 'message')).toHaveLength(2);
    await second.exit();
  } finally { await fixture.cleanup(); }
});

it.each(['ja', 'en'] as const)('shows a short summary status without displaying internal instructions in %s', async (language) => {
  const fixture = managerDaemonFixture(language);
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, language === 'ja' ? 'ゴールを相談してください' : 'Discuss your goal');
    await submitManagerText(tui, '/make-goal');
    await vi.waitFor(() => expect(fixture.readObservations()).toContainEqual(expect.objectContaining({
      event: 'provider_start', summaryRequest: true,
    })), { timeout: 30000 });
    const frame = stripVTControlCharacters(await tui.frame());
    const screen = frame.replace(/[│\s]+/gu, '').toLowerCase();
    const instructions = getLabel('manager.goSummaryRequest', language);
    for (const line of instructions.split(/[\n。.!?]+/u).filter((line) => line.trim().length > 20)) {
      expect(screen).not.toContain(line.replace(/\s+/gu, '').toLowerCase());
    }
    const status = frame.split('\n').filter((line) => !/Enter|↑|↓/u.test(line)).join('\n');
    expect(status).toContain(getLabel('manager.summaryWorking', language));
    fixture.release();
    await waitForManager(tui, fixture.summary.objective);
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

it('saves two new Manager proposals from an indented TUI batch request with a comment', async () => {
  const fixture = managerDaemonFixture('en');
  const existing = conversationRecord(fixture.repository);
  const comment = 'Create one proposal for each report action';
  const summaries = ['Export each report', 'Search archived reports'].map((objective) => ({
    ...fixture.summary, objective,
  }));
  fixture.setResponses([{ message: 'The two proposals are ready.', summary: summaries }]);
  await new ConversationStateStore(fixture.directory).create(existing);
  fixture.release();

  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, existing.proposals[0]!.summary.objective);
    await submitManagerText(tui, `    /make-goals ${comment}`);
    const completedTurns = () => fixture.readObservations().filter(({ event, agent }) => event === 'provider_complete' && agent === 'manager');
    await vi.waitFor(() => expect(completedTurns()).toHaveLength(1), { timeout: 30000 });
    expect(completedTurns()).toEqual([
      expect.objectContaining({ goalProposalRequest: { mode: 'batch', comment }, requestProposalBatch: true }),
    ]);
    for (const { objective } of summaries) await waitForManager(tui, objective);

    await vi.waitFor(async () => {
      const saved = await fixture.state();
      expect(saved).toMatchObject({ id: existing.id, running: null, approvals: [], turn: null });
      expect(saved?.proposals).toEqual([
        ...existing.proposals,
        ...summaries.map((summary) => expect.objectContaining({ repositoryDirectory: fixture.repository, summary })),
      ]);
      expect(new Set(saved?.proposals.map(({ proposalId }) => proposalId)).size).toBe(3);
    }, { timeout: 30000 });
    expect(await new GoalStore(fixture.repository).list()).toEqual({ goals: [], errors: [] });
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

async function pendingProposalDialog(tui: ManagerTuiProcess): Promise<string> {
  const frame = stripVTControlCharacters(await tui.frame());
  const end = frame.indexOf(getLabel('manager.summary.confirmation', 'en'));
  return end === -1 ? '' : frame.slice(frame.lastIndexOf('╭', end), end);
}

it.each([
  { index: 1, decision: 'registered' }, { index: 0, decision: 'registered' },
  { index: 1, decision: 'dismissed' }, { index: 0, decision: 'dismissed' },
] as const)('redisplays proposal $index through the daemon and records it as $decision', async ({ index, decision }) => {
  const fixture = managerDaemonFixture('en');
  const existing = conversationRecord(fixture.repository);
  const [first] = existing.proposals;
  const second = { ...first!, proposalId: randomUUID(), revision: existing.revision + 1,
    summary: { ...first!.summary, objective: 'Search archived reports' } };
  const proposals = [first!, second];
  const target = proposals[index]!;
  const remaining = proposals[1 - index]!;
  const message = 'The saved proposal is ready to review.';
  fixture.setResponses([{ message, summary: null, proposalAction: { kind: 'redisplay' } }]);
  await new ConversationStateStore(fixture.directory).create({ ...existing, revision: second.revision, proposals });

  try {
    const tui = await fixture.start(fixture.repository, undefined);
    const dialog = () => pendingProposalDialog(tui);
    await vi.waitFor(async () => expect(await dialog()).toContain(first!.summary.objective), { timeout: 30000 });
    tui.key('\x1b');
    await vi.waitFor(async () => expect(await dialog()).toBe(''), { timeout: 30000 });
    tui.key('\x10');
    await vi.waitFor(async () => expect(await dialog()).toContain(first!.summary.objective), { timeout: 30000 });
    if (index === 1) {
      tui.key('\x10');
    }
    await vi.waitFor(async () => expect(await dialog()).toContain(target.summary.objective), { timeout: 30000 });
    for (let step = 0; step < 3; step++) tui.key('\x1b[A');
    tui.key('\r');
    await waitForManager(tui, `Proposal ${target.proposalId.slice(0, 8)} v${target.revision}`);
    await submitManagerText(tui, '/make-goal Show the saved proposal');
    await vi.waitFor(() => expect(fixture.readObservations()).toContainEqual(expect.objectContaining({
      event: 'provider_start', agent: 'manager', summaryRequest: true,
    })), { timeout: 30000 });
    tui.key('\x10');
    await vi.waitFor(async () => expect(await dialog()).toContain(remaining.summary.objective), { timeout: 30000 });
    fixture.release();

    await waitForManager(tui, message);
    await vi.waitFor(async () => {
      const opened = await dialog();
      expect(opened).toContain(target.summary.objective);
      expect(opened).not.toContain(remaining.summary.objective);
    }, { timeout: 30000 });
    const events = new FileEventStore(fixture.directory);
    await vi.waitFor(async () => expect(await events.readTurns(existing.id)).toContainEqual(expect.objectContaining({
      outcome: expect.objectContaining({ kind: 'completed', result: { kind: 'reply', message },
        proposalEvent: expect.objectContaining({ proposals, reopenProposal: { proposalId: target.proposalId, revision: target.revision } }) }),
    })), { timeout: 30000 });
    expect(await fixture.state()).toMatchObject({ proposals, approvals: [] });
    const goals = new GoalStore(fixture.repository);
    expect(await goals.list()).toEqual({ goals: [], errors: [] });

    await tui.ready(null);
    if (decision === 'registered') {
      tui.key('\x1b[A');
      tui.key('\r');
      await waitForManager(tui, getLabel('manager.summary.issueQuestion', 'en'));
    }
    tui.key('\r');
    await vi.waitFor(async () => expect(await fixture.state()).toMatchObject({ running: null, proposals: [remaining],
      approvals: [{ state: decision, proposalId: target.proposalId, revision: target.revision }] }), { timeout: 30000 });
    expect((await goals.list()).goals.map(({ objective }) => objective)).toEqual(decision === 'registered' ? [target.summary.objective] : []);
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

it.each(['same proposal', 'unselected', 'different proposal'] as const)(
  'applies the current workspace selection to /verify after redisplay (%s)', async (selection) => {
    const fixture = managerDaemonFixture('en');
    const otherRepository = fixture.createRepository(join(fixture.directory, 'other-repository'));
    mkdirSync(join(otherRepository, '.takt'));
    writeFileSync(join(otherRepository, '.takt', 'config.yaml'), 'assistant:\n  formal_spec: true\n');
    const workspace = await createWorkspace({ globalConfigDirectory: fixture.directory, name: 'Verification workspace',
      repositoryDirectories: [fixture.repository, otherRepository] });
    const assignment = { kind: 'workspace' as const, workspaceId: workspace.id };
    const id = conversationId(assignment);
    const existing = conversationRecord(fixture.repository);
    const first = { ...existing.proposals[0]!, revision: 3 };
    const second = { ...first, proposalId: randomUUID(), revision: 4, repositoryDirectory: otherRepository,
      summary: { ...first.summary, objective: 'Search archived reports' } };
    const reference = { proposalId: second.proposalId, revision: second.revision };
    const message = 'The saved proposal is ready to verify.';
    // A parse error retains the verifier's files and avoids requiring a model checker.
    const specification = 'module verification { val incomplete = }';
    const verificationRuns = join(otherRepository, '.takt', 'runs');
    fixture.setResponses([
      { message, summary: null, proposalAction: { kind: 'redisplay' } },
      { message: 'Verification generation completed.', summary: null, content: `\`\`\`quint\n${specification}\n\`\`\`` },
      { message: 'Verification reached the parser.', summary: null },
    ]);
    await new ConversationStateStore(fixture.directory).create({ ...existing, id, assignment, proposals: [first, second], bindings: [] });
    const timeout = { timeout: 30000 };

    try {
      const tui = await fixture.start(fixture.repository, undefined);
      const observer = selection === 'unselected' ? await fixture.start(fixture.repository, undefined) : undefined;
      await observer?.ready(null);
      await vi.waitFor(async () => expect(await pendingProposalDialog(tui)).toContain(first.summary.objective), timeout);
      tui.key('\x1b');
      await vi.waitFor(async () => expect(await pendingProposalDialog(tui)).toBe(''), timeout);
      tui.key('\x10');
      await vi.waitFor(async () => expect(await pendingProposalDialog(tui)).toContain(first.summary.objective), timeout);
      tui.key('\x10');
      await vi.waitFor(async () => expect(await pendingProposalDialog(tui)).toContain(second.summary.objective), timeout);
      for (let step = 0; step < 3; step++) tui.key('\x1b[A');
      tui.key('\r');
      await waitForManager(tui, `Proposal ${second.proposalId.slice(0, 8)} v${second.revision}`);
      await submitManagerText(tui, '/make-goal Show the saved proposal');
      await vi.waitFor(() => expect(fixture.readObservations()).toContainEqual(expect.objectContaining({
        event: 'provider_start', agent: 'manager', summaryRequest: true,
      })), timeout);
      if (selection === 'different proposal') {
        tui.key('\x10');
        await vi.waitFor(async () => expect(await pendingProposalDialog(tui)).toContain(first.summary.objective), timeout);
      }
      fixture.release();

      const verificationTui = observer ?? tui;
      await waitForManager(verificationTui, message);
      await vi.waitFor(async () => expect(await pendingProposalDialog(verificationTui)).toContain(second.summary.objective), timeout);
      await submitManagerText(verificationTui, '/verify');
      const events = new FileEventStore(fixture.directory);
      const readVerification = async () => (await events.readTurns(id)).find((turn) => turn.message === '/verify')?.outcome;
      await vi.waitFor(async () => expect(await readVerification()).toMatchObject({ kind: 'completed', result: { kind: 'reply' } }), timeout);
      const observations = fixture.readObservations();
      const submitted = observations.filter(({ event, pid, command, method }) =>
        event === 'request' && pid === verificationTui.child.pid && method === 'submit' && command === 'message').at(-1);
      const providerStarts = observations.filter(({ event }) => event === 'provider_start');
      expect(submitted).toBeDefined();
      if (selection === 'same proposal') {
        expect(submitted?.proposalReference).toEqual(reference);
        const runs = readdirSync(verificationRuns).filter((name) => name.startsWith('verify-'));
        expect(runs).toHaveLength(1);
        expect(readFileSync(join(verificationRuns, runs[0]!, 'specs', 'spec.qnt'), 'utf8').trim()).toBe(specification);
      } else {
        expect(submitted?.proposalReference).toBeUndefined();
        expect(providerStarts).toHaveLength(1);
        expect(existsSync(verificationRuns)).toBe(false);
        expect(await readVerification()).toMatchObject({ result: {
          message: getLabel('manager.verifyProposalSelectionRequired', 'en'),
        } });
        await waitForManager(verificationTui, 'Open the Manager for this workspace');
      }
      await observer?.exit();
      await tui.exit();
    } finally { await fixture.cleanup(); }
  });

it('accepts a busy TUI message and executes it after the active turn completes', async () => {
  const fixture = managerDaemonFixture('en');
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, 'Discuss your goal');
    await submitManagerText(tui, 'The accepted request');
    await vi.waitFor(async () => expect((await fixture.state())?.turn).toMatchObject({ operationId: expect.any(String) }), { timeout: 30000 });
    await submitManagerText(tui, 'The queued request');
    await waitForQueuedMessage(tui, 'The queued request');
    fixture.release();
    await waitForManager(tui, 'The daemon completed this request.');
    await vi.waitFor(async () => expect((await fixture.state())?.turn).toBeNull(), { timeout: 30000 });
    await vi.waitFor(() => expect(fixture.readObservations().filter(({ event, agent }) => event === 'provider_start' && agent === 'manager')).toHaveLength(2));
    await tui.exit();
    expect(fixture.readObservations().filter(({ event, agent }) => event === 'provider_start' && agent === 'manager')).toHaveLength(2);
  } finally { await fixture.cleanup(); }
});

it('keeps the queued /make-goal proposal unregistered until explicit approval on the same screen', async () => {
  const fixture = managerDaemonFixture('en');
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, 'Discuss your goal');
    await submitManagerText(tui, 'Prepare the proposal while this turn is active');
    await vi.waitFor(async () => expect((await fixture.state())?.turn).toMatchObject({ operationId: expect.any(String) }), { timeout: 30000 });
    await vi.waitFor(() => expect(fixture.readObservations().filter(({ event, agent }) => event === 'provider_start' && agent === 'manager')).toHaveLength(1), { timeout: 30000 });
    const current = (await fixture.state())!;
    const operationId = current.turn!.operationId;
    await tui.ready(operationId);
    expect(((await fixture.state())?.proposals[0] ?? null)).toBeNull();
    await submitManagerText(tui, '/make-goal');
    await waitForWaitingCount(tui);
    fixture.release();
    await waitForManager(tui, fixture.summary.objective);
    await vi.waitFor(async () => expect(await fixture.state()).toMatchObject({
      revision: current.revision + 1, proposals: [{ revision: current.revision + 1 }], running: null,
    }), { timeout: 30000 });
    await tui.ready(null);
    const requests = () => fixture.readObservations().filter(({ event, pid }) => event === 'request' && pid === tui.child.pid);
    const proposal = ((await fixture.state())!.proposals[0] ?? null)!;
    expect(proposal.summary).toEqual(fixture.summary);
    expect(((await fixture.state())?.approvals[0] ?? null)).toBeNull();
    expect(requests().filter(({ command }) => command === 'message')).toHaveLength(2);
    expect(requests().filter(({ command }) => command === 'approve_summary')).toEqual([]);
    expect(fixture.readObservations().filter(({ event, agent }) => event === 'provider_start' && agent === 'manager')).toHaveLength(2);
    expect(fixture.readObservations().filter(({ event, approvalState }) => event === 'write' && approvalState != null)).toEqual([]);
    const goals = new GoalStore(fixture.repository);
    expect((await goals.list()).goals).toEqual([]);
    await tui.approveSummary(proposal.revision);
    await vi.waitFor(async () => expect(((await fixture.state())?.approvals[0] ?? null)).toMatchObject({ state: 'registered', revision: proposal.revision }), { timeout: 30000 });
    const receipt = ((await fixture.state())!.approvals[0] ?? null)!;
    if (!('goalId' in receipt)) throw new Error('Expected a manager registration receipt');
    expect((await goals.get(receipt.goalId)).objective).toBe(fixture.summary.objective);
    expect((await goals.list()).goals.map(({ id }) => id)).toEqual([receipt.goalId]);
    expect(requests().filter(({ command }) => command === 'approve_summary'))
      .toEqual([expect.objectContaining({ revision: proposal.revision })]);
    expect(requests().filter(({ command }) => command === 'message')).toHaveLength(2);
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

it('passes CLI provider and model overrides to the turn process even when the configured provider differs', async () => {
  const fixture = managerDaemonFixture('en');
  writeFileSync(join(fixture.directory, 'config.yaml'), 'provider: codex\nlanguage: en\nmanager:\n  auto_run: false\n');
  fixture.release();
  try {
    const tui = await fixture.start(fixture.repository, 'selected-manager-model');
    await waitForManager(tui, 'Discuss your goal');
    await submitManagerText(tui, 'Use my selected model');
    await waitForManager(tui, 'The daemon completed this request.');
    const owner = (await readDaemonOwner(fixture.directory))!;
    expect(owner).toBeDefined();
    const calls = fixture.readObservations().filter(({ event, agent }) => event === 'provider_start' && agent === 'manager');
    expect(calls).toEqual([expect.objectContaining({ model: 'selected-manager-model' })]);
    expect(calls[0]!.pid).not.toBe(owner.pid);
    expect(calls[0]!.pid).not.toBe(tui.child.pid);
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

it.each(['ja', 'en'] as const)('updates the restored proposal on the same mounted screen and approves only the new revision in %s', async (language) => {
  const fixture = managerDaemonFixture(language);
  const saved = conversationRecord(fixture.repository);
  const normalize = (text: string): string => text.replace(/\s+/gu, '').toLowerCase();
  const summaryValues = (summary: typeof fixture.summary): string[] => [
    summary.objective, ...summary.outOfScope, ...summary.acceptanceCriteria,
    ...(summary.compatibility === undefined ? [] : [summary.compatibility]), ...summary.constraints,
  ];
  const previousValues = summaryValues((saved.proposals[0] ?? null)!.summary);
  const nextValues = summaryValues(fixture.summary);
  const expectProposalFrame = (frame: string, updated: boolean): void => {
    const text = stripVTControlCharacters(frame);
    const rows = text.split('\n');
    const heading = getLabel('manager.assignmentHeading', language, { name: basename(fixture.repository) });
    const status = [heading, getLabel('manager.counts', language, { goals: '0', awaiting: '0', questions: '0' })].join(' | ');
    expect(rows.filter((row) => row.trim() === status)).toHaveLength(1);
    expect(rows.filter((row) => row.trim() !== '').at(-1)?.trim()).toBe(status);
    const confirmation = getLabel('manager.summary.confirmation', language);
    expect(normalize(text).split(normalize(confirmation))).toHaveLength(2);
    const confirmationRow = rows.findIndex((row) => row.includes(confirmation));
    expect(confirmationRow).toBeGreaterThan(0);
    const start = rows.slice(0, confirmationRow).map((row) => row.startsWith('╭')).lastIndexOf(true);
    expect(start).toBeGreaterThanOrEqual(0);
    const history = normalize(rows.slice(0, start).join('\n'));
    const liveRows = rows.slice(start);
    const live = liveRows.join('\n');
    const normalizedLive = normalize(live);
    for (const value of previousValues) expect(history.split(normalize(value))).toHaveLength(2);
    for (const value of nextValues) expect(history.split(normalize(value))).toHaveLength(updated ? 2 : 1);
    for (const value of [fixture.repository, getLabel('manager.summary.title', language)]) {
      expect(history.split(normalize(value))).toHaveLength(updated ? 3 : 2);
    }
    if (updated) expect(history.indexOf(normalize(previousValues[0]!))).toBeLessThan(history.indexOf(normalize(nextValues[0]!)));
    const [active, inactive] = updated ? [nextValues, previousValues] : [previousValues, nextValues];
    for (const value of [fixture.repository, inactive[0]!, ...previousValues.slice(1), ...nextValues.slice(1)]) {
      expect(normalizedLive).not.toContain(normalize(value));
    }
    expect(liveRows.length).toBeLessThanOrEqual(24);
    const dialogs = live.match(/╭[^\n]*\n[\s\S]*?╰[^\n]*/gu);
    expect(dialogs).not.toBeNull();
    const summaryDialogs = dialogs!.filter((dialog) => dialog.includes(confirmation));
    expect(summaryDialogs).toHaveLength(1);
    const contents = summaryDialogs[0]!.split('\n').slice(1, -1).map((row) => row.replace(/^│\s*|\s*│$/gu, ''));
    const confirmAt = contents.indexOf(confirmation);
    expect(confirmAt).toBeGreaterThan(0);
    expect(contents[0]).toBe(active[0]);
    expect(contents.slice(confirmAt, confirmAt + 5)).toEqual([
      confirmation,
      getLabel('manager.proposalDiscussion.action', language),
      getLabel('manager.verifyProposalQuintAction', language),
      getLabel('manager.summary.approve', language),
      getLabel('manager.summary.continue', language),
    ]);
    expect(normalize(contents.slice(confirmAt + 5).join(''))).toBe(normalize(getLabel('manager.summary.dismissHint', language)));
  };
  writeLegacyConversation(fixture.directory, saved);
  fixture.release();
  let observer: Client | undefined;
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, (saved.proposals[0] ?? null)!.summary.objective);
    await vi.waitFor(async () => expectProposalFrame(await tui.frame(), false), { timeout: 30000 });
    const requests = () => fixture.readObservations().filter(({ event, pid }) => event === 'request' && pid === tui.child.pid);
    const goals = new GoalStore(fixture.repository);
    const ipc = (await readDaemonIpcState(fixture.directory))!;
    observer = new Client(ipc.endpoint);
    await observer.request('hello', { capability: ipc.capability });
    const selected = await createTuiConversationPort(fixture.directory, { deliver: async () => ({ kind: 'delivered' }) }).resolve(saved.assignment);
    const opened = (await observer.request('open', selected)).result!;
    await observer.items(opened.read.transferId);
    expect((await observer.request('submit', { attachmentId: opened.attachmentId, speaker: selected.speaker,
      command: { kind: 'message', text: 'Replace the restored proposal', requestProposal: true } })).result?.kind).toBe('accepted');
    await waitForManager(tui, fixture.summary.objective);
    await vi.waitFor(async () => expectProposalFrame(await tui.frame(), true), { timeout: 30000 });
    await vi.waitFor(async () => expect((await fixture.state())).toMatchObject({ revision: 5, running: null, approvals: [],
      proposals: [{ revision: 5, repositoryDirectory: fixture.repository, summary: fixture.summary }] }), { timeout: 30000 });
    const snapshotsBefore = requests().filter(({ method }) => method === 'snapshot').length;
    await vi.waitFor(() => expect(requests().filter(({ method }) => method === 'snapshot').length)
      .toBeGreaterThanOrEqual(snapshotsBefore + 2), { timeout: 30000 });
    const samples = await tui.observeFrames();
    expect(samples).toHaveLength(30);
    for (const sample of samples) {
      expect(sample.readStatus).toBe('complete');
      expectProposalFrame(sample.frame, true);
    }
    expect(requests().filter(({ command }) => command === 'approve_summary')).toEqual([]);
    expect((await goals.list()).goals).toEqual([]);
    await tui.approveSummary(5);
    await vi.waitFor(async () => expect(((await fixture.state())?.approvals[0] ?? null)).toMatchObject({ revision: 5, state: 'registered' }), { timeout: 30000 });
    const receipt = ((await fixture.state())!.approvals[0] ?? null)!;
    if (!('goalId' in receipt)) throw new Error('Expected a manager registration receipt');
    expect((await goals.get(receipt.goalId))).toMatchObject(fixture.summary);
    expect((await goals.list()).goals.map(({ id }) => id)).toEqual([receipt.goalId]);
    await tui.exit();
    expect(requests().filter(({ command }) => command === 'approve_summary'))
      .toEqual([expect.objectContaining({ revision: 5 })]);
  } finally { observer?.socket.destroy(); await fixture.cleanup(); }
});

it('reauthenticates and restores the proposal on the same mounted screen after a daemon restart', async () => {
  const fixture = managerDaemonFixture('en');
  const saved = conversationRecord(fixture.repository);
  writeLegacyConversation(fixture.directory, saved);
  fixture.release();
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, (saved.proposals[0] ?? null)!.summary.objective);
    const oldCapability = (await readDaemonIpcState(fixture.directory))!.capability;
    await lifecycle.stopDaemon();
    await vi.waitFor(async () => expect(await tui.frame()).toMatch(/disconnect|reconnect|incomplete|shutting down/iu), { timeout: 30000 });
    await tui.ready();
    const second = await fixture.start(fixture.repository, undefined);
    await waitForManager(second, (saved.proposals[0] ?? null)!.summary.objective);
    expect((await readDaemonIpcState(fixture.directory))!.capability).not.toBe(oldCapability);
    await vi.waitFor(() => {
      const opens = fixture.readObservations().filter(({ event, method, pid }) => event === 'request' && method === 'open' && pid === tui.child.pid);
      expect(opens.length).toBeGreaterThanOrEqual(2);
      expect(opens.every(({ conversationId }) => conversationId === saved.id)).toBe(true);
    }, { timeout: 30000 });
    await waitForManager(tui, (saved.proposals[0] ?? null)!.summary.objective);
    await tui.continueSummary((saved.proposals[0] ?? null)!.revision, 'Continue from the same screen');
    await waitForManager(tui, 'Continue from the same screen');
    const dismissals = () => fixture.readObservations().filter(({ command, pid }) => command === 'dismiss_summary' && pid === tui.child.pid);
    await vi.waitFor(async () => {
      expect((await fixture.state())).toMatchObject({ proposals: saved.proposals, running: null });
      expect(await tui.frame()).not.toContain('Working');
    }, { timeout: 30000 });
    expect(dismissals()).toEqual([]);
    expect(fixture.readObservations().filter(({ event, command, pid }) => event === 'request' && command === 'message' && pid === tui.child.pid)).toEqual([]);
    tui.key('\r');
    await waitForManager(tui, 'The daemon completed this request.');
    await vi.waitFor(async () => expect(await fixture.state()).toMatchObject({ proposals: saved.proposals, running: null }), { timeout: 30000 });
    expect(dismissals()).toEqual([]);
    expect(fixture.readObservations().filter(({ event, command, pid }) => event === 'request' && command === 'message' && pid === tui.child.pid)).toHaveLength(1);
    await tui.exit(); await second.exit();
  } finally { await fixture.cleanup(); }
});

it('disables summary approval after an incomplete read and restores it after the same screen refreshes', async () => {
  const fixture = managerDaemonFixture('en');
  const saved = conversationRecord(fixture.repository);
  writeLegacyConversation(fixture.directory, saved);
  // 読込の復帰を観測し、復元直後の巡回と承認を競合させない。
  const goal = { ...goalRecord(), createdAt: new Date().toISOString() };
  const goalDirectory = join(fixture.repository, '.takt', 'goals', goal.id);
  mkdirSync(goalDirectory, { recursive: true });
  const path = join(goalDirectory, 'goal.json');
  writeFileSync(path, '{broken');
  fixture.release();
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await vi.waitFor(async () => {
      const frame = stripVTControlCharacters(await tui.frame()).replace(/\s+/gu, ' ');
      expect(frame).toContain(getLabel('manager.conversation.incomplete', 'en'));
      expect(frame).toContain((saved.proposals[0] ?? null)!.summary.objective);
    }, { timeout: 30000 });
    tui.key('\x1b[A');
    tui.key('\r');
    tui.key('\r');
    await tui.frame();
    expect(fixture.readObservations().filter(({ event, command }) => event === 'request' && command === 'approve_summary')).toEqual([]);
    expect(((await fixture.state())?.approvals[0] ?? null)).toBeNull();
    writeFileSync(path, JSON.stringify(goal));
    await waitForManager(tui, (saved.proposals[0] ?? null)!.summary.objective);
    await tui.approveSummary((saved.proposals[0] ?? null)!.revision);
    await vi.waitFor(async () => expect(((await fixture.state())?.approvals[0] ?? null)).toMatchObject({ revision: 4, state: 'registered' }), { timeout: 30000 });
    expect(fixture.readObservations().filter(({ event, command }) => event === 'request' && command === 'approve_summary')).toHaveLength(1);
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

it('interrupts only the named turn with Escape and keeps the TUI available for a new message', async () => {
  const fixture = managerDaemonFixture('en');
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, 'Discuss your goal');
    await submitManagerText(tui, 'Interrupt this turn explicitly');
    await vi.waitFor(async () => expect((await fixture.state())?.turn).toMatchObject({ operationId: expect.any(String) }), { timeout: 30000 });
    const operationId = (await fixture.state())!.turn!.operationId;
    await tui.ready(operationId);
    await waitForManager(tui, getLabel('tui.ui.thinking', 'en'));
    tui.key('\x1b[27u');
    await vi.waitFor(() => expect(fixture.readObservations()).toContainEqual(expect.objectContaining({
      event: 'request', pid: tui.child.pid, command: 'abort_turn', operationId,
    })), { timeout: 30000 });
    await vi.waitFor(async () => expect((await fixture.state())?.turn).toBeNull(), { timeout: 30000 });
    await vi.waitFor(async () => expect((await fixture.state())?.interruptedMessage).toBe('Interrupt this turn explicitly'), { timeout: 30000 });
    expect(tui.child.exitCode).toBeNull();
    expect(fixture.readObservations().filter(({ event, agent }) => event === 'provider_complete' && agent === 'manager')).toEqual([]);
    fixture.release();
    await waitForManager(tui, 'Discuss your goal');
    await submitManagerText(tui, 'A new turn after Escape');
    await waitForManager(tui, 'The daemon completed this request.');
    expect((await fixture.state())?.interruptedMessage).toBeNull();
    await tui.exit();
  } finally { await fixture.cleanup(); }
});

it('removes a withdrawn standalone permission inquiry from the open menu on the same screen', async () => {
  const fixture = managerDaemonFixture('en');
  const owner = { kind: 'repository' as const, repositoryDirectory: fixture.repository };
  const inquiry = await new StandaloneInquiryStore(fixture.directory, owner).create({ body: 'Allow inspection of this repository?' });
  fixture.release();
  try {
    const tui = await fixture.start(fixture.repository, undefined);
    await waitForManager(tui, 'Discuss your goal');
    tui.key('\x12');
    await waitForManager(tui, inquiry.body);
    await new StandaloneInquiryStore(fixture.directory, owner).withdraw(inquiry.id, 'The operation is no longer needed');
    await vi.waitFor(async () => expect(await tui.frame()).not.toContain(inquiry.body), { timeout: 30000 });
    tui.key('\r');
    await tui.frame();
    expect(fixture.readObservations().filter(({ event, command }) => event === 'request' && command === 'answer_question')).toEqual([]);
    expect((await new StandaloneInquiryStore(fixture.directory, owner).get(inquiry.id)).status).toBe('withdrawn');
    await tui.exit();
  } finally { await fixture.cleanup(); }
});
