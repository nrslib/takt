import { TaskRunner } from '../../task/index.js';
import { resolveCommandInput } from './system-command-input.js';
import { commitAndPushEffect, type SystemStepServicesWithPrSummary } from './system-pr-code-effects.js';
import type {
  WorkflowEffect,
  WorkflowState,
  WorkflowSystemInput,
} from '../../../core/models/types.js';
import type {
  SystemStepInputResolutionContext,
  SystemStepServices,
  SystemStepServicesOptions,
} from '../../../core/workflow/system/system-step-services.js';
import { validateSystemEffectPayload } from '../../../core/workflow/system/system-step-effect-runner.js';
import {
  fetchExistingPr,
  fetchIssueContext,
  fetchPrContext,
  resolveCurrentBranch,
} from './system-git-context.js';
import {
  commentPrEffect,
  closePrEffect,
  mergePrEffect,
} from './system-pr-effects.js';
import { enqueueTaskEffect } from './system-enqueue-effect.js';
import { resolveConflictsWithAiEffect, syncWithRootEffect } from './system-sync-effects.js';
import { resolveIssueListInput, resolveIssueSelectionInput } from './system-issue-input-resolver.js';
import { resolvePrListInput, resolvePrSelectionInput, resolvePrStatusInput } from './system-pr-input-resolver.js';
import { prCiStatusOptions, resolvePrCiFailure, rerunCiEffect } from './system-pr-ci.js';

function listQueueTasks(projectCwd: string) {
  return new TaskRunner(projectCwd).listAllTaskItems();
}

function buildTaskQueueContext(tasks: ReturnType<typeof listQueueTasks>) {
  const counts = {
    pending_count: 0,
    running_count: 0,
    completed_count: 0,
    failed_count: 0,
    exceeded_count: 0,
    pr_failed_count: 0,
  };

  for (const task of tasks) {
    const key = `${task.kind}_count` as keyof typeof counts;
    if (key in counts) {
      counts[key] += 1;
    }
  }

  return {
    exists: tasks.length > 0,
    total_count: tasks.length,
    ...counts,
    items: tasks.map((task) => ({
      task_name: task.name,
      kind: task.kind,
      issue: task.issueNumber,
      pr: task.prNumber,
    })),
  };
}

function resolveTaskQueueInput(
  input: Extract<WorkflowSystemInput, { type: 'task_queue_context' }>,
  options: SystemStepServicesOptions,
) {
  const tasks = listQueueTasks(options.projectCwd);
  if (input.exclude_current_task !== true) {
    return buildTaskQueueContext(tasks);
  }

  const runSlug = options.taskContext?.runSlug;
  if (!runSlug) {
    throw new Error('task_queue_context.exclude_current_task requires current task run slug');
  }

  return buildTaskQueueContext(tasks.filter((task) => task.runSlug !== runSlug));
}

function resolveInput(
  options: SystemStepServicesOptions,
  input: WorkflowSystemInput,
  state?: WorkflowState,
  stepName?: string,
  resolutionContext?: SystemStepInputResolutionContext,
): unknown {
  switch (input.type) {
    case 'command':
      if (state === undefined) throw new Error('Command system input requires workflow state');
      return resolveCommandInput(input, options, state);
    case 'pr_status':
      return resolvePrStatusInput(options, input, state,
        resolutionContext?.prStatusFetchOptions ?? { signal: options.abortSignal });
    case 'pr_ci_failure':
      return resolvePrCiFailure(options, input, state,
        resolutionContext?.prStatusFetchOptions ?? { signal: options.abortSignal });
    case 'task_context':
      return options.task.length > 0
        ? { exists: true, body: options.task }
        : { exists: false };
    case 'branch_context': {
      const resolvedBranch = resolveCurrentBranch(options.cwd);
      if (resolvedBranch.error) {
        throw new Error(`Failed to resolve current branch: ${resolvedBranch.error}`);
      }
      return resolvedBranch.branch ? { exists: true, name: resolvedBranch.branch } : { exists: false };
    }
    case 'pr_context': {
      if (options.prExecutionContext) {
        const pr = fetchPrContext(options.projectCwd, options.prExecutionContext.prNumber, options.gitProvider);
        return { exists: true, number: pr.number, url: pr.url, branch: pr.headRefName,
          baseBranch: pr.baseRefName, title: pr.title, body: pr.body };
      }
      const resolvedBranch = resolveCurrentBranch(options.cwd);
      if (resolvedBranch.error) {
        throw new Error(`Failed to resolve current branch: ${resolvedBranch.error}`);
      }
      if (!resolvedBranch.branch) {
        return { exists: false };
      }
      const existingPr = fetchExistingPr(options.projectCwd, resolvedBranch.branch, options.gitProvider);
      if (!existingPr) {
        return { exists: false, branch: resolvedBranch.branch };
      }
      const pr = fetchPrContext(options.projectCwd, existingPr.number, options.gitProvider);
      return {
        exists: true,
        number: pr.number,
        url: pr.url,
        branch: pr.headRefName,
        baseBranch: pr.baseRefName,
        title: pr.title,
        body: pr.body,
      };
    }
    case 'issue_context': {
      const issueNumber = options.taskContext?.issueNumber;
      if (issueNumber == null) {
        return { exists: false };
      }
      const issue = fetchIssueContext(options.projectCwd, issueNumber, options.gitProvider);
      return {
        exists: true,
        number: issue.number,
        title: issue.title,
        body: issue.body,
        labels: issue.labels,
        comments: issue.comments,
      };
    }
    case 'task_queue_context': {
      return resolveTaskQueueInput(input, options);
    }
    case 'issue_list':
      return resolveIssueListInput(input, options.projectCwd, options.gitProvider, resolutionContext);
    case 'issue_selection':
      return resolveIssueSelectionInput(
        input,
        options.projectCwd,
        options.gitProvider,
        state,
        stepName,
        resolutionContext,
      );
    case 'pr_list':
      return resolvePrListInput(input, options.projectCwd, options.gitProvider, resolutionContext);
    case 'pr_selection':
      return resolvePrSelectionInput(
        input,
        options.projectCwd,
        options.gitProvider,
        state,
        stepName,
        resolutionContext,
      );
  }
}

