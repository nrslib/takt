import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, watch, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import { startDaemon } from '../features/daemon/runDaemon.js';
import { daemonEntryPath } from '../features/daemon/lifecycle.js';
import { getTaktRun, listTaktTasks, tellTaktRun } from '../features/mcp/operations.js';
import { removeTaktGoalTask } from '../features/mcp/goalTaskRemovalOperations.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { writeDaemonOwner } from '../infra/daemon/owner.js';
import { installDaemonErrorLog } from '../infra/daemon/diagnostics.js';
import { BuiltinProjectHost } from '../infra/worker-pool/projectHost.js';
import { AsyncCommand } from '../infra/daemon/command.js';
import { GoalStore } from '../infra/goals/store.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TaskStore } from '../infra/task/store.js';
import { createGitEnvironment } from '../infra/task/git-environment-settings.js';
import { toTaskInfo } from '../infra/task/mapper.js';
import { getSelfProcessIdentity } from '../infra/task/process.js';
import { getProjectExecutionOwner } from '../infra/task/project-execution-lock.js';
import { packageVersion } from '../shared/package-info.js';
import { generateReportDir } from '../shared/utils/reportDir.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { readResumeReportSnapshotManifest } from '../core/workflow/run/resume-report-snapshot.js';
import { createTaskRunForceFailStorage } from '../features/tasks/list/taskRunForceFailStorage.js';
import { ControlledTurnRunner } from './helpers/controlledDaemon.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { createSessionImageAttachmentStore } from '../features/interactive/imageAttachments.js';
import { ManagerImageAttachments } from '../features/manager/imageAttachments.js';
import { withManagerImageTask } from '../features/tasks/managerImageAttachments.js';
import { ConversationImageStore } from '../infra/conversations/imageAttachments.js';
import { conversationId } from '../infra/conversations/identity.js';
import { saveEnqueuedTaskFile } from '../infra/task/enqueuedTaskFile.js';
import { readImageSaveDiagnostics, writeImageSaveProbe } from './helpers/image-save-diagnostics.js';

const inspectBuiltinProject = BuiltinProjectHost.prototype.inspect;
const startBuiltinProject = BuiltinProjectHost.prototype.start;

it.each(['quiet', 'metadata'] as const)('reports image reference updates from the real built-in worker (%s)', async (probe) => {
  const directory = getGlobalConfigDir();
  const project = mkdtempSync(join(directory, 'pool-image-'));
  const id = conversationId({ kind: 'repository', repositoryDirectory: project });
  const temporary = createSessionImageAttachmentStore(project);
  let host: BuiltinProjectHost | undefined;
  const originalNodeOptions = process.env.NODE_OPTIONS;
  try {
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: project, env: createGitEnvironment(false), stdio: 'ignore' });
    writeFileSync(join(directory, 'config.yaml'), 'provider: mock\nlanguage: en\n');
    invalidateGlobalConfigCache();
    mkdirSync(join(project, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'),
      'provider: mock\nlanguage: en\nbranch_name_strategy: romaji\nmanager:\n  auto_run: true\n');
    writeFileSync(join(project, '.takt', 'workflows', 'image-worker.yaml'),
      'name: image-worker\ninitial_step: work\nsteps:\n  - name: work\n    persona: coder\n    instruction: "{task}"\n    rules:\n      - condition: "when(true)"\n        next: COMPLETE\n');
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('worker fixture image')]);
    const source = await temporary.saveImage(png, 'image/png');
    const images = new ManagerImageAttachments({ async hasImageReference() { return false; } });
    const image = await images.prepare(project, id, randomUUID(), source.tempPath);
    const goal = await new GoalStore(project).create(goalRecord());
    const enqueued = await withManagerImageTask({
      imageRoot: project, conversationId: id, repositoryDirectory: project,
      task: `Inspect \`${image.path}\``, saveTaskFile: saveEnqueuedTaskFile,
    }, (task, save) => save(project, task, { workflow: 'image-worker', worktree: false, goalId: goal.id }));
    const preload = writeImageSaveProbe(directory, 'worker-pool-project', probe, image.path);
    process.env.NODE_OPTIONS = `--import ${JSON.stringify(preload)}`;
    const moduleUrl = pathToFileURL(join(process.cwd(), 'dist', 'infra', 'worker-pool', 'projectHost.js')).href;
    const packaged = await import(moduleUrl) as typeof import('../infra/worker-pool/projectHost.js');
    const finished: (string | undefined)[] = [];
    host = new packaged.BuiltinProjectHost(project, directory, (taskName) => { finished.push(taskName); });
    expect(await host.start(enqueued.taskName, 'builtin')).toEqual({ kind: 'started' });
    await vi.waitFor(() => expect(finished).toEqual([enqueued.taskName]), { timeout: 30_000 });
    await host.close();
    host = undefined;
    const record = new TaskStore(project).read().tasks.find((task) => task.name === enqueued.taskName);
    expect(record?.status).toBe('completed');
    if (!record?.run_slug) throw new Error('Expected the completed image task to have a run');
    const run = buildRunPaths(project, record.run_slug);
    const [workflow] = (await new ConversationImageStore(project, id).read()).workflows ?? [];
    expect(workflow?.copies).toEqual([{ root: run.runRootAbs, taskDirectory: run.contextTaskAbs }]);
    expect(readFileSync(join(run.contextTaskAbs, 'attachments', 'image-1.png'))).toEqual(png);
    expect(readImageSaveDiagnostics(directory)).toEqual(probe === 'quiet' ? [] : [
      expect.stringMatching(/^Daemon storage image-attachments attempt=1 outcome=saved lockWaitMs=0 writeMs=6000$/u),
    ]);
  } finally {
    if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = originalNodeOptions;
    try { await host?.close(); }
    finally { temporary.cleanup(); }
  }
}, 60_000);

function waitForDirectoryEvent(directory: string, name: string, requireExists = false): Promise<void> {
  return new Promise((resolve, reject) => {
    let watcher: ReturnType<typeof watch> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const target = join(directory, name);
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      watcher?.close();
      if (error === undefined) resolve();
      else reject(error);
    };
    watcher = watch(directory, (_event, filename) => {
      if (filename?.toString() !== name || (requireExists && !existsSync(target))) return;
      finish();
    });
    watcher.once('error', finish);
    timer = setTimeout(() => finish(new Error(`Timed out waiting for ${name}`)), 30_000);
    if (requireExists && existsSync(target)) finish();
  });
}

