import { readWorkspaceRegistry } from '../config/global/workspaceRegistry.js';
import { withWorkspaceEpicLock } from '../epics/lock.js';
import type { EpicMember } from '../epics/schema.js';
import { assertGoalHasNoEpicReferences } from '../epics/service.js';
import { TaskDeletionService } from '../task/taskDeletionService.js';
import { isGoalFinished } from './activity.js';
import { deleteGoalEvents } from './events.js';
import { GoalStore } from './store.js';
import type { Goal } from './schema.js';
import type { MeasureSaveWrite } from '../daemon/lock.js';

interface GoalDeletionOptions {
  signal: AbortSignal;
  validateGoal?: (goal: Goal) => void;
  withAssignmentLock(action: (measureWrite: MeasureSaveWrite) => Promise<void>): Promise<void>;
}

/**
 * Branches, run directories and clones of failed tasks are kept; only the goal, its task records and its saved manager events are removed.
 * `managerWorkspaceId` is the workspace of the manager that deletes the goal; a repository manager has none.
 */
export async function deleteFinishedGoal(
  cwd: string,
  goalId: string,
  globalConfigDirectory: string,
  managerWorkspaceId: string | undefined,
  options?: GoalDeletionOptions,
): Promise<void> {
  const goal: EpicMember = { repositoryDirectory: cwd, goalId };
  const remove = async (measureWrite: MeasureSaveWrite): Promise<void> => {
    await assertNoWorkspaceEpicReferences(globalConfigDirectory, goal);
    await deleteGoalRecords(cwd, goalId, options, measureWrite);
  };
  const removeFromAssignment = (measureEpicWrite: MeasureSaveWrite = (write) => write()) => options === undefined
    ? remove(measureEpicWrite)
    : options.withAssignmentLock((measureAssignmentWrite) => remove((write) => measureEpicWrite(() => measureAssignmentWrite(write))));
  if (managerWorkspaceId === undefined) {
    await removeFromAssignment();
    return;
  }
  // リポジトリをワークスペースから外す処理と同じく Epic を先にロックする。
  // Epic 参照はロックを取った後に全ワークスペースを確認する。
  await withWorkspaceEpicLock(globalConfigDirectory, managerWorkspaceId, removeFromAssignment);
}

// ワークスペースから外したリポジトリのゴールも、元のワークスペースの完了・中止したエピックが参照し続ける。
async function assertNoWorkspaceEpicReferences(globalConfigDirectory: string, goal: EpicMember): Promise<void> {
  for (const workspace of await readWorkspaceRegistry(globalConfigDirectory)) {
    await assertGoalHasNoEpicReferences({ globalConfigDirectory, workspaceId: workspace.id }, goal);
  }
}

async function deleteGoalRecords(cwd: string, goalId: string, options: GoalDeletionOptions | undefined,
  measureWrite: MeasureSaveWrite): Promise<void> {
  await new GoalStore(cwd).delete(goalId, (goal, tasks) => {
    options?.signal.throwIfAborted();
    if (!isGoalFinished(goal)) throw new Error('Only a completed or aborted goal can be deleted');
    options?.validateGoal?.(goal);
    new TaskDeletionService(tasks).deleteFinishedGoalTasks(goalId, measureWrite);
    // ゴールのディレクトリより先に消し、途中で失敗してもゴールが残って削除をやり直せるようにする。
    deleteGoalEvents(cwd, goalId);
  }, options?.signal);
}
