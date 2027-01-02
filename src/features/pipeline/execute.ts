import { basename } from 'node:path';
import { loadGlobalConfig, loadProjectConfig, resolveConfigValues } from '../../infra/config/index.js';
import { resolveWorkflowSystemCommandsForProject } from '../../infra/config/loaders/workflowNormalizationPolicies.js';
import { info, error, status, blankLine } from '../../shared/ui/index.js';
import { createLogger, getErrorMessage, getSlackWebhookUrl, sendSlackNotification, buildSlackRunSummary, generateRunId } from '../../shared/utils/index.js';
import type { SlackTaskDetail } from '../../shared/utils/index.js';
import type { PipelineExecutionOptions } from '../tasks/index.js';
import {
  EXIT_ISSUE_FETCH_FAILED,
  EXIT_WORKFLOW_FAILED,
  EXIT_GIT_OPERATION_FAILED,
  EXIT_PR_CREATION_FAILED,
} from '../../shared/exitCodes.js';
import {
  resolveTaskContent,
  resolveExecutionContext,
  runWorkflow,
  commitAndPush,
  buildCommitMessage,
  type ExecutionContext,
  type TaskContent,
} from './steps.js';
import { GitHubProvider } from '../../infra/github/GitHubProvider.js';
import { prepareGithubTaskImages } from '../tasks/githubImages.js';
import { prepareTaskSpecDirectory, cleanupPreparedTaskSpec } from '../tasks/attachments.js';
import { resolveTaskSpecForExecution, type ResolvedTaskSpec } from '../tasks/execute/taskSpecContext.js';
import { generateExecutionReportDir } from '../../core/workflow/run/run-slug.js';
import { beginRunSummary, readPublishedPrSummaryHead, saveCompletedRunSummary, savePublishedPrSummary } from '../../infra/pr-summary/service.js';
import { submitPullRequest } from './prSubmission.js';
import { sanitizeTerminalText } from '../../shared/utils/text.js';
import {
  createLoopAnalysisPublicationCoordinator,
  settleLoopAnalysisPublication,
} from '../tasks/execute/loopAnalysisPublication.js';
import { runLinkedMergeSafely } from '../merge/index.js';
import { runLinkedCacciaSafely } from '../caccia/linked.js';

export type { PipelineExecutionOptions };

const log = createLogger('pipeline');

interface PipelineOutcome {
  exitCode: number;
  result: PipelineResult;
}

