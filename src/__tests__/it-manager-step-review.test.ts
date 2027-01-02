import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from './helpers/daemon-turn.js';
import { executeIsolatedStructuredInternalAgent } from '../agents/agent-usecases.js';
import type { StepSource } from '../core/workflow/step-completion.js';
import { bindManagerStepReview, createStepReviewWarningRecorder } from '../features/manager/stepReview.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { loadTemplate } from '../shared/prompts/index.js';
import { GoalStore } from '../infra/goals/store.js';
import { LiveInterventionFileStore } from '../infra/workflow/live-intervention-store.js';
import * as privateFiles from '../shared/utils/private-file.js';
import { runPrivateFileExclusiveAsync } from '../shared/utils/private-file-lock.js';
import { sendStepCompletion } from '../features/workerPool/remoteTaskExecutor.js';
import { RemoteStepReviews } from '../features/workerPool/remoteStepReviews.js';
import { RemoteTaskLifecycle } from '../infra/task/remoteTaskLifecycle.js';
import { TaskRecordSchema } from '../infra/task/schema.js';
import { TaskLifecycleService } from '../infra/task/taskLifecycleService.js';
import { TaskStore } from '../infra/task/store.js';
import { remoteExecutionDirectory } from '../infra/task/remoteExecutionStore.js';
import { RemoteAssignmentSchema, executionIdentity } from '../core/worker-pool/remoteProtocol.js';
import { RemoteExecutionCommandSchema } from '../core/worker-pool/remoteExecutionProtocol.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';

vi.mock('../agents/agent-usecases.js', () => ({ executeIsolatedStructuredInternalAgent: vi.fn() }));

const judge = vi.mocked(executeIsolatedStructuredInternalAgent);
const response = { persona: 'manager', status: 'done' as const, timestamp: new Date(), content: '' };
const deviation = { ...response, structuredOutput: { decision: 'correct', evidence: 'Added GitHub integration', correction: 'Remove integration' } };
const aligned = { ...response, structuredOutput: { decision: 'continue', evidence: '', correction: '' } };

