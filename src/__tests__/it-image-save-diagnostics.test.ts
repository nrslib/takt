import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it, vi } from 'vitest';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { createSessionImageAttachmentStore } from '../features/interactive/imageAttachments.js';
import { ManagerImageAttachments } from '../features/manager/imageAttachments.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { ConversationImageStore } from '../infra/conversations/imageAttachments.js';
import { conversationId } from '../infra/conversations/identity.js';
import { GoalStore } from '../infra/goals/store.js';
import { TaskStore } from '../infra/task/store.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { readImageSaveDiagnostics, writeImageSaveProbe, type ImageSaveProbe } from './helpers/image-save-diagnostics.js';
import { managerDaemonFixture } from './helpers/manager-daemon-tui.js';

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('private test image'),
]);

async function createImageTask(probe: ImageSaveProbe) {
  const fixture = managerDaemonFixture('en', []);
  const directory = realpathSync(fixture.directory);
  const project = realpathSync(fixture.repository);
  const id = conversationId({ kind: 'repository', repositoryDirectory: project });
  const store = new ConversationImageStore(project, id);
  await registerProject({ globalConfigDirectory: directory, projectDirectory: project, command: 'manager', managerUsed: true });
  const goal = await new GoalStore(project).create(goalRecord());
  execFileSync('git', ['update-ref', `refs/heads/${goal.branch}`, 'HEAD'], { cwd: project, stdio: 'pipe' });
  const workflows = join(project, '.takt', 'workflows');
  mkdirSync(workflows, { recursive: true });
  writeFileSync(join(project, '.takt', 'config.yaml'),
    'provider: mock\nlanguage: en\nbranch_name_strategy: romaji\nmanager:\n  auto_run: false\n  workflows: [inspect-image]\n');
  writeFileSync(join(workflows, 'inspect-image.yaml'),
    'name: inspect-image\ninitial_step: inspect\nsteps:\n  - name: inspect\n    persona: coder\n    instruction: "{task}"\n    rules:\n      - condition: "when(true)"\n        next: COMPLETE\n');
  const temporary = createSessionImageAttachmentStore(project);
  const images = new ManagerImageAttachments({ async hasImageReference() { return false; } });
  const image = await temporary.saveImage(png, 'image/png')
    .then((source) => images.prepare(project, id, randomUUID(), source.tempPath))
    .finally(() => temporary.cleanup());
  const preload = writeImageSaveProbe(directory, 'mcp', probe, image.path);
  const env = {
    ...getDefaultEnvironment(), HOME: join(directory, 'home'), TAKT_CONFIG_DIR: directory,
    NO_UPDATE_NOTIFIER: '1',
  };
  const client = new Client({ name: 'image-save-diagnostics', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', preload, join(process.cwd(), 'dist/app/mcp/index.js'), '--tool-set', 'manager'],
    cwd: project, env, stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  try {
    await client.connect(transport);
    const result = await client.callTool({
      name: 'takt_enqueue_goal_task',
      arguments: { cwd: project, goalId: goal.id, purpose: 'Inspect screenshot', workflow: 'inspect-image',
        task: `Inspect private task body \`${image.path}\`` },
    });
    expect(result.isError, `${JSON.stringify(result.content)}\n${stderr}`).toBeUndefined();
  } finally {
    await client.close();
  }
  const tasks = new TaskStore(project).read().tasks;
  expect(tasks).toHaveLength(1);
  const [task] = tasks;
  expect(task?.status).toBe('pending');
  const references = (await store.read()).workflows;
  expect(references).toHaveLength(1);
  expect(references?.[0]?.imageIds).toEqual([image.id]);
  const taskDir = join(project, task!.task_dir!);
  expect(readFileSync(join(taskDir, 'attachments', 'image-1.png'))).toEqual(png);
  expect(existsSync(join(taskDir, '.manager-images.json'))).toBe(true);
  return { directory, env, project, store, image };
}

function expectedDiagnostic(writeMs: number) {
  return `Daemon storage image-attachments attempt=1 outcome=saved lockWaitMs=0 writeMs=${writeMs}`;
}

it.each(['quiet', 'copy', 'read', 'task-metadata', 'log-error'] as const)(
  'reports image task saves from standalone Manager MCP (%s)', async (probe) => {
    const { directory } = await createImageTask(probe);
    if (probe !== 'quiet') expect(readFileSync(join(directory, 'image-save-probed'), 'utf8')).toBe(`${probe}\n`);
    if (probe === 'log-error') expect(existsSync(join(directory, 'image-save-log-failed'))).toBe(true);
    const messages = probe === 'copy' || probe === 'task-metadata' ? [expectedDiagnostic(6000)] : [];
    expect(readImageSaveDiagnostics(directory)).toEqual(messages);
  }, 60_000,
);

it.each([
  ['run', 'quiet'], ['run', 'metadata'], ['watch', 'quiet'], ['watch', 'metadata'],
] as const)('reports image reference updates from real takt %s (%s)', async (command, probe) => {
  const { directory, env, project, store, image } = await createImageTask('quiet');
  const preload = writeImageSaveProbe(directory, 'cli', probe, image.path);
  const child = spawn(process.execPath, ['--import', preload, join(process.cwd(), 'dist/app/cli/index.js'), command], {
    cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const tasks = new TaskStore(project);
  try {
    if (command === 'watch') {
      await vi.waitFor(() => {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(output);
        expect(tasks.read().tasks[0]?.status, output).toBe('completed');
      }, { timeout: 30_000 });
      expect(child.kill('SIGINT')).toBe(true);
    }
    await vi.waitFor(() => expect(child.exitCode ?? child.signalCode, output).not.toBeNull(), { timeout: 30_000 });
    expect(await closed, output).toEqual({ code: 0, signal: null });
    const [record] = tasks.read().tasks;
    expect(record?.status, output).toBe('completed');
    if (!record?.run_slug || !record.worktree_path) throw new Error('Expected the completed image task to have a worktree run');
    const references = (await store.read()).workflows;
    expect(references).toHaveLength(1);
    const run = buildRunPaths(record.worktree_path, record.run_slug);
    expect(references?.[0]?.copies).toEqual([{ root: run.runRootAbs, taskDirectory: run.contextTaskAbs }]);
    expect(readFileSync(join(run.contextTaskAbs, 'attachments', 'image-1.png'))).toEqual(png);
    if (probe === 'metadata') expect(readFileSync(join(directory, 'image-save-probed'), 'utf8')).toBe('metadata\n');
    expect(readImageSaveDiagnostics(directory)).toEqual(probe === 'quiet' ? [] : [expectedDiagnostic(6000)]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}, 90_000);