async function preparePipelineTaskSpec(
  cwd: string,
  execCwd: string,
  taskContent: TaskContent,
): Promise<{ task: string; taskSpec?: ResolvedTaskSpec; cleanup?: () => void }> {
  const source = taskContent.prReview !== undefined ? { prReview: taskContent.prReview }
    : taskContent.issue !== undefined ? { issue: taskContent.issue } : undefined;
  if (!(taskContent.gitProvider instanceof GitHubProvider) || source === undefined) {
    return { task: taskContent.task };
  }
  const images = await prepareGithubTaskImages(cwd, source);
  let preparedSpec: ReturnType<typeof prepareTaskSpecDirectory> | undefined;
  const cleanup = (): void => {
    process.off('exit', cleanup);
    if (preparedSpec !== undefined) {
      cleanupPreparedTaskSpec(preparedSpec.taskDir);
      preparedSpec = undefined;
    }
  };
  try {
    if (images.attachments.length === 0) return { task: images.task };
    preparedSpec = prepareTaskSpecDirectory(cwd, images.task, images.attachments);
    process.once('exit', cleanup);
    const reportDirName = generateExecutionReportDir(execCwd, images.task);
    const taskSpec = resolveTaskSpecForExecution(cwd, execCwd, preparedSpec.taskDirRelative, reportDirName);
    return { task: taskSpec.taskPrompt, taskSpec, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  } finally {
    images.cleanup();
  }
}

async function runPipeline(options: PipelineExecutionOptions): Promise<PipelineOutcome> {
  const { cwd, workflow, autoPr, skipGit } = options;
  const pipelineConfig = resolveConfigValues(cwd, ['pipeline']).pipeline;

  const buildResult = (overrides: Partial<PipelineResult> = {}): PipelineResult => ({
    success: false, workflow, issueNumber: options.issueNumber, ...overrides,
  });

  const taskContent = resolveTaskContent(options);
  if (!taskContent) return { exitCode: EXIT_ISSUE_FETCH_FAILED, result: buildResult() };

  const workflowSystemCommandsPolicy = taskContent.prBranch && !options.createWorktree && !options.skipGit
    ? resolveWorkflowSystemCommandsForProject(loadGlobalConfig(), loadProjectConfig(cwd))
    : undefined;
  let context: ExecutionContext;
  try {
    context = await resolveExecutionContext(
      cwd,
      taskContent.task,
      options,
      pipelineConfig,
      taskContent.prBranch,
      taskContent.prBaseBranch,
    );
  } catch (err) {
    error(`Failed to prepare execution environment: ${getErrorMessage(err)}`);
    return { exitCode: EXIT_GIT_OPERATION_FAILED, result: buildResult() };
  }

  const autoPrBranch = autoPr && !skipGit ? context.branch : undefined;
  const loopAnalysisPublication = autoPrBranch
    ? createLoopAnalysisPublicationCoordinator(autoPrBranch)
    : undefined;
  const preparedTask = await preparePipelineTaskSpec(cwd, context.execCwd, taskContent);
  try {
    const summaryBase = taskContent.prReview === undefined && !autoPrBranch
      ? await beginRunSummary(cwd, context.execCwd)
      : undefined;
    log.info('Pipeline workflow execution starting', { workflow, branch: context.branch, skipGit, issueNumber: options.issueNumber });
    const workflowResult = await runWorkflow(
      cwd,
      workflow,
      preparedTask.task,
      context.execCwd,
      options,
      context,
      loopAnalysisPublication,
      preparedTask.taskSpec,
      workflowSystemCommandsPolicy,
    );
    if (!workflowResult.success) return { exitCode: EXIT_WORKFLOW_FAILED, result: buildResult({ branch: context.branch }) };
    const summaryRun = { task: preparedTask.taskSpec?.orderContent ?? preparedTask.task,
      runDirectory: workflowResult.runDirectory, reportDirectory: workflowResult.reportDirectory };

    if (!skipGit && context.branch) {
      const existingUrl = taskContent.prReview?.url;
      const selection = { number: options.prNumber };
      const previousHead = existingUrl === undefined || autoPr ? undefined : await readPublishedPrSummaryHead(cwd, existingUrl, selection);
      const commitMessage = buildCommitMessage(pipelineConfig, taskContent.issue, options.task);
      if (!await commitAndPush(context.execCwd, cwd, context.branch, commitMessage, context.isWorktree)) {
        return { exitCode: EXIT_GIT_OPERATION_FAILED, result: buildResult({ branch: context.branch }) };
      }
      if (existingUrl !== undefined && previousHead !== undefined) {
        await savePublishedPrSummary({ cwd, executionDirectory: context.execCwd, url: existingUrl, previousHead, waitForPreviousHead: true,
          selection, headBranch: context.branch, baseBranch: context.baseBranch, run: summaryRun });
      }
    }

    let prUrl: string | undefined;
    if (autoPrBranch) {
      prUrl = submitPullRequest(cwd, autoPrBranch, context.baseBranch, taskContent, workflow, pipelineConfig, options);
      if (!prUrl) return { exitCode: EXIT_PR_CREATION_FAILED, result: buildResult({ branch: context.branch }) };
      await savePublishedPrSummary({
        cwd, executionDirectory: context.execCwd, url: prUrl, headBranch: autoPrBranch, baseBranch: context.baseBranch,
        selection: { repo: options.repo }, run: summaryRun,
      });
      const display = {
        outputMode: options.outputMode ?? 'terminal',
        taskPrefix: options.taskPrefix,
        taskColorIndex: options.taskColorIndex,
        taskDisplayLabel: options.taskDisplayLabel,
      };
      await runLinkedCacciaSafely(cwd, prUrl, workflowResult.workflowHasCaccia, undefined, display);
      await runLinkedMergeSafely(cwd, prUrl, undefined, display);
    } else if (autoPr && skipGit) {
      info('--auto-pr is ignored when --skip-git is specified (no push was performed)');
    }
    if (summaryBase !== undefined && workflowResult.runDirectory !== undefined) {
      await saveCompletedRunSummary({ ...summaryRun, cwd, executionDirectory: context.execCwd,
        base: summaryBase, runId: basename(workflowResult.runDirectory) });
    }

    blankLine();
    const safeWorkflow = sanitizeTerminalText(workflow);
    const issueStatus = taskContent.issue
      ? `#${taskContent.issue.number} "${sanitizeTerminalText(taskContent.issue.title)}"`
      : 'N/A';
    const branchStatus = context.branch ? sanitizeTerminalText(context.branch) : '(current)';
    status('Issue', issueStatus);
    status('Branch', branchStatus);
    status('Workflow', safeWorkflow);
    status('Result', 'Success', 'green');

    return { exitCode: 0, result: buildResult({ success: true, branch: context.branch, prUrl }) };
  } finally {
    try {
      preparedTask.cleanup?.();
    } finally {
      settleLoopAnalysisPublication(loopAnalysisPublication);
    }
  }
}
export async function executePipeline(options: PipelineExecutionOptions): Promise<number> {
  const startTime = Date.now();
  const runId = generateRunId();
  let pipelineResult: PipelineResult = { success: false, workflow: options.workflow, issueNumber: options.issueNumber };

  try {
    const outcome = await runPipeline(options);
    pipelineResult = outcome.result;
    return outcome.exitCode;
  } finally {
    await notifySlack(runId, startTime, pipelineResult);
  }
}

interface PipelineResult {
  success: boolean;
  workflow: string;
  issueNumber?: number;
  branch?: string;
  prUrl?: string;
}

async function notifySlack(runId: string, startTime: number, result: PipelineResult): Promise<void> {
  const webhookUrl = getSlackWebhookUrl();
  if (!webhookUrl) return;

  const durationSec = Math.round((Date.now() - startTime) / 1000);
  const task: SlackTaskDetail = {
    name: 'pipeline',
    success: result.success,
    workflow: result.workflow,
    issueNumber: result.issueNumber,
    durationSec,
    branch: result.branch,
    prUrl: result.prUrl,
  };
  const message = buildSlackRunSummary({
    runId,
    total: 1,
    success: result.success ? 1 : 0,
    failed: result.success ? 0 : 1,
    durationSec,
    concurrency: 1,
    tasks: [task],
  });

  await sendSlackNotification(webhookUrl, message);
}
