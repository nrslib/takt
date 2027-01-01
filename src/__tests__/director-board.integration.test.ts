import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { stringify } from 'yaml';
import type { WorkflowResumePoint } from '../core/models/types.js';
import { observeBoardGoals } from '../features/web-ui/director-board-activity.js';
import { displayInventory, type DirectorGoal } from '../features/web-ui/director-view-data.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { conversationId } from '../infra/conversations/identity.js';
import { DaemonDisplayFiles } from '../infra/daemon/displayFiles.js';
import { GoalStore } from '../infra/goals/store.js';
import * as taskProcess from '../infra/task/process.js';
import { goalRecord } from './helpers/goal-fixtures.js';

async function boardFixture() {
  const config = getGlobalConfigDir();
  const repositoryDirectory = join(config, 'project');
  const state = join(repositoryDirectory, '.takt');
  const run = join(state, 'runs', 'export-run');
  await mkdir(run, { recursive: true });
  await registerProject({ globalConfigDirectory: config, projectDirectory: repositoryDirectory, command: 'manager', managerUsed: true });
  const goal = await new GoalStore(repositoryDirectory).create(goalRecord());
  const manager = { kind: 'repository' as const, repositoryDirectory, repositoryDirectories: [repositoryDirectory] };
  const entry: DirectorGoal = { kind: 'director_goal', managerId: conversationId(manager),
    goal: { ...goal, repositoryDirectory, awaitingHumanMerge: false } };
  const inventory = { goals: [entry], managers: [manager], inquiries: [], running: false, incomplete: false };
  const date = '2026-11-02T10:00:00Z';
  const task = { name: 'Export task', goal_id: goal.id, created_at: date,
    started_at: date, completed_at: null, run_slug: 'export-run', status: 'running', execution_id: randomUUID() };
  const meta = { runSlug: 'export-run', task: 'Private task content', workflow: 'export', status: 'running', startTime: date,
    reportDirectory: '.takt/runs/export-run/reports', logsDirectory: '.takt/runs/export-run/logs' };
  const files = new DaemonDisplayFiles();
  return {
    task, repositoryDirectory,
    saveTasks: (...tasks: object[]) => writeFile(join(state, 'tasks.yaml'), stringify({ tasks })),
    saveRun: (fields: { currentStep?: string; status?: string; resume_point?: WorkflowResumePoint }) => writeFile(join(run, 'meta.json'), JSON.stringify({ ...meta, ...fields })),
    async readActivity() {
      const observed = await observeBoardGoals(inventory, config, true, files);
      return displayInventory(inventory, observed).goals[0]?.activity;
    },
  };
}

it('projects the running step from run metadata and withholds the last step after the run ends', async () => {
  const { task, saveTasks, saveRun, readActivity } = await boardFixture();
  await saveTasks(task);
  await saveRun({ currentStep: '\u001b[35mwrite-csv\u001b[0m sk-fixturesecretkey' });

  expect(await readActivity()).toMatchObject({ status: 'running', tasks: [
    { name: task.name, workflow: 'export', currentStep: 'write-csv [REDACTED]' },
  ] });

  const resumePoint: WorkflowResumePoint = {
    version: 2, iteration: 2, elapsed_ms: 10, workflow_call_invocations: {}, workflow_step_participations: {},
    stack: [
      { workflow: 'export', workflow_ref: 'export', step: 'delegate', kind: 'workflow_call', occurrence: 1, call_instance: 1 },
      { workflow: 'encode', workflow_ref: 'encode', step: 'quote-field', kind: 'agent', occurrence: 1 },
    ],
  };
  await saveRun({ currentStep: 'delegate', resume_point: resumePoint });
  expect(await readActivity()).toMatchObject({ status: 'running', tasks: [{ currentStep: 'quote-field' }] });

  await saveRun({ status: 'completed', currentStep: 'delegate', resume_point: resumePoint });
  expect(await readActivity()).toEqual({ status: 'running', tasks: [
    { id: expect.any(String), name: task.name, workflow: 'export' },
  ] });
});

it('keeps an expired remote task visible as unavailable activity', async () => {
  const { task, repositoryDirectory, saveTasks, saveRun, readActivity } = await boardFixture();
  await saveRun({ currentStep: 'write-csv' });
  const remote = { ...task, owner_pid: 12345, worker_name: 'remote', remote_assignment: {
    projectId: repositoryDirectory, taskName: task.name, workerName: 'remote', workerId: 'remote',
    registrationGeneration: randomUUID(), executionId: task.execution_id, assignmentGeneration: 1,
    requestId: 'remote-request', originalSha: 'a'.repeat(40), origin: 'https://github.com/example/project',
    branch: 'takt/example', leaseExpiresAt: Date.now() + 60_000, lastAcknowledgedLogSequence: 0, controlSequence: 0,
    workLocation: task.execution_id, retryReservation: false,
  } };
  const inspect = vi.spyOn(taskProcess, 'isStaleRunningTask').mockReturnValue(true);
  onTestFinished(() => { inspect.mockRestore(); });
  await saveTasks(remote);
  expect(await readActivity()).toMatchObject({ status: 'running', tasks: [{ name: task.name, run: { workerName: 'remote' } }] });
  expect(inspect).not.toHaveBeenCalled();

  await saveTasks({ ...remote, remote_assignment: { ...remote.remote_assignment, leaseExpiresAt: 1 } });
  expect(await readActivity()).toEqual({ status: 'unavailable' });
});

it('excludes stale local owners from Board activity while retaining running records with no PID', async () => {
  const { task, saveTasks, saveRun, readActivity } = await boardFixture();
  const inspect = vi.spyOn(taskProcess, 'isStaleRunningTask').mockReturnValue(true);
  onTestFinished(() => { inspect.mockRestore(); });
  const staleOwner = { owner_pid: 12345, owner_start_time: 'recorded start time' };
  const stale = { ...task, ...staleOwner, name: 'Stale finishing task', merge_task: true };
  const alsoStale = { ...stale, name: 'Another task from the stale owner' };
  await saveRun({ currentStep: 'write-csv' });
  await saveTasks(stale, alsoStale, task);

  expect(await readActivity()).toMatchObject({ status: 'running', tasks: [{ name: task.name, currentStep: 'write-csv' }] });
  expect(inspect).toHaveBeenCalledExactlyOnceWith(staleOwner.owner_pid, staleOwner.owner_start_time);

  await saveTasks(stale);
  expect(await readActivity()).toEqual({ status: 'unavailable' });
});