function finalReviewStatus(options: SystemStepServicesOptions, state: WorkflowState) {
  for (const [name, context] of [...state.systemContexts].reverse()) {
    const step = options.workflowSteps?.find(candidate => candidate.name === name);
    for (const input of [...(step?.systemInputs ?? [])].reverse()) {
      if (input.type !== 'pr_status' || (input.rerun_from === undefined && input.recheck_caccia_from === undefined)) continue;
      if (!Object.hasOwn(context, input.as)) continue;
      return {
        input,
        recheck: async () => {
          const status = await resolvePrStatusInput(options, input, state, { signal: options.abortSignal });
          if (status.hasLateCodeRabbitReviewThreads) {
            throw new Error('New CodeRabbit review threads arrived during manager final review');
          }
          return status;
        },
      };
    }
  }
  return undefined;
}

async function runEffect(
  options: SystemStepServicesWithPrSummary,
  effect: WorkflowEffect,
  payload: Record<string, unknown>,
  state: WorkflowState,
): Promise<Record<string, unknown>> {
  switch (effect.type) {
    case 'rerun_ci':
      return rerunCiEffect(options, payload, state);
    case 'caccia':
      if (!options.cacciaService) throw new Error('Caccia execution service is required');
      return options.cacciaService.execute(payload.pr as number);
    case 'commit_and_push':
      return commitAndPushEffect(options, payload as Parameters<typeof commitAndPushEffect>[1]);
    case 'enqueue_task':
      return enqueueTaskEffect(options, payload as Parameters<typeof enqueueTaskEffect>[1]);
    case 'comment_pr': {
      const comment = payload as Parameters<typeof commentPrEffect>[1];
      const onPreparationComment = options.finalReview?.onPreparationComment;
      if (options.finalReview && onPreparationComment && options.isPreparationComment?.()) {
        const observed = finalReviewStatus(options, state);
        const rerun = observed && prCiStatusOptions(observed.input, state, {}).rerun;
        // Only an accepted rerun pins a head. Otherwise review the clone HEAD against the live PR.
        return options.finalReview.run(comment.pr, rerun?.headSha, reviewedHead => {
          const result = commentPrEffect(options, comment);
          if (result.success === true) onPreparationComment(reviewedHead, rerun?.headSha === reviewedHead ? rerun : undefined);
          return result;
        }, observed?.recheck);
      }
      return commentPrEffect(options, comment);
    }
    case 'sync_with_root': {
      const result = await syncWithRootEffect(options, payload as Parameters<typeof syncWithRootEffect>[1]);
      const concurrency = options.prExecutionContext?.mergeConcurrency;
      if (concurrency === undefined) return result;
      return { ...result,
        resyncCount: Math.max(0, (state.stepIterations.get(state.currentStep) ?? 1) - 1),
        resyncLimit: Math.max(2, concurrency - 1),
      };
    }
    case 'resolve_conflicts_with_ai':
      return resolveConflictsWithAiEffect(options, payload as Parameters<typeof resolveConflictsWithAiEffect>[1]);
    case 'merge_pr': {
      const merge = payload as Parameters<typeof mergePrEffect>[1];
      if (!options.finalReview) return mergePrEffect(options, merge);
      return options.finalReview.run(merge.pr, merge.head_sha,
        head => mergePrEffect(options, { pr: merge.pr, head_sha: head }), finalReviewStatus(options, state)?.recheck);
    }
    case 'close_pr':
      return closePrEffect(options, payload as Parameters<typeof closePrEffect>[1]);
  }
}

export class DefaultSystemStepServices implements SystemStepServices {
  constructor(private readonly options: SystemStepServicesWithPrSummary) {}

  resolveSystemInput = (
    input: WorkflowSystemInput,
    state?: WorkflowState,
    stepName?: string,
    resolutionContext?: SystemStepInputResolutionContext,
  ): unknown => {
    return resolveInput(this.options, input, state, stepName, resolutionContext);
  };

  executeEffect = async (
    effect: WorkflowEffect,
    payload: Record<string, unknown>,
    state: WorkflowState,
  ): Promise<Record<string, unknown>> => {
    validateSystemEffectPayload(effect, payload);
    return runEffect(this.options, effect, payload, state);
  };
}

export function createDefaultSystemStepServices(
  options: SystemStepServicesWithPrSummary,
): SystemStepServices {
  return new DefaultSystemStepServices(options);
}