it.each([false, true])('preserves copying and sibling execution after force-fail and retry (copy released first=%s)', async (releaseFirst) => {
  const directory = getGlobalConfigDir();
  const project = mkdtempSync(join(directory, 'pool-copy-retry-'));
  const runner = new TaskRunner(project);
  let host: BuiltinProjectHost | undefined;
  const finished: (string | undefined)[] = [];
  const errors: string[] = [];
  const uninstall = installDaemonErrorLog(async (message) => { errors.push(String(message)); });
  try {
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: project, env: createGitEnvironment(false), stdio: 'ignore' });
    writeFileSync(join(directory, 'config.yaml'), 'provider: mock\n');
    invalidateGlobalConfigCache();
    mkdirSync(join(project, '.takt/workflows'), { recursive: true });
    writeFileSync(join(project, '.takt/config.yaml'), 'provider: mock\nlanguage: en\nconcurrency: 3\n');
    writeFileSync(join(project, '.takt/workflows/copy-retry.yaml'), [
      'name: copy-retry', 'initial_step: work', 'steps:', '  - name: work',
      '    persona: coder', '    instruction: "{task}"', '    rules:',
      '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'));
    const goal = await new GoalStore(project).create(goalRecord());
    const resumed = runner.addTask('retry copying reports', { workflow: 'copy-retry', worktree: false, goal_id: goal.id });
    expect(runner.claimTask(resumed.name, 'fixture').kind).toBe('claimed');
    const sourceSlug = 'retry-source';
    runner.updateRunningTaskExecution(resumed.name, { runSlug: sourceSlug });
    runner.exceedTask(resumed.name, { currentStep: 'work', newMaxSteps: 4, currentIteration: 0 });
    runner.requeueExceededTask(resumed.name);
    const source = buildRunPaths(project, sourceSlug);
    mkdirSync(source.reportsAbs, { recursive: true });
    writeFileSync(join(source.reportsAbs, 'first.md'), 'pause this report copy');
    writeFileSync(join(source.reportsAbs, 'second.md'), 'second report');
    writeFileSync(source.metaAbs, JSON.stringify({
      task: resumed.content, workflow: 'copy-retry', runSlug: sourceSlug,
      runRoot: source.runRootRel, reportDirectory: source.reportsRel,
      contextDirectory: source.contextRel, logsDirectory: source.logsRel,
      status: 'exceeded', startTime: '2026-12-06T00:00:00.000Z',
    }));
    const sibling = runner.addTask('sibling during retry', { workflow: 'copy-retry', worktree: false, goal_id: goal.id });
    const hook = join(project, 'copy-retry-hook.mjs');
    writeFileSync(hook, `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { webcrypto, randomUUID } from 'node:crypto';
import { MockProvider } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/infra/providers/mock.ts')).href)};
import { DebugLogger } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/shared/utils/debug.ts')).href)};
import { TaskRunner } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/infra/task/runner.ts')).href)};
const root = ${JSON.stringify(project)};
for (const name of ['completeTask', 'failTask']) {
  const finish = TaskRunner.prototype[name];
  TaskRunner.prototype[name] = function(result, ...args) {
    try { return finish.call(this, result, ...args); }
    finally { appendFileSync(join(root, 'terminal-attempts'), JSON.stringify({ name, task: result.task.name,
      executionId: result.task.executionId, response: result.response }) + '\\n'); }
  };
}
const writeLog = DebugLogger.prototype.writeLog;
DebugLogger.prototype.writeLog = function(level, component, message, data) {
  if (level === 'ERROR') appendFileSync(join(root, 'worker-errors'), JSON.stringify({ component, message, data }) + '\\n');
  return writeLog.call(this, level, component, message, data);
};
const wait = async name => { while (!existsSync(join(root, name))) await new Promise(resolve => setTimeout(resolve, 10)); };
const digest = webcrypto.subtle.digest.bind(webcrypto.subtle);
let paused = false;
webcrypto.subtle.digest = async (algorithm, content) => {
  if (!paused && Buffer.from(content).toString() === 'pause this report copy') {
    paused = true;
    writeFileSync(join(root, 'copy-paused'), String(process.pid));
    await wait('release-copy');
  }
  return digest(algorithm, content);
};
MockProvider.prototype.setup = config => ({ call: async prompt => {
  if (prompt.includes('sibling during retry')) {
    while (!existsSync(join(root, 'release-sibling'))) {
      appendFileSync(join(root, 'sibling-progress'), process.pid + '\\n');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } else {
    appendFileSync(join(root, 'resumed-provider'), process.pid + '\\n');
    await wait('release-provider');
  }
  return { persona: config.name, status: 'done', timestamp: new Date(), content: 'completed', sessionId: randomUUID() };
} });
`);
    vi.stubEnv('NODE_OPTIONS', `--import ${JSON.stringify(createRequire(import.meta.url).resolve('tsx/esm'))} --import ${JSON.stringify(pathToFileURL(hook).href)}`);
    const runtimeModule = pathToFileURL(join(process.cwd(), 'src/features/workerPool/builtinProjectRuntime.ts')).href;
    execFileSync(process.execPath, ['--input-type=module', '--eval', `await import(${JSON.stringify(runtimeModule)})`], {
      cwd: project, env: process.env, stdio: 'pipe', timeout: 120_000,
    });
    host = new BuiltinProjectHost(project, directory, (name) => { finished.push(name); });
    expect(await host.start(sibling.name, 'builtin')).toEqual({ kind: 'started' });
    const progress = () => readFileSync(join(project, 'sibling-progress'), 'utf8').trim().split('\n');
    await vi.waitFor(() => expect(progress().length).toBeGreaterThan(1), { timeout: 30_000 });
    const pid = Number(progress()[0]);
    expect(await host.start(resumed.name, 'builtin')).toEqual({ kind: 'started' });
    await vi.waitFor(() => expect(existsSync(join(project, 'copy-paused'))).toBe(true), { timeout: 30_000 });
    const old = runner.listTaskStateItems().find((task) => task.name === resumed.name)!;
    const oldPaths = buildRunPaths(project, old.runSlug!);
    const staging = join(oldPaths.runRootAbs, readdirSync(oldPaths.runRootAbs).find((name) => name.startsWith('.reports-inherit-tmp-'))!);
    expect(existsSync(join(staging, 'first.md'))).toBe(true);
    expect(existsSync(oldPaths.metaAbs)).toBe(false);
    if (releaseFirst) {
      writeFileSync(join(project, 'release-copy'), 'release');
      await vi.waitFor(() => expect(existsSync(join(project, 'resumed-provider'))).toBe(true));
    }
    const oldInfo = toTaskInfo(project, old.filePath, new TaskStore(project).read().tasks.find((task) => task.name === resumed.name)!);
    expect(oldInfo.data).not.toBeNull();
    const runHandle = createTaskRunForceFailStorage({ task: { ...old, content: oldInfo.content, data: oldInfo.data! }, projectDir: project,
      onWarning: (message) => { errors.push(message); } });
    if (!releaseFirst) expect(runHandle).toBeUndefined();
    await runHandle?.terminalize('force-failed during copy');
    runner.forceFailRunningTask(resumed.name, { error: 'force-failed during copy' });
    runner.requeueTask(resumed.name, ['failed'], { sourceRunSlug: sourceSlug });
    const before = progress().length;
    expect(await host.start(resumed.name, 'builtin')).toEqual({ kind: 'started' });
    await vi.waitFor(() => expect(runner.listTaskStateItems().find((task) => task.name === resumed.name)?.runSlug).not.toBe(old.runSlug));
    await vi.waitFor(() => expect(readFileSync(join(project, 'resumed-provider'), 'utf8').trim().split('\n'))
      .toHaveLength(releaseFirst ? 2 : 1));
    const retried = runner.listTaskStateItems().find((task) => task.name === resumed.name)!;
    await vi.waitFor(() => expect(progress().length).toBeGreaterThan(before));
    expect(await host.inspect()).toMatchObject({ available: true });
    expect(await host.setWaitingReasons([])).toEqual({ kind: 'updated' });
    const preserved = releaseFirst || existsSync(join(staging, 'first.md'));
    if (!releaseFirst) {
      expect(new TaskStore(project).read().tasks.find((task) => task.name === resumed.name)!.report_cleanup_run_slugs)
        .toContain(old.runSlug);
    }
    console.info('Force-fail retry before release', JSON.stringify({ releaseFirst, preserved, old, current: runner.listTaskStateItems(), errors }));
    writeFileSync(join(project, 'release-copy'), 'release');
    writeFileSync(join(project, 'release-provider'), 'release');
    await vi.waitFor(() => {
      const current = runner.listTaskStateItems().find((task) => task.name === resumed.name);
      expect(current?.status, JSON.stringify({ current, errors, finished })).toBe('completed');
      expect(finished).toContain(resumed.name);
    }, { timeout: 30_000 });
    const terminalAttempts = join(project, 'terminal-attempts');
    if (releaseFirst) {
      await vi.waitFor(() => expect(readFileSync(terminalAttempts, 'utf8')).toContain(old.executionId!), { timeout: 30_000 });
    } else {
      await vi.waitFor(() => expect(existsSync(oldPaths.reportsAbs)).toBe(true), { timeout: 30_000 });
      expect(readFileSync(terminalAttempts, 'utf8')).not.toContain(old.executionId!);
    }
    expect(preserved).toBe(true);
    expect(readFileSync(join(oldPaths.reportsAbs, 'first.md'), 'utf8')).toBe('pause this report copy');
    expect(readFileSync(join(oldPaths.reportsAbs, 'second.md'), 'utf8')).toBe('second report');
    await vi.waitFor(() => expect(progress().length).toBeGreaterThan(before));
    expect(await host.inspect()).toMatchObject({ available: true });
    expect(getProjectExecutionOwner(project)?.pid).toBe(pid);
    const current = runner.listTaskStateItems().find((task) => task.name === resumed.name)!;
    expect(current).toMatchObject({ executionId: retried.executionId, runSlug: retried.runSlug });
    expect(readResumeReportSnapshotManifest(project, current.runSlug!)?.files).toHaveLength(2);
    expect(readFileSync(join(buildRunPaths(project, current.runSlug!).reportsAbs, 'second.md'), 'utf8')).toBe('second report');
    expect(readFileSync(join(project, 'resumed-provider'), 'utf8').trim().split('\n'))
      .toHaveLength(releaseFirst ? 2 : 1);
    if (!releaseFirst) {
      await vi.waitFor(() => {
        const oldRunMeta = JSON.parse(readFileSync(oldPaths.metaAbs, 'utf8')) as { status?: string; reason?: string };
        expect(oldRunMeta.status).toBe('failed');
        expect(oldRunMeta.reason).toContain(old.executionId!);
      }, { timeout: 30_000 });
    }
    writeFileSync(join(project, 'release-sibling'), 'release');
    await vi.waitFor(() => expect(runner.listTaskStateItems().find((task) => task.name === sibling.name)?.status).toBe('completed'), { timeout: 30_000 });
    expect(errors).toEqual([]);
    expect(finished.filter((name) => name === resumed.name)).toHaveLength(1);
  } finally {
    for (const name of ['copy', 'provider', 'sibling']) writeFileSync(join(project, `release-${name}`), 'cleanup');
    try { await host?.close(); }
    finally {
      console.info('Force-fail retry terminal state', JSON.stringify({ releaseFirst, tasks: runner.listTaskStateItems(), errors,
        workerErrors: existsSync(join(project, 'worker-errors')) ? readFileSync(join(project, 'worker-errors'), 'utf8') : '',
        terminalAttempts: existsSync(join(project, 'terminal-attempts')) ? readFileSync(join(project, 'terminal-attempts'), 'utf8') : '' }));
      uninstall();
      vi.unstubAllEnvs();
      invalidateGlobalConfigCache();
      rmSync(project, { recursive: true, force: true });
    }
  }
}, 180_000);

