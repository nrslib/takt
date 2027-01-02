import { buildRunPaths } from '../../../core/workflow/run/run-paths.js';
import { readRunContextOrderContent } from '../../../core/workflow/run/order-content.js';
import { trimResumePointStackForWorkflow } from '../../../core/workflow/run/resume-point.js';
import type { WorkflowConfig, WorkflowRestartPoint, WorkflowResumePoint } from '../../../core/models/index.js';
import {
  getWorkflowDescription,
  loadWorkflowByIdentifier,
  resolveWorkflowConfigValue,
} from '../../../infra/config/index.js';
import { resolveWorkflowCallTarget } from '../../../infra/config/loaders/workflowCallResolver.js';
import { selectOption, selectOptionWithDefault } from '../../../shared/prompt/index.js';
import { blankLine, header, info } from '../../../shared/ui/index.js';
import { sanitizeTerminalText } from '../../../shared/utils/text.js';
import {
  formatRunSessionForPrompt,
  loadRunSessionContext,
  runDirectRetryMode,
  type RetryContext,
  type RetryRunInfo,
  type WorkflowContext,
} from '../../interactive/index.js';
import { cleanupInteractiveResultAttachments } from '../../interactive/imageAttachments.js';
import { generateExecutionReportDir } from '../../../core/workflow/run/run-slug.js';
import {
  createPullRequestContext,
  type PullRequestContext,
} from '../../../core/workflow/pr-context.js';
import {
  getCurrentBranch,
  localBranchExists,
  materializePullRequestBase,
} from '../../../infra/task/index.js';
import { toLocalBranchRef } from '../../../shared/utils/gitBranchValidation.js';
import { executeTaskWithResult } from '../execute/taskExecution.js';
import { executeDirectWorkflowWithSummary } from '../execute/directRunSummary.js';
import {
  resolveTaskSpecForExecution,
  type ResolvedTaskSpec,
} from '../execute/taskSpecContext.js';
import type { RunResumeSource } from '../../../core/workflow/run/run-meta.js';
import type { TaskExecutionOptions } from '../execute/types.js';
import { buildTraceTaskMetadata } from '../execute/traceTaskMetadata.js';
import type { TaskAttachment } from '../attachments.js';
import {
  cleanupPreparedRetryTaskSpec,
  hasAttachments,
  prepareRetryTaskSpecWithAttachments,
  type PreparedRetryTaskSpec,
} from '../retryTaskSpecAttachments.js';
import { runDirectInstructMode } from './directInstructMode.js';
import { findLatestResumableDirectRun, type ResumableDirectRun } from './directRunFinder.js';
import { warnIfResumePointAdjusted } from '../execute/resumePointAdjustmentWarning.js';
import { resolveTaskRetryStartOwnership, selectTaskRetryStart } from '../list/taskRetryStartSelection.js';

type DirectRunResumeAction = 'requeue' | 'retry' | 'instruct' | 'view_reports' | 'cancel';

interface DirectRunResumeExecutionContext {
  readonly run: ResumableDirectRun;
  readonly taskContent: string;
  readonly previousOrderContent: string | null;
  readonly startStep: string | undefined;
  readonly resumePoint: WorkflowResumePoint | undefined;
  readonly restartPoint: WorkflowRestartPoint | undefined;
  readonly workflowContext: WorkflowContext;
}

const DIRECT_RUN_ACTIONS: readonly { label: string; value: DirectRunResumeAction }[] = [
  { label: 'Requeue', value: 'requeue' },
  { label: 'Retry', value: 'retry' },
  { label: 'Instruct', value: 'instruct' },
  { label: 'View reports', value: 'view_reports' },
  { label: 'Cancel', value: 'cancel' },
];

function formatTimestamp(value: string | undefined): string {
  if (!value) {
    return 'N/A';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return sanitizeTerminalText(value);
  }
  return date.toISOString().replace('T', ' ').slice(0, 16);
}

function formatIteration(meta: ResumableDirectRun['meta']): string {
  if (meta.currentIteration === undefined || meta.iterations === undefined) {
    return 'N/A';
  }
  return `${meta.currentIteration}/${meta.iterations}`;
}

function displayRunSummary(run: ResumableDirectRun): void {
  const { meta, slug } = run;

  header('Direct run');
  blankLine();
  info(`Status: ${sanitizeTerminalText(meta.status)}`);
  info(`Workflow: ${sanitizeTerminalText(meta.workflow)}`);
  info(`Step: ${sanitizeTerminalText(meta.currentStep ?? 'N/A')}`);
  info(`Iteration: ${sanitizeTerminalText(formatIteration(meta))}`);
  info(`Run: ${sanitizeTerminalText(slug)}`);
  info(`Path: .takt/runs/${sanitizeTerminalText(slug)}`);
  info(`Started: ${formatTimestamp(meta.startTime)}`);
  info(`Updated: ${formatTimestamp(meta.updatedAt)}`);
  blankLine();
}

