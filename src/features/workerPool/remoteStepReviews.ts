import { join } from 'node:path';
import type { RemoteStepCompleted } from '../../core/worker-pool/remoteExecutionProtocol.js';
import { sameExecution } from '../../core/worker-pool/remoteProtocol.js';
import { buildRunPaths } from '../../core/workflow/run/run-paths.js';
import { GoalStore } from '../../infra/goals/store.js';
import { appendGoalWorkLog } from '../../infra/goals/workLog.js';
import { remoteExecutionDirectory } from '../../infra/task/remoteExecutionStore.js';
import type { TaskRecord } from '../../infra/task/schema.js';
import type { TaskStore } from '../../infra/task/store.js';
import { LiveInterventionFileStore } from '../../infra/workflow/live-intervention-store.js';
import { readPrivateFileState, writePrivateFile } from '../../shared/utils/private-file.js';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';
import { createLogger } from '../../shared/utils/debug.js';
import { createManagerStepReview } from '../manager/stepReview.js';
import { readTaskSpecFile } from '../tasks/taskSpecFile.js';
import { RemoteExecutionInputSchema } from './remoteExecutionInput.js';

const log = createLogger('remote-step-review');

const MAX_CURSOR_ATTEMPTS = 3;

interface ReviewStream {
  failedWrite?: { sequence: number; attempts: number };
  sequence: number;
  review: ReturnType<typeof createManagerStepReview>;
  state: 'open' | 'closing' | 'closed';
}

export class RemoteStepReviews {
  private readonly streams = new Map<string, ReviewStream>();

  constructor(private readonly cwd: string, private readonly store: TaskStore, private readonly signal: AbortSignal) {}

  // Remote requests share a serial queue with heartbeats. Never wait for inference in that queue.
  receive(task: TaskRecord, command: RemoteStepCompleted): boolean {
    const { remote_assignment: assignment, goal_id: goalId, run_slug: slug } = task;
    if (!assignment || !goalId || !slug || task.stop_request || this.signal.aborted) return false;
    const { executionId } = assignment;
    const assertExecutionCurrent = () => {
      const current = this.store.read().tasks.find(record => record.name === task.name);
      if (current?.status !== 'running' || current.execution_id !== executionId || current.stop_request
        || current.goal_id !== goalId || current.run_slug !== slug || !current.remote_assignment
        || !sameExecution(current.remote_assignment, assignment) || current.remote_assignment.leaseExpiresAt <= Date.now()) {
        throw new Error('Remote step review assignment expired');
      }
    };
    const warn = (message: string) => {
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(5_000)]);
      void new GoalStore(this.cwd).update(goalId, goal => {
        assertExecutionCurrent();
        return appendGoalWorkLog(goal, { summary: `[warning] ${slug}: ${message}` });
      }, undefined, signal).catch(error => {
        log.warn('Unable to save remote step review warning', { error: safeExternalErrorMessage(error) });
      });
    };
    try {
      const directory = remoteExecutionDirectory(this.cwd, executionId);
      const cursor = join(directory, 'step-sequence');
      let stream = this.streams.get(executionId);
      if (!stream) {
        const root = join(directory, 'input');
        const previous = readPrivateFileState(cursor);
        const sequence = 'content' in previous ? Number(previous.content.toString('utf8')) : 0;
        if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('Invalid step sequence');
        const review = createManagerStepReview({
          projectCwd: this.cwd, goalId, signal: this.signal,
          task: task.task_dir
            ? readTaskSpecFile(buildRunPaths(root, slug).contextTaskOrderAbs)
            : RemoteExecutionInputSchema.parse(JSON.parse(readTaskSpecFile(join(root, 'execution.json'))) as unknown).task,
          live: new LiveInterventionFileStore(this.cwd, slug),
          assertExecutionCurrent,
          warn,
        });
        stream = { sequence, review, state: 'open' };
        this.streams.set(executionId, stream);
      }
      if (stream.state !== 'open') return stream.state === 'closing';
      if (command.sequence <= stream.sequence) return false;
      try {
        writePrivateFile(cursor, String(command.sequence));
        stream.sequence = command.sequence;
        stream.failedWrite = undefined;
      } catch (error) {
        const attempts = stream.failedWrite?.sequence === command.sequence ? stream.failedWrite.attempts + 1 : 1;
        stream.failedWrite = { sequence: command.sequence, attempts };
        if (attempts < MAX_CURSOR_ATTEMPTS) return true;
        if (command.step) throw error;
        // Even without a durable terminal cursor, drain reviews before the worker settles.
        warn('Remote step review terminal sequence could not be saved');
      }
      if (command.step) stream.review.accept(command.step);
      else {
        stream.state = 'closing';
        const closing = stream;
        void closing.review.finish().finally(() => { closing.state = 'closed'; });
        return true;
      }
    } catch (error) {
      warn('Remote step review failed');
      log.warn('Remote step review failed', { error: safeExternalErrorMessage(error) });
    }
    return false;
  }

  remove(executionId: string): void {
    this.streams.delete(executionId);
  }
}
