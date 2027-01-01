import type { TaskInfo, TaskListItem, TaskState } from './types.js';
import {
  toExceededTaskItem,
  toFailedTaskItem,
  toPendingTaskItem,
  toTaskInfo,
  toTaskListItem,
  toTaskState,
} from './mapper.js';
import { parseGitHubPullRequestTarget } from '../github/pull-request-target.js';
import { TaskStore } from './store.js';

export interface PreparedPrHead {
  readonly goalId: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha: string;
}

export class TaskQueryService {
  constructor(
    private readonly projectDir: string,
    private readonly tasksFile: string,
    private readonly store: TaskStore,
  ) {}

  listTasks(): TaskInfo[] {
    const state = this.store.read();
    return state.tasks
      .filter((task) => task.status === 'pending')
      .map((task) => toTaskInfo(this.projectDir, this.tasksFile, task));
  }

  listTasksForProviderPreflight(): TaskInfo[] {
    const state = this.store.read();
    return state.tasks
      .filter((task) => task.status === 'pending')
      .flatMap((task) => {
        try {
          return [toTaskInfo(this.projectDir, this.tasksFile, task)];
        } catch (error) {
          // The claim boundary records unreadable goal work as failed and notifies its manager.
          if (task.goal_id !== undefined) return [];
          throw error;
        }
      });
  }

  listPendingTaskItems(): TaskListItem[] {
    const state = this.store.read();
    return state.tasks
      .filter((task) => task.status === 'pending')
      .map((task) => toPendingTaskItem(this.projectDir, this.tasksFile, task));
  }

  listAllTaskItems(): TaskListItem[] {
    const state = this.store.read();
    return state.tasks.map((task) => toTaskListItem(this.projectDir, this.tasksFile, task));
  }

  listTaskStateItems(): TaskState[] {
    const state = this.store.read();
    return state.tasks.map((task) => toTaskState(this.tasksFile, task));
  }

  async readTaskSnapshotForSave(signal: AbortSignal | undefined, includeOrders: boolean): Promise<{ states: TaskState[]; items: TaskListItem[] }> {
    const { tasks } = await this.store.save(signal, (store) => store.read());
    return {
      states: tasks.map((task) => toTaskState(this.tasksFile, task)),
      items: includeOrders ? tasks.map((task) => toTaskListItem(this.projectDir, this.tasksFile, task)) : [],
    };
  }

  hasPreparedPrHead(target: PreparedPrHead): boolean {
    const pr = parseGitHubPullRequestTarget(target.prUrl);
    return this.store.read().tasks.some((task) => {
      if (task.status !== 'completed' || task.merge_task !== true || task.merge_until !== 'prepare'
        || task.goal_id !== target.goalId || task.pr_number !== target.prNumber || task.pr_url === undefined
        || task.branch !== target.headBranch || task.base_branch !== target.baseBranch
        || task.completion?.success !== true || task.completion.mergeOutcome !== 'prepared'
        || task.completion.preparedPrHeadSha !== target.headSha) return false;
      try { return parseGitHubPullRequestTarget(task.pr_url).url === pr.url; }
      catch { return false; } // An unreadable historical URL cannot confirm this PR.
    });
  }

  listFailedTasks(): TaskListItem[] {
    const state = this.store.read();
    return state.tasks
      .filter((task) => task.status === 'failed')
      .map((task) => toFailedTaskItem(this.projectDir, this.tasksFile, task));
  }

  listExceededTasks(): TaskListItem[] {
    const state = this.store.read();
    return state.tasks
      .filter((task) => task.status === 'exceeded')
      .map((task) => toExceededTaskItem(this.projectDir, this.tasksFile, task));
  }
}