interface ResolvedTaskContent {
  readonly taskContent: string;
  readonly previousOrderContent: string | null;
}

interface PreparedDirectResumeExecution {
  readonly task: string;
  readonly reportDirName: string;
  readonly taskSpec: ResolvedTaskSpec;
  readonly retryNote: string;
  readonly preparedSpec: PreparedRetryTaskSpec;
}

function resolveTaskContent(projectDir: string, run: ResumableDirectRun): ResolvedTaskContent {
  const orderContent = readRunContextOrderContent(projectDir, run.slug)?.trim();
  if (orderContent) {
    return {
      taskContent: orderContent,
      previousOrderContent: orderContent,
    };
  }
  const metaTask = run.meta.task.trim();
  if (!metaTask) {
    throw new Error(`Direct run "${sanitizeTerminalText(run.slug)}" does not contain task instructions.`);
  }
  return {
    taskContent: metaTask,
    previousOrderContent: null,
  };
}

function resolveResumePoint(
  projectDir: string,
  workflowConfig: WorkflowConfig,
  run: ResumableDirectRun,
): WorkflowResumePoint | undefined {
  const resolvedResumePoint = trimResumePointStackForWorkflow({
    workflow: workflowConfig,
    resumePoint: run.meta.resumePoint,
    validateTerminalWorkflowCall: true,
    resolveWorkflowCall: (parentWorkflow, step) => {
      try {
        const childWorkflow = resolveWorkflowCallTarget(parentWorkflow, step, projectDir, projectDir);
        return childWorkflow?.subworkflow?.callable === true ? childWorkflow : null;
      } catch {
        // 開始位置選択で元のstackを解決し、呼び先の診断を通知する。
        return null;
      }
    },
  });
  if (resolvedResumePoint?.stack.length !== run.meta.resumePoint?.stack.length) {
    return undefined;
  }
  return run.meta.resumePoint;
}

function resolveStartStep(
  workflowConfig: WorkflowConfig,
  run: ResumableDirectRun,
  resumePoint: WorkflowResumePoint | undefined,
): string | undefined {
  const resumeStep = resumePoint?.stack[0]?.step;
  if (resumeStep && workflowConfig.steps.some((step) => step.name === resumeStep)) {
    return resumeStep;
  }

  const currentStep = run.meta.currentStep?.trim();
  if (currentStep && workflowConfig.steps.some((step) => step.name === currentStep)) {
    return currentStep;
  }

  return undefined;
}

function loadWorkflow(projectDir: string, run: ResumableDirectRun): WorkflowConfig {
  const workflowConfig = loadWorkflowByIdentifier(
    run.meta.workflow,
    projectDir,
    { lookupCwd: projectDir },
  );
  if (!workflowConfig) {
    throw new Error(
      `Workflow "${sanitizeTerminalText(run.meta.workflow)}" not found for `
      + `direct run "${sanitizeTerminalText(run.slug)}".`,
    );
  }
  return workflowConfig;
}

function buildWorkflowContext(
  projectDir: string,
  workflowIdentifier: string,
  agentOverrides: TaskExecutionOptions | undefined,
): WorkflowContext {
  const previewCount = resolveWorkflowConfigValue(
    projectDir,
    'interactivePreviewSteps',
  );
  const workflowDesc = getWorkflowDescription(
    workflowIdentifier,
    projectDir,
    previewCount,
    projectDir,
    agentOverrides,
  );
  return {
    name: workflowDesc.name,
    description: workflowDesc.description,
    workflowStructure: workflowDesc.workflowStructure,
    stepPreviews: workflowDesc.stepPreviews,
  };
}

function materializeResumePullRequestContext(
  projectDir: string,
  context: PullRequestContext,
): PullRequestContext {
  const headDiffRef = toLocalBranchRef(context.headBranch);
  const checkedOutBranch = getCurrentBranch(projectDir);
  if (checkedOutBranch !== context.headBranch) {
    throw new Error(
      `Direct run resume is checked out on "${checkedOutBranch}", expected PR head "${context.headBranch}".`,
    );
  }
  if (!localBranchExists(projectDir, context.headBranch)) {
    throw new Error(`Direct run resume is missing PR head ref ${headDiffRef}.`);
  }
  return createPullRequestContext({
    ...context,
    baseDiffRef: materializePullRequestBase(projectDir, projectDir, context.baseBranch),
    headDiffRef,
  });
}