it('keeps IPC responsive and another task progressing while resuming twenty thousand report files', async () => {
  const directory = getGlobalConfigDir();
  const project = mkdtempSync(join(directory, 'pool-large-resume-'));
  const runner = new TaskRunner(project);
  let host: BuiltinProjectHost | undefined;
  let starting: Promise<unknown> | undefined;
  const finished: (string | undefined)[] = [];
  const errors: string[] = [];
  const copyBudgetMs = 480_000;
  const overlapping = { inspect: 0, waiting: 0, start: 0 };
  const maxResponseMs = { inspect: 0, waiting: 0, start: 0 };
  const copyProgress: { elapsedMs: number; files: number }[] = [];
  let phase = 'preparing report fixture';
  const uninstallErrorLog = installDaemonErrorLog(async (message) => { errors.push(String(message)); });
  try {
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: project, env: createGitEnvironment(false), stdio: 'ignore' });
    writeFileSync(join(directory, 'config.yaml'), 'provider: mock\n');
    invalidateGlobalConfigCache();
    mkdirSync(join(project, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\nlanguage: en\nconcurrency: 3\n');
    writeFileSync(join(project, '.takt', 'workflows', 'large-resume.yaml'), [
      'name: large-resume', 'max_steps: 4', 'initial_step: work', 'steps:',
      '  - name: work', '    persona: coder', '    instruction: "{task}"',
      '    rules:', '      - condition: when(true)', '        next: COMPLETE',
    ].join('\n'));
    const goal = await new GoalStore(project).create(goalRecord());
    const resumed = runner.addTask('large inherited resume', { workflow: 'large-resume', worktree: false, goal_id: goal.id });
    expect(runner.claimTask(resumed.name, 'fixture').kind).toBe('claimed');
    const sourceSlug = 'previous-large-run';
    runner.updateRunningTaskExecution(resumed.name, { runSlug: sourceSlug });
    runner.exceedTask(resumed.name, { currentStep: 'work', newMaxSteps: 4, currentIteration: 0 });
    runner.requeueExceededTask(resumed.name);
    const source = buildRunPaths(project, sourceSlug);
    mkdirSync(source.reportsAbs, { recursive: true });
    writeFileSync(source.metaAbs, JSON.stringify({
      task: resumed.content, workflow: 'large-resume', runSlug: sourceSlug,
      runRoot: source.runRootRel, reportDirectory: source.reportsRel,
      contextDirectory: source.contextRel, logsDirectory: source.logsRel,
      status: 'exceeded', startTime: '2026-12-06T00:00:00.000Z',
    }));
    // Small files exercise directory and per-file work without a hundreds-of-MB fixture.
    const fileCount = 20_000;
    for (let group = 0; group < 100; group++) {
      const folder = join(source.reportsAbs, `group-${group}`);
      mkdirSync(folder);
      for (let index = 0; index < fileCount / 100; index++) {
        writeFileSync(join(folder, `report-${index}.md`), `${group}:${index}\n`);
      }
    }
    const abandoned = join(source.runRootAbs, `.reports-inherit-tmp-${process.ppid}-old`);
    const cleanupFileCount = 5_000;
    mkdirSync(abandoned);
    for (let index = 0; index < cleanupFileCount; index++) writeFileSync(join(abandoned, `partial-${index}`), 'partial');
    const sibling = runner.addTask('keep sibling progressing', { workflow: 'large-resume', worktree: false, goal_id: goal.id });
    const observer = runner.addTask('start during inheritance', { workflow: 'large-resume', worktree: false, goal_id: goal.id });
    const hook = join(project, 'resume-provider-hook.mjs');
    writeFileSync(hook, `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MockProvider } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/infra/providers/mock.ts')).href)};
const root = ${JSON.stringify(project)};
const cleanupPrefix = ${JSON.stringify(join(source.runRootAbs, '.reports-inherit-tmp-'))};
const wait = async name => { while (!existsSync(join(root, name))) await new Promise(resolve => setTimeout(resolve, 10)); };
const originalRm = fsPromises.rm.bind(fsPromises);
fsPromises.rm = async (path, options) => {
  if (String(path).startsWith(cleanupPrefix)) {
    writeFileSync(join(root, 'cleanup-entered'), String(path));
    await wait('release-cleanup');
  }
  await originalRm(path, options);
  if (String(path).startsWith(cleanupPrefix)) writeFileSync(join(root, 'cleanup-removed'), String(path));
};
syncBuiltinESMExports();
MockProvider.prototype.setup = config => ({ call: async prompt => {
  if (prompt.includes('keep sibling progressing')) {
    while (!existsSync(join(root, 'release-sibling'))) {
      appendFileSync(join(root, 'sibling-progress'), process.pid + '\\n');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    writeFileSync(join(root, 'sibling-finished'), String(process.pid));
  } else if (prompt.includes('large inherited resume')) {
    writeFileSync(join(root, 'resumed-provider'), String(process.pid));
  } else {
    writeFileSync(join(root, 'observer-provider'), String(process.pid));
  }
  return { persona: config.name, status: 'done', timestamp: new Date(), content: 'completed', sessionId: randomUUID() };
} });
`);
    vi.stubEnv('NODE_OPTIONS', `--import ${JSON.stringify(createRequire(import.meta.url).resolve('tsx/esm'))} --import ${JSON.stringify(pathToFileURL(hook).href)}`);
    phase = 'preparing worker modules';
    const runtimeModule = pathToFileURL(join(process.cwd(), 'src/features/workerPool/builtinProjectRuntime.ts')).href;
    // Compile the source fixture before starting the worker's real IPC deadlines.
    execFileSync(process.execPath, ['--input-type=module', '--eval', `await import(${JSON.stringify(runtimeModule)})`], {
      cwd: project, env: process.env, stdio: 'pipe', timeout: 120_000,
    });
    host = new BuiltinProjectHost(project, directory, (taskName) => { finished.push(taskName); });
    phase = 'starting sibling';
    expect(await host.start(sibling.name, 'builtin')).toEqual({ kind: 'started' });
    const progress = () => readFileSync(join(project, 'sibling-progress'), 'utf8').trim().split('\n');
    await vi.waitFor(() => expect(progress().length).toBeGreaterThan(1), { timeout: 30_000 });
    const pid = Number(progress()[0]);
    expect(getProjectExecutionOwner(project)?.pid).toBe(pid);
    const siblingSlug = runner.listTaskStateItems().find((task) => task.name === sibling.name)!.runSlug!;
    const siblingPaths = buildRunPaths(project, siblingSlug);
    const activeStaging = join(siblingPaths.runRootAbs, `.reports-inherit-tmp-${process.ppid}-active`);
    mkdirSync(activeStaging);
    writeFileSync(join(activeStaging, 'keep.md'), 'active');
    writeFileSync(join(siblingPaths.reportsAbs, 'keep.md'), 'published');
    const before = progress().length;
    const startTime = performance.now();
    phase = 'cleaning prior run';
    const cleanupStarted = waitForDirectoryEvent(project, 'cleanup-entered', true);
    starting = host.start(resumed.name, 'builtin').then((result) => {
      expect(performance.now() - startTime).toBeLessThan(30_000);
      return result;
    });
    void starting.catch(() => {});
    await cleanupStarted;
    await vi.waitFor(() => {
      const cleanupPath = readFileSync(join(project, 'cleanup-entered'), 'utf8');
      expect(cleanupPath.startsWith(join(source.runRootAbs, '.reports-inherit-tmp-'))).toBe(true);
      expect(existsSync(cleanupPath)).toBe(true);
    }, { timeout: 30_000 });
    expect(existsSync(join(abandoned, 'partial-0'))).toBe(true);
    const progressAtCleanupStart = progress().length;
    const siblingProgressed = waitForDirectoryEvent(project, 'sibling-progress');
    const sentAt = performance.now();
    expect(await host.inspect()).toMatchObject({ available: true });
    expect(performance.now() - sentAt).toBeLessThan(30_000);
    await siblingProgressed;
    expect(progress().length).toBeGreaterThan(progressAtCleanupStart);
    expect(getProjectExecutionOwner(project)?.pid).toBe(pid);
    const cleanupRemoved = waitForDirectoryEvent(project, 'cleanup-removed', true);
    writeFileSync(join(project, 'release-cleanup'), 'release');
    await cleanupRemoved;
    expect(existsSync(abandoned)).toBe(false);
    phase = 'copying reports';
    let staging = '';
    let targetSlug = '';
    await vi.waitFor(() => {
      const slug = runner.listTaskStateItems().find((task) => task.name === resumed.name)?.runSlug;
      expect(slug).toBeDefined();
      expect(slug).not.toBe(sourceSlug);
      const paths = buildRunPaths(project, slug!);
      const temporary = readdirSync(paths.runRootAbs).find((name) => name.startsWith('.reports-inherit-tmp-'));
      if (temporary !== undefined) {
        staging = join(paths.runRootAbs, temporary);
        targetSlug = slug!;
      }
      expect(staging, JSON.stringify(runner.listTaskStateItems())).not.toBe('');
    }, { timeout: 30_000, interval: 10 });
    const target = buildRunPaths(project, targetSlug);
    const copying = () => existsSync(staging) && !existsSync(join(target.reportsAbs, 'resume-artifacts.json'));
    const progressAtCopyStart = progress().length;
    let progressDuringCopy = false;
    let startedDuringCopy = 0;
    const deadline = startTime + copyBudgetMs;
    let nextProgressSample = performance.now();
    while (copying() && performance.now() < deadline) {
      if (performance.now() >= nextProgressSample) {
        try {
          const files = readdirSync(staging, { encoding: 'utf8', recursive: true })
            .filter((path) => /^report-\d+\.md$/.test(basename(path))).length;
          copyProgress.push({ elapsedMs: Math.round(performance.now() - startTime), files });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        nextProgressSample = performance.now() + 30_000;
      }
      for (const kind of ['inspect', 'waiting', 'start'] as const) {
        const during = copying();
        const ticks = progress().length;
        const sentAt = performance.now();
        let startAccepted = false;
        if (kind === 'inspect') {
          expect(await host.inspect()).toMatchObject({ available: true });
        } else if (kind === 'waiting') {
          expect(await host.setWaitingReasons([])).toEqual({ kind: 'updated' });
        } else {
          const response = await host.start(observer.name, 'builtin');
          startAccepted = response.kind === 'started';
          expect(response.kind).toMatch(/^(started|declined)$/);
        }
        const elapsedMs = performance.now() - sentAt;
        expect(elapsedMs).toBeLessThan(30_000);
        if (during && copying()) {
          overlapping[kind]++;
          maxResponseMs[kind] = Math.max(maxResponseMs[kind], elapsedMs);
          if (progress().length > ticks || progress().length > progressAtCopyStart) progressDuringCopy = true;
          expect(getProjectExecutionOwner(project)?.pid).toBe(pid);
          if (kind === 'start' && startAccepted) startedDuringCopy++;
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    expect(await starting).toEqual({ kind: 'started' });
    expect(copying()).toBe(false);
    expect(performance.now() - startTime).toBeLessThan(copyBudgetMs);
    for (const count of Object.values(overlapping)) expect(count).toBeGreaterThanOrEqual(2);
    expect(startedDuringCopy).toBeGreaterThan(0);
    expect(progressDuringCopy).toBe(true);
    expect(progress().length).toBeGreaterThan(before);
    const manifest = readResumeReportSnapshotManifest(project, targetSlug);
    expect(manifest?.files).toHaveLength(fileCount);
    for (const entry of manifest!.files) {
      expect(readFileSync(join(target.reportsAbs, entry.path), 'utf8'))
        .toBe(readFileSync(join(source.reportsAbs, entry.path), 'utf8'));
    }
    phase = 'waiting for task completion';
    await vi.waitFor(() => {
      expect(runner.listTaskStateItems().find((task) => task.name === resumed.name))
        .toMatchObject({ status: 'completed', completion: { success: true } });
      expect(Number(readFileSync(join(project, 'resumed-provider'), 'utf8'))).toBe(pid);
      expect(Number(readFileSync(join(project, 'observer-provider'), 'utf8'))).toBe(pid);
    }, { timeout: 30_000 });
    const afterCopy = progress().length;
    await vi.waitFor(() => expect(progress().length).toBeGreaterThan(afterCopy));
    writeFileSync(join(project, 'release-sibling'), 'complete');
    await vi.waitFor(() => {
      expect(runner.listTaskStateItems().find((task) => task.name === sibling.name))
        .toMatchObject({ status: 'completed', completion: { success: true } });
      expect(finished).toContain(sibling.name);
      expect(finished).toContain(resumed.name);
    }, { timeout: 30_000 });
    expect(Number(readFileSync(join(project, 'sibling-finished'), 'utf8'))).toBe(pid);
    expect(progress().every((line) => Number(line) === pid)).toBe(true);
    expect(readFileSync(join(activeStaging, 'keep.md'), 'utf8')).toBe('active');
    expect(readFileSync(join(siblingPaths.reportsAbs, 'keep.md'), 'utf8')).toBe('published');
    expect(finished).not.toContain(undefined);
    expect(errors).toEqual([]);
    console.info('Resume report inheritance verified', JSON.stringify({
      files: fileCount, pid, copyingRequests: overlapping, maxResponseMs,
      elapsedMs: Math.round(performance.now() - startTime), progressDuringCopy,
      copyBudgetMs, copyProgress,
    }));
  } catch (error) {
    console.error('Resume report inheritance failed', JSON.stringify({ phase, tasks: runner.listTaskStateItems(), errors,
      copyingRequests: overlapping, maxResponseMs, copyBudgetMs, copyProgress }));
    throw error;
  } finally {
    try {
      writeFileSync(join(project, 'release-cleanup'), 'cleanup');
      writeFileSync(join(project, 'release-sibling'), 'cleanup');
      await host?.close();
      await Promise.allSettled(starting === undefined ? [] : [starting]);
    } finally {
      uninstallErrorLog();
      vi.unstubAllEnvs();
      invalidateGlobalConfigCache();
      rmSync(project, { recursive: true, force: true });
    }
  }
}, 600_000);

it.each([
  { concurrency: undefined, settings: 'project', initial: 3 },
  { concurrency: 1, settings: 'project', initial: 3 },
  { concurrency: undefined, settings: 'global concurrency', initial: 3 },
  { concurrency: undefined, settings: 'global concurrency', initial: 1 },
  { concurrency: undefined, settings: 'global ignore_exceed', initial: 3 },
])('executes builtin work with worker concurrency=$concurrency and $settings initially $initial', async ({ concurrency, settings, initial }) => {
  const directory = getGlobalConfigDir();
  const project = mkdtempSync(join(directory, 'pool-execution-'));
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const controller = new AbortController();
  const diagnostics: { at: number; event: string; details: unknown }[] = [];
  const record = (event: string, details: unknown): void => {
    diagnostics.push({ at: Date.now(), event, details });
    if (diagnostics.length > 128) diagnostics.shift();
  };
  const uninstallErrorLog = installDaemonErrorLog(async (message) => { record('daemon error', message); });
  const inspectSpy = vi.spyOn(BuiltinProjectHost.prototype, 'inspect').mockImplementation(async function (this: BuiltinProjectHost) {
    const result = await inspectBuiltinProject.call(this);
    record('inspect', result);
    return result;
  });
  const startSpy = vi.spyOn(BuiltinProjectHost.prototype, 'start').mockImplementation(async function (this: BuiltinProjectHost, taskName, workerName) {
    record('start requested', { taskName, workerName });
    const result = await startBuiltinProject.call(this, taskName, workerName);
    record('start result', { taskName, workerName, result });
    return result;
  });
  let phase = 'setup';
  try {
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: project, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'fixture'], { cwd: project, stdio: 'ignore' });
    const globalBase = `provider: mock\nworktree_dir: ${JSON.stringify(join(project, 'clones'))}\n`;
    writeFileSync(join(directory, 'config.yaml'), globalBase
      + (settings === 'project' ? '' : `concurrency: ${initial}\nignore_exceed: false\n`)
      + (concurrency === undefined ? '' : `daemon:\n  builtin_worker:\n    concurrency: ${concurrency}\n`));
    invalidateGlobalConfigCache();
    mkdirSync(join(project, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\nlanguage: en\n'
      + (settings === 'project' ? 'concurrency: 3\n' : ''));
    writeFileSync(join(project, '.takt', 'workflows', 'pool.yaml'), 'name: pool\nmax_steps: 2\ninitial_step: work\nsteps:\n  - name: work\n    persona: coder\n    instruction: "{task}"\n    rules:\n      - condition: when(true)\n        next: COMPLETE\n');
    const hook = join(project, 'provider-hook.mjs');
    writeFileSync(hook, `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MockProvider } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/infra/providers/mock.ts')).href)};
const root = ${JSON.stringify(project)};
MockProvider.prototype.setup = config => ({ call: async (prompt) => {
  const task = /independent work (\\d)/.exec(prompt)?.[1]
    ?? (prompt.includes('iteration bound') ? 'iteration' : prompt.includes('cancel while pending') ? 'cancelled' : undefined);
  if (task !== undefined) writeFileSync(join(root, 'entered-' + task), String(process.pid));
  const enteredAt = Date.now();
  const observe = status => writeFileSync(join(root, 'provider-state-' + task + '.json'), JSON.stringify({
    task, pid: process.pid, enteredAt, at: Date.now(), status,
  }));
  observe('entered');
  // The test owns release in every exit path, including failed startup and CLI checks.
  while (!existsSync(join(root, 'release-worker')) && !existsSync(join(root, 'release-worker-' + task))) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  observe('released');
  return { persona: config.name, status: 'done', timestamp: new Date(), content: 'completed', sessionId: randomUUID() };
} });
`);
    vi.stubEnv('NODE_OPTIONS', `--import ${JSON.stringify(createRequire(import.meta.url).resolve('tsx/esm'))} --import ${JSON.stringify(pathToFileURL(hook).href)}`);
    const goal = await new GoalStore(project).create(goalRecord());
    execFileSync('git', ['branch', goal.branch], { cwd: project });
    const runner = new TaskRunner(project);
    const ordinary = runner.addTask('manual only', { workflow: 'pool', worktree: false });
    const tasks = Array.from({ length: 3 }, (_, index) => runner.addTask(`independent work ${index}`, {
      workflow: 'pool', worktree: index === 0, slug: `independent-${index}`, goal_id: goal.id, base_branch: goal.branch,
    }));
    const cancelled = runner.addTask('cancel while pending', { workflow: 'pool', worktree: false, goal_id: goal.id });
    await registerProject({ globalConfigDirectory: directory, projectDirectory: project, command: 'manager', managerUsed: true });
    const identity = getSelfProcessIdentity();
    if (identity === undefined) throw new Error('Test process identity unavailable');
    const owner = { pid: process.pid, identity, version: packageVersion, cliPath: daemonEntryPath() };
    await writeDaemonOwner(directory, owner);
    const turns = new ControlledTurnRunner();
    daemon = await startDaemon({ configDirectory: directory, owner, tokens: undefined, signal: controller.signal,
      runnerFactory(bus) { turns.bus = bus; return turns; },
    });
    const expected = concurrency ?? initial;
    phase = 'initial start';
    await vi.waitFor(() => {
      expect(readdirSync(project).filter((file) => file.startsWith('entered-')), JSON.stringify(runner.listTaskStateItems())).toHaveLength(expected);
      expect(runner.listTaskStateItems().filter((task) => task.status === 'running')).toHaveLength(expected);
    }, { timeout: 60_000 });
    const running = runner.listTaskStateItems().filter((task) => task.status === 'running');
    phase = 'initial API and CLI checks';
    const childPid = getProjectExecutionOwner(project)!.pid;
    expect(readdirSync(project).filter((file) => file.startsWith('entered-'))
      .map((file) => Number(readFileSync(join(project, file), 'utf8')))).toEqual(Array(expected).fill(childPid));
    expect(running.every((task) => task.workerName === 'builtin')).toBe(true);
    expect(getProjectExecutionOwner(project)?.pid).not.toBe(process.pid);
    const response = await listTaktTasks({ cwd: project });
    const listed = JSON.parse(firstTextContent(response.content)) as { tasks: { name: string; workerName?: string }[] };
    for (const task of running) {
      expect(listed.tasks.find((item) => item.name === task.name)?.workerName).toBe('builtin');
      await vi.waitFor(() => {
        const read = getTaktRun({ cwd: project, runSlug: task.runSlug! });
        expect(read.isError, firstTextContent(read.content)).toBeUndefined();
      });
    }
    expect((await tellTaktRun({ cwd: project, runSlug: running[0]!.runSlug!, content: 'Keep the requested scope' })).isError).toBeUndefined();
    for (const kind of ['run', 'watch']) {
      const result = spawnSync(process.execPath, [join(process.cwd(), 'dist/app/cli/index.js'), kind], {
        cwd: project, encoding: 'utf8', timeout: 15_000, env: { ...process.env, NODE_OPTIONS: '' },
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toContain('already running');
    }
    expect((await removeTaktGoalTask({ cwd: project, goalId: goal.id, taskName: cancelled.name,
      reason: 'No longer required' }, {}, controller.signal)).isError).toBeUndefined();
    writeFileSync(join(project, 'release-worker'), 'release all');
    record('release all', { phase });
    phase = 'initial completion';
    await vi.waitFor(() => {
      const saved = new TaskStore(project).read().tasks;
      expect(saved.filter((task) => tasks.some((target) => target.name === task.name)).map((task) => task.status)).toEqual(['completed', 'completed', 'completed']);
      expect(saved.find((task) => task.name === cancelled.name)).toBeUndefined();
      expect(saved.find((task) => task.name === ordinary.name)?.status).toBe('pending');
    }, { timeout: 30_000 });
    expect(readdirSync(project).filter((file) => file.startsWith('entered-'))).toHaveLength(3);
    expect(runner.listTaskStateItems().filter((task) => task.status === 'completed').every((task) =>
      task.completion?.success === true && task.workerName === 'builtin')).toBe(true);
    await vi.waitFor(() => expect(getProjectExecutionOwner(project)).toBeUndefined());
    expect(runner.listTaskStateItems().filter((task) => task.status === 'completed' && task.worktree === true).every((task) =>
      task.worktreePath !== undefined && existsSync(join(task.worktreePath, '.takt', 'runs')))).toBe(true);
    expect((await new GoalStore(project).get(goal.id)).workLog.some((entry) => entry.summary.includes('No longer required'))).toBe(true);
    if (concurrency === undefined && settings !== 'global ignore_exceed') {
      // Keep the same daemon and project child through idle config changes in both directions.
      const cycles = (initial === 3 ? [1, 3] : [3, 1]).map((limit) => ({ limit, override: undefined as number | undefined }));
      if (settings === 'global concurrency' && initial === 3) cycles.push({ limit: 1, override: 1 }, { limit: 3, override: undefined });
      for (const [cycle, { limit, override }] of cycles.entries()) {
        phase = `concurrency cycle ${limit}, override ${override}`;
        for (const file of readdirSync(project).filter((name) => name.startsWith('entered-') || name.startsWith('release-worker') || name.startsWith('provider-state-'))) {
          rmSync(join(project, file));
        }
        if (settings === 'project') {
          writeFileSync(join(project, '.takt', 'config.yaml'), `provider: mock\nlanguage: en\nconcurrency: ${limit}\nignore_exceed: false\n`);
        } else {
          writeFileSync(join(directory, 'config.yaml'), globalBase + `concurrency: ${override === undefined ? limit : 3}\nignore_exceed: false\n`);
          writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\nlanguage: en\n'
            + (override === undefined ? '' : `concurrency: ${override}\n`));
        }
        const next = Array.from({ length: 3 }, (_, index) => runner.addTask(`independent work ${index} in cycle ${cycle}`, {
          workflow: 'pool', worktree: false, slug: `cycle-${limit}-${index}`, goal_id: goal.id,
        }));
        await vi.waitFor(() => {
          expect(readdirSync(project).filter((name) => name.startsWith('entered-'))).toHaveLength(limit);
          expect(runner.listTaskStateItems().filter((task) => next.some((target) => target.name === task.name)
            && task.status === 'running')).toHaveLength(limit);
          expect(runner.listTaskStateItems().filter((task) => next.some((target) => target.name === task.name)
            && task.status === 'pending')).toHaveLength(3 - limit);
          expect(getProjectExecutionOwner(project)?.pid).toBe(childPid);
          expect(readdirSync(project).filter((file) => file.startsWith('entered-'))
            .every((file) => Number(readFileSync(join(project, file), 'utf8')) === childPid)).toBe(true);
        }, { timeout: 30_000 });
        if (limit === 1) {
          await vi.waitFor(async () => {
            const output = JSON.parse(firstTextContent((await listTaktTasks({ cwd: project })).content)) as {
              tasks: { name: string; status: string; waitingReason?: string }[] };
            expect(output.tasks.find((task) => task.name === next[1]!.name)).toMatchObject({
              status: 'pending', waitingReason: expect.stringMatching(/waiting.*worker slot.*project concurrency/i),
            });
          }, { timeout: 30_000 });
          writeFileSync(join(project, 'release-worker-0'), 'release the first slot');
          record('release first slot', { phase });
          await vi.waitFor(async () => {
            const output = JSON.parse(firstTextContent((await listTaktTasks({ cwd: project })).content)) as {
              tasks: { name: string; status: string; waitingReason?: string; workerName?: string }[] };
            const started = output.tasks.find((task) => task.name === next[1]!.name);
            expect(started).toMatchObject({ status: 'running', workerName: 'builtin' });
            expect(started?.waitingReason).toBeUndefined();
          }, { timeout: 30_000 });
        }
        writeFileSync(join(project, 'release-worker'), 'finish this group');
        record('release group', { phase });
        await vi.waitFor(() => {
          expect(runner.listTaskStateItems().filter((task) => next.some((target) => target.name === task.name))
            .map((task) => task.status)).toEqual(['completed', 'completed', 'completed']);
          expect(getProjectExecutionOwner(project)).toBeUndefined();
        }, { timeout: 30_000 });
      }
    }
    if (concurrency === undefined && settings !== 'global concurrency') {
      writeFileSync(join(project, '.takt', 'workflows', 'limited.yaml'), 'name: limited\nmax_steps: 1\ninitial_step: first\nsteps:\n  - name: first\n    persona: coder\n    instruction: "{task}"\n    rules:\n      - condition: when(true)\n        next: second\n  - name: second\n    persona: coder\n    instruction: "{task}"\n    rules:\n      - condition: when(true)\n        next: COMPLETE\n');
      const cycles = [false, true, false].map((ignore) => ({ ignore, override: undefined as boolean | undefined }));
      if (settings === 'global ignore_exceed') cycles.push({ ignore: false, override: false }, { ignore: true, override: undefined });
      for (const [cycle, { ignore, override }] of cycles.entries()) {
        phase = `iteration cycle ${ignore}, override ${override}`;
        if (settings === 'project') {
          writeFileSync(join(project, '.takt', 'config.yaml'), `provider: mock\nlanguage: en\nconcurrency: 3\nignore_exceed: ${ignore}\n`);
        } else {
          writeFileSync(join(directory, 'config.yaml'), globalBase + `concurrency: 3\nignore_exceed: ${override === undefined ? ignore : true}\n`);
          writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\nlanguage: en\n'
            + (override === undefined ? '' : `ignore_exceed: ${override}\n`));
        }
        const task = runner.addTask(`iteration bound cycle ${cycle} ${ignore}`, { workflow: 'limited', worktree: false, goal_id: goal.id });
        await vi.waitFor(() => {
          const saved = runner.listTaskStateItems().find((item) => item.name === task.name)!;
          expect(saved.status).toBe(ignore ? 'completed' : 'exceeded');
          expect(saved.completion).toMatchObject({ success: ignore, interrupted: false,
            workflowResult: ignore ? 'completed' : 'exceeded' });
          expect(getProjectExecutionOwner(project)).toBeUndefined();
        }, { timeout: 30_000 });
        expect(Number(readFileSync(join(project, 'entered-iteration'), 'utf8'))).toBe(childPid);
      }
    }
  } catch (error) {
    console.error('Builtin worker execution failed', JSON.stringify({
      phase, concurrency, settings, initial, diagnostics,
      tasks: new TaskRunner(project).listTaskStateItems(),
      owner: getProjectExecutionOwner(project),
      providers: readdirSync(project).filter((file) => file.startsWith('provider-state-'))
        .map((file) => ({ file, state: readFileSync(join(project, file), 'utf8') })),
    }));
    throw error;
  } finally {
    try {
      writeFileSync(join(project, 'release-worker'), 'cleanup');
      controller.abort();
      await daemon?.close();
    } finally {
      inspectSpy.mockRestore();
      startSpy.mockRestore();
      uninstallErrorLog();
      vi.unstubAllEnvs();
      invalidateGlobalConfigCache();
      rmSync(project, { recursive: true, force: true });
    }
  }
}, 180_000);

it('keeps distinct cycle run names in the same second beside an existing previous run', () => {
  const directory = mkdtempSync(join(getGlobalConfigDir(), 'cycle-run-names-'));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-11-18T11:41:14.000Z'));
    const iterationRuns = [false, true, false, false, true]
      .map((ignore, cycle) => generateReportDir(`iteration bound cycle ${cycle} ${ignore}`));
    expect(new Set(iterationRuns).size).toBe(iterationRuns.length);
    const previous = join(directory, iterationRuns[0]!);
    mkdirSync(previous);
    mkdirSync(join(directory, iterationRuns[2]!));
    expect(existsSync(previous)).toBe(true);
    expect(readdirSync(directory)).toHaveLength(2);
    const concurrentRuns = Array.from({ length: 4 }, (_, cycle) =>
      Array.from({ length: 3 }, (_, index) => generateReportDir(`independent work ${index} in cycle ${cycle}`))).flat();
    expect(new Set(concurrentRuns).size).toBe(concurrentRuns.length);
  } finally {
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('executes a saved PR merge task through the daemon and persists its completion on builtin', async () => {
  const directory = getGlobalConfigDir();
  const project = mkdtempSync(join(directory, 'pool-pr-execution-'));
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const controller = new AbortController();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git('init', '--initial-branch=main');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'fixture');
    const record = goalRecord();
    git('branch', record.branch);
    const sha = git('rev-parse', 'HEAD');
    const remote = join(project, 'remote.git');
    git('clone', '--bare', project, remote);
    git('remote', 'add', 'origin', 'git@github.com:example/project.git');
    const gitConfig = join(project, 'gitconfig');
    writeFileSync(gitConfig, `[url "file://${remote}"]\n  insteadOf = git@github.com:example/project.git\n`);
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig);
    writeFileSync(join(directory, 'config.yaml'), `provider: mock\nworktree_dir: ${JSON.stringify(join(project, 'clones'))}\ndaemon:\n  builtin_worker:\n    concurrency: 1\n`);
    invalidateGlobalConfigCache();
    mkdirSync(join(project, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(project, '.takt', 'config.yaml'), 'provider: mock\n');
    writeFileSync(join(project, '.takt', 'workflows', 'pool-merge.yaml'), 'name: pool-merge\ninitial_step: done\nsteps:\n  - name: done\n    mode: system\n    rules:\n      - condition: when(true)\n        next: COMPLETE\n');
    const prUrl = 'https://github.com/example/project/pull/42';
    const goal = await new GoalStore(project).create({ ...record, status: 'awaiting_merge',
      pullRequest: { number: 42, url: prUrl }, completion: { goalBranch: record.branch, goalSha: sha,
        targetBranch: record.integrationBranch, summary: 'ready', instructions: [],
        changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } },
    });
    const runner = new TaskRunner(project);
    const task = await runner.enqueuePrMergeTask({ goalId: goal.id, prNumber: 42, prUrl,
      headBranch: goal.branch, baseBranch: goal.integrationBranch, headSha: sha,
      headRepositoryUrl: remote, headRepositoryPushUrls: [remote], method: 'squash', workflow: 'pool-merge',
      worktreePath: join(project, 'clones', 'merge'), threatCheckMaxDiffBytes: 1024,
    });
    const hook = join(project, 'github-hook.mjs');
    writeFileSync(hook, `
import { GitHubProvider } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/infra/github/GitHubProvider.ts')).href)};
GitHubProvider.prototype.checkCliStatus = () => ({ available: true });
GitHubProvider.prototype.fetchPrDetails = async () => (${JSON.stringify({ number: 42, headBranch: goal.branch,
      baseBranch: goal.integrationBranch, headSha: sha, headRepositoryUrl: remote, headRepositoryPushUrls: [remote], sameRepository: true })});
GitHubProvider.prototype.fetchPrStatus = async () => ({ merged: true, headSha: ${JSON.stringify(sha)} });
`);
    vi.stubEnv('NODE_OPTIONS', `--import ${JSON.stringify(createRequire(import.meta.url).resolve('tsx/esm'))} --import ${JSON.stringify(pathToFileURL(hook).href)}`);
    const command = new AsyncCommand();
    const executeCommand = command.run.bind(command);
    vi.spyOn(AsyncCommand.prototype, 'run').mockImplementation(async (request, options) => {
      if (request.executable !== 'gh') return executeCommand(request, options);
      return { code: 0, signal: null, truncated: false, stderr: Buffer.alloc(0), stdout: Buffer.from(JSON.stringify({
        number: 42, url: prUrl, state: 'OPEN', headRefName: goal.branch, baseRefName: goal.integrationBranch, mergeable: 'MERGEABLE',
      })) };
    });
    await registerProject({ globalConfigDirectory: directory, projectDirectory: project, command: 'manager', managerUsed: true });
    const identity = getSelfProcessIdentity();
    if (identity === undefined) throw new Error('Test process identity unavailable');
    const owner = { pid: process.pid, identity, version: packageVersion, cliPath: daemonEntryPath() };
    await writeDaemonOwner(directory, owner);
    const turns = new ControlledTurnRunner();
    daemon = await startDaemon({ configDirectory: directory, owner, tokens: undefined, signal: controller.signal,
      runnerFactory(bus) { turns.bus = bus; return turns; },
    });
    await vi.waitFor(() => {
      const saved = runner.listTaskStateItems().find((item) => item.name === task.name)!;
      expect(saved, JSON.stringify(saved)).toMatchObject({ status: 'completed', mergeTask: true, workerName: 'builtin',
        completion: { success: true, mergeOutcome: 'merged' }, runSlug: expect.any(String) });
    }, { timeout: 20_000 });
    const saved = new TaskStore(project).read().tasks[0]!;
    expect(saved.worker_name).toBe('builtin');
    expect(saved.owner_pid).toBeNull();
    expect(getTaktRun({ cwd: project, runSlug: saved.run_slug! }).isError).toBeUndefined();
  } finally {
    controller.abort();
    await daemon?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(project, { recursive: true, force: true });
  }
});