describe('Manager step review', () => {
  let projectCwd: string;
  let goals: GoalStore;
  let live: LiveInterventionFileStore;
  let engine: EventEmitter;
  const assertExecutionCurrent = vi.fn<() => void>();
  const warn = vi.fn();
  const start = (signal = new AbortController().signal) => bindManagerStepReview(engine, {
    projectCwd, goalId, runSlug: 'test-run', task: 'read local goals', live, assertExecutionCurrent, warn, signal,
  });
  const complete = (content: string) => engine.emit('step:complete', { name: 'implement' }, { ...response, content }, '', 'implement', []);

  beforeEach(async () => {
    vi.resetAllMocks();
    projectCwd = mkdtempSync(join(tmpdir(), 'takt-step-review-'));
    goals = new GoalStore(projectCwd);
    await goals.create(goalRecord());
    writeFileSync(join(projectCwd, '.takt', 'config.yaml'), 'provider: mock\nlanguage: en\n');
    live = new LiveInterventionFileStore(projectCwd, 'test-run');
    engine = new EventEmitter();
  });
  afterEach(() => rmSync(projectCwd, { recursive: true, force: true }));

  it('sends the project runtime prompt and goal evidence, issuing and recording only one correction', async () => {
    writeFileSync(join(getGlobalConfigDir(), 'runtime.yaml'), 'version: 1\nmanager:\n  prompt:\n    event:\n      step-end: Global runtime instruction\n');
    writeFileSync(join(projectCwd, '.takt', 'runtime.yaml'), 'version: 1\nmanager:\n  prompt:\n    event:\n      step-end: Check scope\n');
    judge.mockResolvedValue(deviation);
    const finish = start();
    complete('added external lookup');
    await vi.waitFor(() => expect(goals.getSync(goalId).workLog).toHaveLength(1));
    complete('still external');
    await finish();
    const [prompt, body] = judge.mock.calls[0]!;
    expect(prompt).toBe('Check scope');
    expect(JSON.parse(body)).toMatchObject({ agreement: { objective: goalRecord().objective }, task: 'read local goals',
      steps: [{ name: 'implement', content: 'added external lookup' }] });
    expect(live.read().instructions).toHaveLength(1);
    expect(live.read().instructions[0]!.content).toContain('Remove integration');
    expect(goals.getSync(goalId).workLog[0]!.summary).toContain('Added GitHub integration');
  });

  it('keeps both parallel completions and their own report evidence in one judgment', async () => {
    const source: EventEmitter & StepSource = Object.assign(engine, {
      enableReportReviewEvidence: () => ({ id }: { id?: string }) => id === undefined ? undefined : {
        reportsAtCompletion: [{
          report: `${id}.md`, execution: { id, producer: id, order: 1, completionOrder: 2 },
          excerpt: `Evidence for ${id}`, truncated: false,
        }],
        reportsAtPreviousCompletion: [],
        declaredInputs: [],
      },
    });
    judge.mockResolvedValue(aligned);
    const finish = bindManagerStepReview(source, {
      projectCwd, goalId, runSlug: 'test-run', task: 'read local goals', live, assertExecutionCurrent, warn,
      signal: new AbortController().signal,
    });
    const branch = (name: string) => source.emit('parallel:step_complete', { name }, response, '', 'parallel', [], { id: name });
    branch('alpha');
    branch('beta');
    await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(1));
    branch('gamma');
    await finish();

    const [first, second] = judge.mock.calls.map(([, input]) => JSON.parse(input));
    expect(first.steps.map((step: { name: string }) => step.name)).toEqual(['alpha', 'beta']);
    expect(first.reports).toEqual(['alpha', 'beta'].map((producer, stepIndex) => ({
      stepIndex,
      evidence: {
        reportsAtCompletion: [expect.objectContaining({
          execution: expect.objectContaining({ producer }), excerpt: `Evidence for ${producer}`,
        })],
        reportsAtPreviousCompletion: [],
        declaredInputs: [],
      },
    })));
    expect(second.steps).toEqual([expect.objectContaining({ name: 'gamma' })]);
    expect(second.reports).toEqual([expect.objectContaining({
      stepIndex: 0, evidence: expect.objectContaining({
        reportsAtCompletion: [expect.objectContaining({ excerpt: 'Evidence for gamma' })],
      }),
    })]);
  });

  it.each([
    { decision: 'resolved', evidence: 'Removed external lookup', expected: 2 },
    { decision: 'continue', evidence: '', expected: 1 },
    { decision: 'resolved', evidence: '', expected: 1 },
  ])('only releases duplicate suppression with evidence of resolution ($decision, $evidence)', async ({ decision, evidence, expected }) => {
    judge.mockResolvedValueOnce(deviation).mockResolvedValueOnce({ ...response,
      structuredOutput: { decision, evidence, correction: '' } }).mockResolvedValue(deviation);
    const finish = start();
    complete('outside scope');
    await vi.waitFor(() => expect(live.read().issuedTotal).toBe(1));
    complete(evidence || 'no evidence');
    await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(2));
    expect(JSON.parse(judge.mock.calls[1]![1]).lastCorrection).toBe('Remove integration');
    complete('outside scope again');
    await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(3));
    await finish();
    expect(live.read().issuedTotal).toBe(expected);
    expect(goals.getSync(goalId).workLog).toHaveLength(expected);
  });

  function runningLocalTask() {
    const executionId = randomUUID();
    const store = new TaskStore(projectCwd);
    store.update(() => ({ tasks: [TaskRecordSchema.parse({ name: 'task', content: 'local goals', status: 'running',
      created_at: new Date().toISOString(), started_at: new Date().toISOString(), completed_at: null, goal_id: goalId,
      owner_pid: process.pid, execution_id: executionId, run_slug: 'test-run' })] }));
    const lifecycle = new TaskLifecycleService(projectCwd, store.getTasksFilePath(), store);
    assertExecutionCurrent.mockImplementation(() => lifecycle.assertCurrentTaskExecution('task', executionId));
    return { executionId, store, lifecycle };
  }

  it('rejects local corrections after a saved stop request even before the monitor fires', async () => {
    const { executionId, store, lifecycle } = runningLocalTask();
    judge.mockImplementation(async () => {
      lifecycle.requestTaskStop(goalId, 'task', executionId);
      return deviation;
    });
    const finish = start();
    complete('first');
    await vi.waitFor(() => expect(judge).toHaveBeenCalledOnce());
    expect(store.read().tasks[0]?.stop_request?.execution_id).toBe(executionId);
    complete('after stop');
    await finish();
    expect(judge).toHaveBeenCalledOnce();
    expect(live.read().issuedTotal).toBe(0);
    expect(goals.getSync(goalId).workLog).toEqual([]);
  });

  it.each(['stop', 'abort', 'reassign'])('retains an issued instruction during a concurrent %s', async change => {
    const { executionId, store, lifecycle } = runningLocalTask();
    const controller = new AbortController();
    const version = goals.getSync(goalId).acceptanceCriteriaVersion;
    judge.mockResolvedValue(deviation);
    const finish = start(controller.signal);
    await runPrivateFileExclusiveAsync(join(projectCwd, '.takt', 'goal-execution.lock'), async () => {
      complete('outside scope');
      await vi.waitFor(() => expect(live.read().issuedTotal).toBe(1));
      if (change === 'reassign') {
        store.update(current => ({ tasks: current.tasks.map(task => ({ ...task, execution_id: randomUUID() })) }));
      } else {
        lifecycle.requestTaskStop(goalId, 'task', executionId);
        if (change === 'abort') controller.abort();
      }
    });
    await finish();
    const history = goals.getSync(goalId).workLog;
    expect(history).toHaveLength(1);
    expect(history[0]?.summary).toContain(`agreement v${version}, instruction #1`);
    expect(history[0]?.summary).toContain('Added GitHub integration');
    expect(live.read().issuedTotal).toBe(1);
  });

  it('records the concern if the workflow closes while issuing the instruction', async () => {
    judge.mockResolvedValue(deviation);
    const issue = live.issue.bind(live);
    vi.spyOn(live, 'issue').mockImplementationOnce(async (...args) => {
      await live.recordTerminal('completed');
      return issue(...args);
    });
    const finish = start();
    complete('outside scope');
    await vi.waitFor(() => expect(live.issue).toHaveBeenCalled());
    await finish();
    expect(live.read().issuedTotal).toBe(0);
    expect(goals.getSync(goalId).workLog).toHaveLength(1);
  });

  it('yields on the goal lock and records the original agreement version for an issued correction', async () => {
    const version = goals.getSync(goalId).acceptanceCriteriaVersion;
    judge.mockResolvedValue(deviation);
    const finish = start();
    await runPrivateFileExclusiveAsync(join(projectCwd, '.takt', 'goal-execution.lock'), async () => {
      complete('outside scope');
      await vi.waitFor(() => expect(live.read().issuedTotal).toBe(1));
      expect(warn).not.toHaveBeenCalled();
    });
    await goals.update(goalId, goal => ({ ...goal, acceptanceCriteriaVersion: goal.acceptanceCriteriaVersion + 1 }));
    await finish();
    const record = goals.getSync(goalId).workLog[0];
    expect(record?.summary).toContain(`v${version}`);
    expect(record?.summary).toContain('Added GitHub integration');
    expect(record?.summary).toContain('Remove integration');
  });

  it('discards an unsent finding after a goal revision', async () => {
    const result = deferred<typeof deviation>();
    judge.mockReturnValue(result.promise);
    const finish = start();
    complete('outside scope');
    await vi.waitFor(() => expect(judge).toHaveBeenCalledOnce());
    await goals.update(goalId, goal => ({ ...goal, acceptanceCriteriaVersion: goal.acceptanceCriteriaVersion + 1 }));
    result.resolve(deviation);
    await finish();
    expect(live.read().issuedTotal).toBe(0);
    expect(goals.getSync(goalId).workLog).toEqual([]);
  });

  it('validates bounded remote completion messages without allowing worker-selected goals', () => {
    const command = { kind: 'step-completed', sequence: 1,
      step: { name: 'test', status: 'done', content: 'checked', path: [], truncated: false } };
    expect(RemoteExecutionCommandSchema.safeParse(command).success).toBe(true);
    expect(RemoteExecutionCommandSchema.safeParse({ ...command, goalId }).success).toBe(false);
    expect(RemoteExecutionCommandSchema.safeParse({ ...command, step: { ...command.step, content: 'a'.repeat(8193) } }).success).toBe(false);
  });

  function remoteFixture() {
    const executionId = randomUUID();
    const assignment = RemoteAssignmentSchema.parse({ workerId: 'worker', workerName: 'worker', registrationGeneration: randomUUID(),
      projectId: projectCwd, taskName: 'task', executionId, assignmentGeneration: 1, requestId: 'claim',
      originalSha: 'a'.repeat(40), origin: '/unused', branch: 'result', leaseExpiresAt: Date.now() + 60_000,
      lastAcknowledgedLogSequence: 0, controlSequence: 0, workLocation: null, retryReservation: false });
    const store = new TaskStore(projectCwd);
    const directory = remoteExecutionDirectory(projectCwd, executionId);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'input-manifest.json'),
      JSON.stringify({ version: 1, runSlug: 'test-run', directories: [], files: [] }), { mode: 0o600 });
    mkdirSync(join(directory, 'input'));
    writeFileSync(join(directory, 'input', 'execution.json'), JSON.stringify({
      version: 1, runSlug: 'test-run', task: 'original assignment', taskConfig: { workflow: 'test' },
      hasTaskSpec: false, openCode: {}, project: {}, global: {}, projectTrace: {}, globalTrace: {}, runtime: { profileOrigins: [] },
    }));
    writeFileSync(join(projectCwd, 'task.md'), 'edited after assignment');
    store.update(() => ({ tasks: [TaskRecordSchema.parse({ name: 'task', content_file: 'task.md', status: 'running',
      created_at: new Date().toISOString(), started_at: new Date().toISOString(), completed_at: null, goal_id: goalId,
      remote_assignment: assignment, execution_id: executionId, run_slug: 'test-run' })] }));
    const reviews = new RemoteStepReviews(projectCwd, store, new AbortController().signal);
    const lifecycle = new RemoteTaskLifecycle(projectCwd, store, vi.fn(), vi.fn(), undefined, reviews.receive.bind(reviews));
    const request = { kind: 'execution' as const, assignment: executionIdentity(assignment), now: Date.now() };
    const command = { kind: 'step-completed' as const, sequence: 1,
      step: { name: 'implement', status: 'done', content: 'external lookup', path: [], truncated: false } };
    return { directory, assignment, lifecycle, request, command };
  }

  it('retries failed step cursor writes and drains accepted reviews even if the terminal write keeps failing', async () => {
    const { directory, lifecycle, request, command } = remoteFixture();
    const cursor = join(directory, 'step-sequence');
    judge.mockResolvedValue(aligned);
    await lifecycle.request({ ...request, command }, vi.fn());
    await vi.waitFor(() => expect(judge).toHaveBeenCalledOnce());
    rmSync(cursor);
    mkdirSync(cursor);
    const next = { ...command, sequence: 2 };
    const last = deferred<typeof aligned>();
    judge.mockReturnValueOnce(last.promise);
    let attempts = 0;
    await sendStepCompletion({ request: async notification => {
      expect(notification).toEqual(next);
      const reply = await lifecycle.request({ ...request, command: notification }, vi.fn());
      if (reply.kind !== 'execution') throw new Error('Missing execution response');
      if (++attempts === 1) rmSync(cursor, { recursive: true });
      return reply.response;
    } }, next, AbortSignal.timeout(3_000));
    expect(attempts).toBe(2);
    await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(2));
    rmSync(cursor);
    mkdirSync(cursor);
    const end = { ...request, command: { ...command, sequence: 3, step: null } };
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(lifecycle.request(end, vi.fn())).resolves.toMatchObject({ response: { pending: true } });
    }
    last.resolve(aligned);
    await vi.waitFor(async () => {
      await expect(lifecycle.request(end, vi.fn())).resolves.toMatchObject({ response: { pending: false } });
    });
    expect(judge).toHaveBeenCalledTimes(2);
  });

  it('checks validated remote results once and delivers corrections through the assigned run controls', async () => {
    const { assignment, lifecycle, request, command } = remoteFixture();
    judge.mockResolvedValue(deviation);
    await expect(lifecycle.request({ ...request, now: assignment.leaseExpiresAt, command }, vi.fn())).rejects.toThrow(/assignment/);
    await lifecycle.request({ ...request, command }, vi.fn());
    await lifecycle.request({ ...request, command }, vi.fn());
    await vi.waitFor(() => expect(live.read().issuedTotal).toBe(1));
    const result = await lifecycle.request({ ...request, command: { kind: 'controls', acknowledgedSequence: 0 } }, vi.fn());
    expect(result).toMatchObject({ response: { controls: [{ kind: 'tell', instructionId: 1 }] } });
    expect(judge).toHaveBeenCalledOnce();
    expect(JSON.parse(judge.mock.calls[0]![1]).task).toBe('original assignment');
    judge.mockRejectedValue(new Error('sensitive provider detail'));
    await lifecycle.request({ ...request, command: { ...command, sequence: 2 } }, vi.fn());
    await vi.waitFor(() => expect(goals.getSync(goalId).workLog[1]?.summary).toContain('Manager step review failed'));
    expect(goals.getSync(goalId).workLog[1]?.summary).not.toContain('sensitive provider detail');
    const last = deferred<typeof deviation>();
    judge.mockReturnValueOnce(last.promise);
    await lifecycle.request({ ...request, command: { ...command, sequence: 3 } }, vi.fn());
    const finish = lifecycle.request({ ...request, command: { ...command, sequence: 4, step: null } }, vi.fn());
    last.resolve({ ...deviation, structuredOutput: { ...deviation.structuredOutput, correction: 'Stop' } });
    await expect(finish).resolves.toMatchObject({ response: { pending: true } });
    await vi.waitFor(() => expect(goals.getSync(goalId).workLog).toHaveLength(3));
    await vi.waitFor(async () => {
      const ack = await lifecycle.request({ ...request, command: { ...command, sequence: 4, step: null } }, vi.fn());
      expect(ack).toMatchObject({ response: { pending: false } });
    });
    expect(live.read().issuedTotal).toBe(1);
  });

  it.each(['ja', 'en'] as const)('uses the internal %s step review prompt with no override', async (language) => {
    writeFileSync(join(projectCwd, '.takt', 'config.yaml'), `provider: mock\nlanguage: ${language}\n`);
    judge.mockResolvedValue(aligned);
    const finish = start();
    complete('implementation evidence');
    await finish();
    expect(judge.mock.calls[0]![0]).toBe(loadTemplate('manager/instructions/step_review', language).trim());
  });

  it.each(['facet', 'runtime'] as const)('applies the global step review %s at its documented priority', async (source) => {
    const root = source === 'facet' ? getGlobalConfigDir() : join(projectCwd, '.takt');
    const directory = join(root, 'facets', 'instructions');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'manager-step-review.md'), 'File instruction');
    if (source === 'runtime') {
      writeFileSync(join(getGlobalConfigDir(), 'runtime.yaml'), 'version: 1\nmanager:\n  prompt:\n    event:\n      step-end: Global runtime instruction\n');
    }
    judge.mockResolvedValue(aligned);
    const finish = start();
    complete('implementation evidence');
    await finish();
    expect(judge.mock.calls[0]![0]).toBe(source === 'facet' ? 'File instruction' : 'Global runtime instruction');
  });

  it('checks every repeated completion without sending an outdated decision while the run advances', async () => {
    const first = deferred<typeof deviation>();
    judge.mockReturnValueOnce(first.promise).mockResolvedValue(aligned);
    const finish = start();
    complete('first');
    await vi.waitFor(() => expect(judge).toHaveBeenCalledOnce());
    complete('second');
    complete('third');
    first.resolve(deviation);
    await finish();
    const inputs = judge.mock.calls.map(([, body]) => JSON.parse(body));
    expect(inputs[1].steps.map((step: { content: string }) => step.content)).toEqual(['second', 'third']);
    expect(live.read().instructions).toEqual([]);
    expect(goals.getSync(goalId).workLog).toEqual([]);
  });

  it('uses the dedicated instruction facet and records a final deviation without sending to a closed run', async () => {
    const global = join(getGlobalConfigDir(), 'facets', 'instructions');
    mkdirSync(global, { recursive: true });
    writeFileSync(join(global, 'manager-step-review.md'), 'Global check instruction');
    const directory = join(projectCwd, '.takt', 'facets', 'instructions');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'manager-step-review.md'), 'Check local constraints');
    judge.mockResolvedValue(deviation);
    const finish = start();
    await live.recordTerminal('completed');
    complete('external lookup');
    await finish();
    expect(judge.mock.calls[0]![0]).toBe('Check local constraints');
    expect(live.read().instructions).toEqual([]);
    expect(goals.getSync(goalId).workLog[0]!.summary).toContain('Added GitHub integration');
  });

  it('records a failed batch without retrying stale input after an agreement change', async () => {
    judge.mockImplementationOnce(async () => {
      await goals.update(goalId, goal => ({ ...goal, acceptanceCriteriaVersion: goal.acceptanceCriteriaVersion + 1 }));
      throw new Error('unavailable');
    });
    const finish = start();
    const names = Array.from({ length: 40 }, (_, i) => 'a'.repeat(510) + String(i).padStart(2, '0'));
    for (const name of names) engine.emit('step:complete', { name }, response, '', name, []);
    await finish();
    expect(judge).toHaveBeenCalledOnce();
    const warnings = goals.getSync(goalId).workLog.map(entry => entry.summary).join('\n');
    for (const name of names) expect(warnings).toContain(name);
  });

  it('waits for a failed judgment warning before releasing task ownership', async () => {
    judge.mockRejectedValue(new Error('unavailable'));
    const finish = start();
    let done: Promise<void>;
    let finished = false;
    await runPrivateFileExclusiveAsync(join(projectCwd, '.takt', 'goal-execution.lock'), async () => {
      complete('first');
      done = finish().then(() => { finished = true; });
      await vi.waitFor(() => expect(warn).toHaveBeenCalled());
      expect(finished).toBe(false);
    });
    await done!;
    expect(goals.getSync(goalId).workLog[0]?.summary).toContain('implement');
  });

  it('does not save a retried warning after losing execution ownership', async () => {
    const writes = vi.spyOn(privateFiles, 'writePrivateFile').mockImplementationOnce(() => {
      assertExecutionCurrent.mockImplementation(() => { throw new Error('Task execution was superseded'); });
      throw Object.assign(new Error('Temporary file write failed'), { code: 'EIO' });
    });
    const signal = new AbortController().signal;
    const record = createStepReviewWarningRecorder({ projectCwd, goalId, runSlug: 'test-run', assertExecutionCurrent, signal });
    try {
      await record('warning for a superseded run', signal);
      expect(writes).toHaveBeenCalledTimes(2);
      expect(goals.getSync(goalId).workLog).toEqual([]);
    } finally { writes.mockRestore(); }
  });

  it.each([false, true])('rechecks execution ownership after a retried review save (issued: %s)', async (issued) => {
    const { store } = runningLocalTask();
    if (!issued) await live.recordTerminal('completed');
    const write = privateFiles.writePrivateFile;
    let attempts = 0;
    const writes = vi.spyOn(privateFiles, 'writePrivateFile').mockImplementation((path, ...args) => {
      if (basename(path) === 'goal.json' && ++attempts === 1) {
        store.update(current => ({ tasks: current.tasks.map(task => ({ ...task, execution_id: randomUUID() })) }));
        throw Object.assign(new Error('Temporary goal write failed'), { code: 'EIO' });
      }
      return write(path, ...args);
    });
    judge.mockResolvedValue(deviation);
    const finish = start();
    try {
      complete('outside scope');
      await vi.waitFor(() => expect(attempts).toBeGreaterThan(0));
      await finish();
      expect(attempts).toBe(2);
      expect(live.read().issuedTotal).toBe(issued ? 1 : 0);
      const history = goals.getSync(goalId).workLog;
      if (issued) expect(history.map(entry => entry.summary)).toEqual([expect.stringContaining('instruction #1')]);
      else expect(history).toEqual([]);
    } finally {
      await finish();
      writes.mockRestore();
    }
  });

  it('bounds the final wait and discards a late response even when the provider ignores cancellation', async () => {
    const result = deferred<typeof deviation>();
    judge.mockReturnValue(result.promise);
    const finish = start();
    complete('external lookup');
    await vi.waitFor(() => expect(judge).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    try {
      const done = finish();
      await vi.runAllTimersAsync();
      await done;
      expect(judge.mock.calls[0]![3].abortSignal?.aborted).toBe(true);
      result.resolve(deviation);
      await vi.runAllTimersAsync();
      expect(live.read().instructions).toEqual([]);
      expect(goals.getSync(goalId).workLog).toHaveLength(1);
      expect(goals.getSync(goalId).workLog[0]?.summary).toContain('implement');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a failed judgment with the same step before issuing one correction', async () => {
    judge.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(deviation);
    const finish = start();
    complete('outside scope');
    await vi.waitFor(() => expect(live.read().issuedTotal).toBe(1));
    await finish();
    expect(judge).toHaveBeenCalledTimes(2);
    expect(JSON.parse(judge.mock.calls[1]![1]).steps).toEqual([
      expect.objectContaining({ content: 'outside scope' }),
    ]);
    expect(goals.getSync(goalId).workLog).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not retry a failed judgment after the task loses ownership', async () => {
    judge.mockImplementationOnce(async () => {
      assertExecutionCurrent.mockImplementation(() => { throw new Error('different execution'); });
      throw new Error('unavailable');
    });
    const finish = start();
    complete('first');
    await finish();
    expect(judge).toHaveBeenCalledOnce();
    expect(live.read().issuedTotal).toBe(0);
  });

  it('keeps reviewing after failure and rechecks execution ownership before sending', async () => {
    judge.mockResolvedValueOnce({ ...response, status: 'error' })
      .mockRejectedValueOnce(new Error('sensitive provider detail'))
      .mockImplementation(async () => {
        assertExecutionCurrent.mockImplementation(() => { throw new Error('different execution'); });
        return deviation;
      });
    const finish = start();
    complete('first');
    await vi.waitFor(() => expect(goals.getSync(goalId).workLog[0]?.summary).toContain('implement'));
    expect(goals.getSync(goalId).workLog[0]?.summary).not.toContain('sensitive provider detail');
    complete('second');
    await finish();
    expect(judge).toHaveBeenCalledTimes(3);
    expect(JSON.parse(judge.mock.calls[2]![1]).steps).toEqual([expect.objectContaining({ content: 'second' })]);
    expect(live.read().instructions).toEqual([]);
    expect(goals.getSync(goalId).workLog).toHaveLength(1);
  });
});