async function buildExecutionContext(
  projectDir: string,
  run: ResumableDirectRun,
  agentOverrides: TaskExecutionOptions | undefined,
): Promise<DirectRunResumeExecutionContext | null> {
  const workflowConfig = loadWorkflow(projectDir, run);
  let resumePoint = resolveResumePoint(projectDir, workflowConfig, run);
  let startStep: string | undefined;
  let restartPoint: WorkflowRestartPoint | undefined;
  if (run.meta.resumePoint !== undefined && resumePoint === undefined) {
    const selected = await selectTaskRetryStart(workflowConfig, {
      projectCwd: projectDir,
      lookupCwd: projectDir,
      resumePoint: run.meta.resumePoint,
      preferredRootStep: run.meta.currentStep,
    }, selectOptionWithDefault);
    if (selected === null) {
      return null;
    }
    const ownership = resolveTaskRetryStartOwnership(selected.selection, workflowConfig);
    startStep = ownership.startStep;
    resumePoint = ownership.resumePoint;
    restartPoint = ownership.restartPoint;
  } else {
    startStep = resolveStartStep(workflowConfig, run, resumePoint);
    warnIfResumePointAdjusted({
      context: 'direct_resume',
      outputMode: 'terminal',
      workflow: workflowConfig.name,
      original: run.meta.resumePoint,
      accepted: resumePoint,
      startStep,
    });
  }
  const resolvedTask = resolveTaskContent(projectDir, run);
  const materializedRun = run.meta.prContext === undefined
    ? run
    : {
      ...run,
      meta: {
        ...run.meta,
        prContext: materializeResumePullRequestContext(projectDir, run.meta.prContext),
      },
    };
  return {
    run: materializedRun,
    taskContent: resolvedTask.taskContent,
    previousOrderContent: resolvedTask.previousOrderContent,
    startStep,
    resumePoint,
    restartPoint,
    workflowContext: buildWorkflowContext(
      projectDir,
      run.meta.workflow,
      agentOverrides,
    ),
  };
}

function buildResumeSource(
  run: ResumableDirectRun,
  resumeMode: RunResumeSource['resumeMode'],
): RunResumeSource {
  return {
    sourceRunSlug: run.slug,
    resumeMode,
  };
}

function prepareDirectResumeExecutionWithAttachments(
  projectDir: string,
  context: DirectRunResumeExecutionContext,
  retryNote: string,
  attachments: readonly TaskAttachment[],
): PreparedDirectResumeExecution {
  const preparedSpec = prepareRetryTaskSpecWithAttachments(
    projectDir,
    context.taskContent,
    retryNote,
    attachments,
  );
  if (!preparedSpec) {
    throw new Error('Direct resume image attachments were not prepared.');
  }

  try {
    const reportDirName = generateExecutionReportDir(projectDir, context.taskContent);
    const taskSpec = resolveTaskSpecForExecution(
      projectDir,
      projectDir,
      preparedSpec.taskDirRelative,
      reportDirName,
    );
    return {
      task: taskSpec.taskPrompt,
      reportDirName,
      taskSpec,
      retryNote: preparedSpec.retryNote,
      preparedSpec,
    };
  } catch (error) {
    cleanupPreparedRetryTaskSpec(preparedSpec);
    throw error;
  }
}

async function executeDirectResume(
  projectDir: string,
  context: DirectRunResumeExecutionContext,
  resumeMode: RunResumeSource['resumeMode'],
  agentOverrides: TaskExecutionOptions | undefined,
  retryNote?: string,
  attachments?: readonly TaskAttachment[],
): Promise<boolean> {
  let preparedExecution: PreparedDirectResumeExecution | undefined;
  if (hasAttachments(attachments)) {
    if (retryNote === undefined) {
      throw new Error('Direct resume image attachments require a retry note.');
    }
    preparedExecution = prepareDirectResumeExecutionWithAttachments(projectDir, context, retryNote, attachments);
  }
  const executionTask = preparedExecution ? preparedExecution.task : context.taskContent;
  const executionRetryNote = preparedExecution ? preparedExecution.retryNote : retryNote;

  try {
    const result = await executeDirectWorkflowWithSummary({
      task: executionTask,
      cwd: projectDir,
      projectCwd: projectDir,
      workflowIdentifier: context.run.meta.workflow,
      agentOverrides,
      startStep: context.startStep,
      retryNote: executionRetryNote,
      resumePoint: context.resumePoint,
      restartPoint: context.restartPoint,
      resumeSource: buildResumeSource(context.run, resumeMode),
      ...(preparedExecution ? { reportDirName: preparedExecution.reportDirName } : {}),
      ...(preparedExecution ? { taskSpec: preparedExecution.taskSpec } : {}),
      ...(context.run.meta.prContext ? { prContext: context.run.meta.prContext } : {}),
      traceTaskMetadata: buildTraceTaskMetadata({
        taskContent: executionTask,
        taskSlug: context.run.slug,
      }),
    }, executeTaskWithResult);
    return result.success;
  } finally {
    cleanupPreparedRetryTaskSpec(preparedExecution?.preparedSpec);
  }
}

function requireConversationNote(note: string): string {
  const trimmed = note.trim();
  if (trimmed === '') {
    throw new Error('Direct run resume instruction is empty.');
  }
  return trimmed;
}

function buildRetryRunInfo(projectDir: string, run: ResumableDirectRun): RetryRunInfo {
  const paths = buildRunPaths(projectDir, run.slug);
  const formatted = formatRunSessionForPrompt(loadRunSessionContext(projectDir, run.slug));
  return {
    logsDir: paths.logsAbs,
    reportsDir: paths.reportsAbs,
    task: formatted.runTask,
    workflow: formatted.runWorkflow,
    status: formatted.runStatus,
    stepLogs: formatted.runStepLogs,
    reports: formatted.runReports,
  };
}

function buildRetryContext(
  projectDir: string,
  context: DirectRunResumeExecutionContext,
): RetryContext {
  const failedStep = context.run.meta.currentStep ?? context.resumePoint?.stack[0]?.step ?? '';
  return {
    failure: {
      taskName: context.run.slug,
      taskContent: context.taskContent,
      createdAt: context.run.meta.startTime,
      failedStep,
      error: `Direct run ended with status: ${context.run.meta.status}`,
      lastMessage: '',
      retryNote: '',
    },
    subject: {
      kind: 'run',
      value: context.run.slug,
    },
    workflowContext: context.workflowContext,
    run: buildRetryRunInfo(projectDir, context.run),
    previousOrderContent: context.previousOrderContent,
    ...(context.run.meta.prContext ? { prContext: context.run.meta.prContext } : {}),
  };
}

async function retryDirectRun(
  projectDir: string,
  context: DirectRunResumeExecutionContext,
  agentOverrides: TaskExecutionOptions | undefined,
): Promise<boolean> {
  const retryContext = buildRetryContext(projectDir, context);
  const retryResult = await runDirectRetryMode(projectDir, retryContext);
  try {
    if (retryResult.action === 'cancel') {
      return false;
    }
    return await executeDirectResume(
      projectDir,
      context,
      'retry',
      agentOverrides,
      requireConversationNote(retryResult.task),
      retryResult.attachments,
    );
  } finally {
    cleanupInteractiveResultAttachments(retryResult);
  }
}

async function instructDirectRun(
  projectDir: string,
  context: DirectRunResumeExecutionContext,
  agentOverrides: TaskExecutionOptions | undefined,
): Promise<boolean> {
  const result = await runDirectInstructMode({
    cwd: projectDir,
    runSlug: context.run.slug,
    taskContent: context.taskContent,
    workflowContext: context.workflowContext,
    runSessionContext: loadRunSessionContext(projectDir, context.run.slug),
    previousOrderContent: context.previousOrderContent,
    ...(context.run.meta.prContext ? { prContext: context.run.meta.prContext } : {}),
  });
  try {
    if (result.action === 'cancel') {
      return false;
    }
    return await executeDirectResume(
      projectDir,
      context,
      'instruct',
      agentOverrides,
      requireConversationNote(result.task),
      result.attachments,
    );
  } finally {
    cleanupInteractiveResultAttachments(result);
  }
}

function showRunPaths(projectDir: string, run: ResumableDirectRun): void {
  const paths = buildRunPaths(projectDir, run.slug);
  info(`Run: ${paths.runRootRel}`);
  info(`Reports: ${paths.reportsRel}`);
  info(`Logs: ${paths.logsRel}`);
  info(`Meta: ${paths.metaRel}`);
}

export async function resumeDirectRun(
  projectDir: string,
  agentOverrides?: TaskExecutionOptions,
): Promise<boolean> {
  const run = findLatestResumableDirectRun(projectDir);
  if (!run) {
    info('No resumable direct run found. Use `takt list` for queued tasks.');
    return false;
  }

  displayRunSummary(run);
  const action = await selectOption<DirectRunResumeAction>('Select action:', [...DIRECT_RUN_ACTIONS]);
  if (action === null || action === 'cancel') {
    return false;
  }
  if (action === 'view_reports') {
    showRunPaths(projectDir, run);
    return true;
  }

  const context = await buildExecutionContext(projectDir, run, agentOverrides);
  if (context === null) {
    return false;
  }
  if (action === 'requeue') {
    return executeDirectResume(projectDir, context, 'requeue', agentOverrides);
  }
  if (action === 'retry') {
    return retryDirectRun(projectDir, context, agentOverrides);
  }
  return instructDirectRun(projectDir, context, agentOverrides);
}
