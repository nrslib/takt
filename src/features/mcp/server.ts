import { withManagerGithubAccount } from '../manager/githubAccount.js';
import { WaitCommandInputSchema } from '../../core/daemon/waitCommand.js';
import { DIRECTOR_REGISTRATION_TOOL, registerDirectorGoalTool } from './directorGoalRegistration.js';
import type { DirectorRegistrationContext } from '../../core/daemon/goalRegistration.js';
import type { DaemonStateReply, DaemonStateRequest } from '../../core/daemon/processProtocol.js';
import { jsonResult } from './response.js';
import { EPIC_TOOL_NAMES, registerEpicTools } from './epicOperations.js';
import * as process from 'node:process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { packageVersion } from '../../shared/package-info.js';
import { realpathNative } from '../../shared/utils/pathBoundary.js';
import {
  listGoalsInputSchema,
  getWorkflowInputSchema,
  getGoalInputSchema,
  enqueueTaskInputSchema,
  createGoalInputSchema,
  getRunInputSchema,
  listTasksInputSchema,
  cleanupTasksInputSchema,
  tellRunInputSchema,
  tellGoalRunInputSchema,
  enqueueGoalTaskInputSchema,
  mergeGoalTaskInputSchema,
  completeGoalInputSchema,
  mergeGoalPrInputSchema,
  reopenGoalInputSchema,
  updateGoalBranchesInputSchema,
  abortGoalInputSchema,
  goalDiffInputSchema,
  goalHistoryInputSchema,
  askGoalQuestionInputSchema,
  askStandaloneQuestionInputSchema,
  getGoalQuestionInputSchema,
  listGoalQuestionsInputSchema,
  answerGoalQuestionInputSchema,
  listGoalProposalsInputSchema,
  getGoalProposalInputSchema,
  approveGoalProposalInputSchema,
  rejectGoalProposalInputSchema,
  createGoalProposalInputSchema,
  listStandaloneInquiriesInputSchema,
  withdrawStandaloneInquiryInputSchema,
  notifyGoalInputSchema,
  goalWriteInputSchema, withdrawGoalQuestionInputSchema, recordGoalWorkLogInputSchema, listGoalRecordsInputSchema,
} from './schemas.js';
import {
  listTaktGoals,
  getTaktGoal,
  enqueueTaktTask,
  getTaktRun,
  listTaktTasks,
  tellTaktRun,
  type McpOperationDependencies,
} from './operations.js';
import { createTaktGoal, enqueueTaktGoalTask, listTaktRuntimeAssignments, listTaktWorkflows } from './goalOperations.js';
import { getTaktWorkflow } from './workflowOperations.js';
import { resolveManagerWorkflowSelection } from '../manager/workflowSelection.js';
import { resolveManagerRuntimeAssignmentSelection } from '../manager/runtimeAssignmentSelection.js';
import { resolveManagerConfig } from '../../infra/config/managerConfig.js';
import { resolveConfigValue } from '../../infra/config/resolveConfigValue.js';
import { withConfigSnapshot } from '../../infra/config/configSnapshot.js';
import { loadProjectConfig, loadProjectConfigTraceState } from '../../infra/config/project/projectConfig.js';
import { invalidateGlobalConfigCache, loadGlobalConfig } from '../../infra/config/global/globalConfig.js';
import { loadGlobalConfigTraceState } from '../../infra/config/global/globalConfigCore.js';
import { cleanupTaktTasks } from './taskCleanupOperations.js';
import { requeueTaktGoalTask, retryTaktGoalTask } from './goalTaskRetryOperations.js';
import { requeueGoalTaskInputSchema, retryGoalTaskInputSchema } from './goalTaskRetrySchemas.js';
import { removeGoalTaskInputSchema } from './goalTaskRemovalSchemas.js';
import { removeTaktGoalTask } from './goalTaskRemovalOperations.js';
import { stopGoalTaskInputSchema } from './goalTaskStopSchemas.js';
import { stopTaktGoalTask } from './goalTaskStopOperations.js';
import { tellTaktGoalRun } from './goalTellOperations.js';
import { answerTaktGoalQuestion, askTaktGoalQuestion, listTaktGoalQuestions, getTaktGoalQuestion, withdrawTaktGoalQuestion } from './goalQuestionOperations.js';
import { approveTaktGoalProposal, createTaktGoalProposal, getTaktGoalProposal, listTaktGoalProposals, rejectTaktGoalProposal } from './goalProposalOperations.js';
import { askTaktStandaloneQuestion, listTaktStandaloneInquiries, withdrawTaktStandaloneInquiry } from './standaloneInquiryOperations.js';
import type { ManagerAssignment } from '../manager/startupResolution.js';
import { notifyTaktGoal } from './goalNotificationOperations.js';
import { recordTaktGoalWorkLog, listTaktGoalRecords } from './goalWorkLogOperations.js';
import { pauseTaktGoal, resumeTaktGoal, abortTaktGoal } from './goalExecutionOperations.js';
import { mergeTaktGoalTask, mergeTaktGoalPr, completeTaktGoal, checkTaktGoalCompletion, reopenTaktGoal, updateTaktGoalBranches } from './goalIntegrationOperations.js';
import { getTaktGoalDiff, getTaktGoalHistory, getTaktGoalRelation } from './goalReadOperations.js';
import { errorResult } from './operations.js';
import { createMcpPathScope } from './scope/pathScope.js';
import { workspaceResult } from './workspaceResponse.js';
import type { Workspace } from '../../infra/config/global/workspaceRegistry.js';
import type { ListTasksInput } from './schemas.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { z } from 'zod';
import { getGlobalConfigDir } from '../../infra/config/paths.js';
import { FileEventStore } from '../../infra/daemon/eventStore.js';
import { resolveAssignedProjectRoot, resolveCurrentManagerAssignment, type ManagerAssignmentIdentity } from '../manager/assignment.js';
import { addManagerRepository, removeManagerRepository, renameManagerWorkspace } from '../manager/workspaceOperations.js';
import type { ManagerMcpConnection } from '../manager/managerMcpConnection.js';
import { managerImageDirectory } from '../manager/imageAttachments.js';
import { conversationId } from '../../infra/conversations/identity.js';


export type TaktMcpToolSet = 'all' | 'read-only' | 'manager';

/**
 * The read-only task-state tools are also used to build the interactive
 * provider allowlist. Keep this list beside the MCP registration so exposing
 * a new read-only tool cannot leave the interactive permission path behind.
 */
export const TAKT_MCP_READ_ONLY_TOOL_NAMES = [
  'takt_list_tasks',
  'takt_get_run',
  'takt_list_goals',
  'takt_get_goal',
  'takt_list_goal_proposals',
  'takt_get_goal_proposal',
] as const;

export const TAKT_MCP_MANAGER_TOOL_NAMES = [
  DIRECTOR_REGISTRATION_TOOL,
  ...EPIC_TOOL_NAMES,
  ...TAKT_MCP_READ_ONLY_TOOL_NAMES,
  'takt_add_workspace_repository', 'takt_remove_workspace_repository', 'takt_rename_workspace',
  'takt_enqueue_goal_task', 'takt_list_workflows', 'takt_list_runtime_assignments', 'takt_get_workflow',
  'takt_requeue_goal_task', 'takt_retry_goal_task',
  'takt_remove_goal_task',
  'takt_stop_goal_task', 'takt_wait_command',
  'takt_merge_goal_task', 'takt_complete_goal', 'takt_check_goal_completion',
  'takt_reopen_goal', 'takt_update_goal_branches',
  'takt_merge_goal_pr',
  'takt_tell_run',
  'takt_get_goal_diff', 'takt_get_goal_history', 'takt_get_goal_relation',
  'takt_ask_goal_question', 'takt_list_goal_questions', 'takt_get_goal_question',
  'takt_withdraw_goal_question', 'takt_notify_goal',
  'takt_ask_standalone_question', 'takt_list_standalone_inquiries', 'takt_withdraw_standalone_inquiry',
  'takt_record_goal_work_log', 'takt_list_goal_work_log',
] as const;

import type { TurnToolScope } from '../daemonTurn/toolScope.js';

export interface TaktMcpServerOptions {
  requestDaemon?: (request: DaemonStateRequest) => Promise<DaemonStateReply>;
  turnScope?: TurnToolScope;
  managerAssignment?: ManagerAssignmentIdentity;
  allowedProjectRoot?: string;
  toolSet?: TaktMcpToolSet;
  includeReferenceMarkers?: boolean;
  goalExecutionConnection?: ManagerMcpConnection;
  conversationTurn?: () => { patrol: boolean; directorRegistration?: DirectorRegistrationContext } | undefined;
}

function buildMcpOperationDependencies(
  deps: McpOperationDependencies,
  options: TaktMcpServerOptions,
): McpOperationDependencies {
  return {
    ...deps,
    allowedProjectRoot: realpathNative(options.allowedProjectRoot ?? process.cwd()),
    includeReferenceMarkers: options.includeReferenceMarkers,
    readOnly: options.toolSet === 'read-only',
  };
}

export function createTaktMcpServer(
  deps: McpOperationDependencies = {},
  options: TaktMcpServerOptions = {},
): McpServer {
  const operationDeps = buildMcpOperationDependencies(deps, options);
  const withWorkflowConfig = <T>(cwd: string, action: () => T): T => {
    invalidateGlobalConfigCache();
    const snapshot = {
      projectDir: cwd, project: loadProjectConfig(cwd), global: loadGlobalConfig(),
      projectTrace: loadProjectConfigTraceState(cwd), globalTrace: loadGlobalConfigTraceState(),
    };
    return withConfigSnapshot(snapshot, action);
  };
  const globalConfigDirectory = getGlobalConfigDir();
  let managerIdentity: ManagerAssignmentIdentity = options.managerAssignment ?? { kind: 'repository', repositoryDirectory: operationDeps.allowedProjectRoot! };
  const turnImageIdentity = managerIdentity;
  const currentAssignment = () => resolveCurrentManagerAssignment(managerIdentity, globalConfigDirectory);
  const projectInput = <T extends { cwd: string }>(input: T, currentDeps: McpOperationDependencies): T =>
    options.toolSet === 'manager' ? { ...input, cwd: currentDeps.allowedProjectRoot! } : input;
  const withTurn = (action: () => Promise<CallToolResult>): Promise<CallToolResult> => options.turnScope === undefined
    ? action() : options.turnScope.run(action);
  const turnSignal = (signal: AbortSignal): AbortSignal => options.turnScope === undefined ? signal : options.turnScope.signal(signal);
  const withBusinessTurn = (action: () => Promise<CallToolResult>, toolName?: string): Promise<CallToolResult> => withTurn(async () => {
    const context = options.conversationTurn?.()?.directorRegistration;
    if (context === undefined) return action();
    if (toolName === 'takt_ask_standalone_question' || toolName === 'takt_create_epic') {
      throw new Error('Use takt_register_director_goal to register or return the approved director proposal');
    }
    const events = new FileEventStore(globalConfigDirectory);
    const signal = turnSignal(new AbortController().signal);
    return events.withDirectorRegistrationLock(context.operationId, signal, async () => {
      const progress = await events.readDirectorRegistration(context.operationId, signal);
      if (progress?.state === 'returned') throw new Error('The director proposal was returned; this registration turn cannot perform further operations');
      return action();
    });
  });
  const operation = async (cwd: string, errorContext: string, action: (deps: McpOperationDependencies, assignment: ManagerAssignment | undefined) => CallToolResult | Promise<CallToolResult>, launchAfterOperation = true, configScopes: readonly ('workflow' | 'runtimeAssignments')[] = [], toolName?: string, requiresGithubAccount = true): Promise<CallToolResult> => {
    try { return await withBusinessTurn(async () => {
      const assignment = options.toolSet === 'manager' ? await currentAssignment() : undefined;
      const scopedDeps = { ...operationDeps, turnOperationId: options.turnScope?.operationId };
      const currentDeps = assignment !== undefined
        ? { ...scopedDeps, allowedProjectRoot: await resolveAssignedProjectRoot(cwd, assignment) }
        : scopedDeps;
      createMcpPathScope(currentDeps.allowedProjectRoot!).assertCwdAllowed(cwd);
      const projectCwd = projectInput({ cwd }, currentDeps).cwd;
      const useWorkflowConfig = configScopes.includes('workflow') && options.toolSet === 'manager';
      const useRuntimeAssignmentConfig = configScopes.includes('runtimeAssignments');
      const useConfigSnapshot = configScopes.length > 0 && options.toolSet === 'manager';
      const execute = async (): Promise<CallToolResult> => {
        try {
          const deps = {
            ...currentDeps,
            ...(useWorkflowConfig ? {
              managerImageSource: { root: await managerImageDirectory(turnImageIdentity, globalConfigDirectory), conversationId: conversationId(turnImageIdentity) },
            } : {}),
            ...(useWorkflowConfig ? {
              managerWorkflows: resolveManagerWorkflowSelection(projectCwd, resolveManagerConfig(projectCwd), resolveConfigValue(projectCwd, 'language')).workflows,
            } : {}),
            ...(useRuntimeAssignmentConfig ? {
              managerRuntimeAssignments: resolveManagerRuntimeAssignmentSelection(projectCwd, resolveManagerConfig(projectCwd)).runtimeAssignments,
            } : {}),
          };
          return await action(deps, assignment);
        }
        finally {
          if (launchAfterOperation && operationDeps.readOnly !== true) {
            const { ensureManagerRun } = await import('../manager/autoRun.js');
            await ensureManagerRun(projectCwd);
          }
        }
      };
      const configured = () => useConfigSnapshot ? withWorkflowConfig(projectCwd, execute) : execute();
      return assignment === undefined || !requiresGithubAccount ? configured()
        : withManagerGithubAccount(globalConfigDirectory, conversationId(assignment), configured);
    }, toolName); } catch (error) { return errorResult(errorContext, error); }
  };
  const server = new McpServer({
    name: 'takt',
    version: packageVersion,
  });
  const workspaceOperation = async (
    action: () => Promise<Workspace | undefined>,
    input: Pick<ListTasksInput, 'limit' | 'offset' | 'path' | 'textOffset' | 'maxBytes'> = {},
  ): Promise<CallToolResult> => {
    try { return await withBusinessTurn(async () => workspaceResult(await action(), input)); }
    catch (error) { return errorResult('Workspace operation failed', error); }
  };
  const workspaceRetrieval = 'Responses fit 64 KiB, with explicit truncation. Managers can read the current workspace with takt_list_tasks view workspace and offset/limit (1-50), or path name or repositoryDirectories.N (saved index) and textOffset/maxBytes for text. cwd must be absolute and does not select the workspace.';
  const requestDaemon = options.requestDaemon;
  if (options.toolSet === 'manager' && requestDaemon !== undefined) {
    server.registerTool('takt_wait_command', {
      title: 'Wait for an external state change',
      description: 'Register a one-line shell command that waits, such as gh run watch --exit-status or gh pr checks --watch. Use only waiting commands; do not use state-changing operations. The daemon runs it directly without auto AI permission review. Returns a registration id immediately; completion arrives as a wait_command_completed event, so you may end the turn after registering. cwd must be an absolute directory inside an assigned repository. Optional goalId must belong to that repository and be active; pausing or aborting it stops the command. timeoutSeconds defaults to 3600 and is at most 86400. Completion includes status, exit code, duration and the last 16 KiB of combined stdout/stderr. The daemon allows 32 running or awaiting-delivery registrations in total; at capacity, registration fails until completion delivery frees a slot. Daemon shutdown stops requests and their child processes and, when possible, delivers a cancelled completion event to the requesting conversation. Registrations are not rerun on restart. Check state during startup patrol and register again if needed.',
      inputSchema: WaitCommandInputSchema,
    }, (input) => operation(input.cwd, 'Wait command registration failed', async () => {
      const reply = await requestDaemon({ kind: 'wait_command', ...input });
      if (reply.kind === 'error') throw new Error(reply.message);
      if (reply.kind !== 'wait_command_registered') throw new Error('Unexpected wait command reply');
      return jsonResult({ id: reply.id });
    }, false));
  }
  if (options.toolSet === 'manager') {
    registerDirectorGoalTool(server, { configDirectory: globalConfigDirectory, currentAssignment, withTurn, turnSignal,
      currentProposal: () => options.conversationTurn?.()?.directorRegistration });
    registerEpicTools(server, { globalConfigDirectory, currentAssignment, withTurn: withBusinessTurn, turnSignal,
      changed: options.requestDaemon === undefined ? undefined : async (workspaceId, epicId, reason) => {
        const reply = await options.requestDaemon!({ kind: 'publish_epic_events', workspaceId, epicId, reason });
        if (reply.kind === 'error') throw new Error(reply.message);
        if (reply.kind !== 'epic_events_published') throw new Error('Unexpected Epic event reply');
      } });
    const connection = options.goalExecutionConnection;
    if (connection !== undefined) {
      const goalOperation = (cwd: string, errorContext: string, action: (deps: McpOperationDependencies) => Promise<CallToolResult>, requiresGithubAccount = true) =>
        operation(cwd, errorContext, async (deps) => {
          await connection.assertConnected();
          return action(deps);
        }, false, [], undefined, requiresGithubAccount);
      server.registerTool('takt_pause_goal', {
        title: 'Pause goal execution',
        description: 'Pause the selected goal. Running work is interrupted and pending work waits. Use takt_list_goals to identify the target and ask the human if it is ambiguous.',
        inputSchema: goalWriteInputSchema,
      }, (input, extra) => goalOperation(input.cwd, 'Goal pause failed', (deps) => pauseTaktGoal(projectInput(input, deps), deps, turnSignal(extra.signal)), false));
      server.registerTool('takt_resume_goal', {
        title: 'Resume goal execution',
        description: 'Resume the selected paused goal. Aborted goals cannot resume. Use takt_list_goals to identify the target and ask the human if it is ambiguous.',
        inputSchema: goalWriteInputSchema,
      }, (input, extra) => goalOperation(input.cwd, 'Goal resume failed', (deps) => resumeTaktGoal(projectInput(input, deps), deps, turnSignal(extra.signal)), false));
      server.registerTool('takt_abort_goal', {
        title: 'Abort goal execution',
        description: 'Abort the selected goal with a required reason. Abort cannot be undone; goal records and branches remain. Pending work is invalidated and running work is interrupted. Use takt_list_goals to identify the target and ask the human if it is ambiguous.',
        inputSchema: abortGoalInputSchema,
      }, (input, extra) => goalOperation(input.cwd, 'Goal abort failed', (deps) => abortTaktGoal(projectInput(input, deps), deps, turnSignal(extra.signal)), false));
    }
    server.registerTool('takt_tell_run', {
      title: 'Send an instruction to running goal work',
      description: 'Send an additional instruction to the running task selected by goalId and taskName, and save its original text in the goal work log. Responses fit 64 KiB, with explicit truncation. Read saved instructions with takt_get_run, runSlug and view instructions using offset/limit (1-50), or select instructionId and offset/maxBytes for forward UTF-8 text. Follow nextOffset for continuation. Read the saved work log with takt_get_goal path workLog.summary, recordId and textOffset/maxBytes.',
      inputSchema: tellGoalRunInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal run tell failed', (deps) => tellTaktGoalRun(projectInput(input, deps), deps, turnSignal(extra.signal)), false));
    server.registerTool('takt_add_workspace_repository', {
      title: 'Add an assigned repository', description: `Add a Git repository to the manager workspace, creating a workspace when needed. ${workspaceRetrieval}`,
      inputSchema: { repositoryDirectory: z.string().min(1) },
    }, (input) => workspaceOperation(async () => {
      const workspace = await addManagerRepository(await currentAssignment(), input.repositoryDirectory, globalConfigDirectory);
      if (workspace !== undefined) managerIdentity = { kind: 'workspace', workspaceId: workspace.id };
      return workspace;
    }));
    server.registerTool('takt_remove_workspace_repository', {
      title: 'Remove an assigned repository', description: `Remove an assigned repository without unfinished goals. ${workspaceRetrieval}`,
      inputSchema: { repositoryDirectory: z.string().min(1) },
    }, (input) => workspaceOperation(async () => removeManagerRepository(await currentAssignment(), input.repositoryDirectory, globalConfigDirectory)));
    server.registerTool('takt_rename_workspace', {
      title: 'Rename the assigned workspace', description: `Change the saved name of the manager workspace. ${workspaceRetrieval}`,
      inputSchema: { name: z.string().trim().min(1) },
    }, (input) => workspaceOperation(async () => renameManagerWorkspace(await currentAssignment(), input.name, globalConfigDirectory)));
  }
  if (options.toolSet !== 'read-only') server.registerTool('takt_list_workflows', {
    title: 'List workflows', description: 'Read workflow names and descriptions. Responses fit 64 KiB, with explicit truncation. Use offset/limit for continuation.', inputSchema: listGoalsInputSchema.omit({ errorOffset: true, state: true }),
  }, (input) => operation(input.cwd, 'Workflow list failed', (deps) => listTaktWorkflows(projectInput(input, deps), deps), true, ['workflow']));
  if (options.toolSet !== 'read-only') server.registerTool('takt_list_runtime_assignments', {
    title: 'List runtime assignments', description: 'Read the runtime assignment names and usage descriptions that manager tasks may use. An empty list means no runtime assignment may be specified. Responses fit 64 KiB, with explicit truncation. Use offset/limit for continuation.', inputSchema: listGoalsInputSchema.omit({ errorOffset: true, state: true }),
  }, (input) => operation(input.cwd, 'Runtime assignment list failed', (deps) => listTaktRuntimeAssignments(projectInput(input, deps), deps), true, ['runtimeAssignments']));
  if (options.toolSet !== 'read-only') server.registerTool('takt_get_workflow', {
    title: 'Read a workflow',
    description: 'Choose a candidate with takt_list_workflows, then read its steps here to confirm what the task will do. Accepts a workflow name, scope reference or path. Returns description, step names, descriptions, kinds, wait, system_inputs, effects, rules and resolved workflow_call targets. Follow a target with its getInput to preserve parent context and arguments. Responses fit 64 KiB, with explicit truncation; use offset/limit for steps.',
    inputSchema: getWorkflowInputSchema,
  }, (input) => operation(input.cwd, 'Workflow read failed', (deps) => getTaktWorkflow(projectInput(input, deps), deps), false));
  if (options.toolSet !== 'read-only') {
    server.registerTool('takt_ask_standalone_question', {
      title: 'Ask a standalone question',
      description: 'Save a pending inquiry without a goal in the current manager assignment. cwd must be an absolute path in an assigned repository. Supports kind question (default) or operation_request, with the same options and recommendation as goal questions. People answer through TUI or Slack. Returns questionId within 64 KiB.',
      inputSchema: askStandaloneQuestionInputSchema,
    }, (input, extra) => operation(input.cwd, 'Standalone question failed', async (deps, assignment) => {
      const current = assignment ?? await currentAssignment();
      const cwd = assignment === undefined ? await resolveAssignedProjectRoot(input.cwd, current) : deps.allowedProjectRoot!;
      return askTaktStandaloneQuestion({ ...input, cwd }, globalConfigDirectory, current, turnSignal(extra.signal));
    }, false, [], 'takt_ask_standalone_question'));
    server.registerTool('takt_list_standalone_inquiries', {
      title: 'List standalone inquiries',
      description: 'Read only pending standalone inquiries owned by the current manager assignment. Includes id, kind, body and creation time without changing saved state. Use offset/limit (1-50) and nextOffset for continuation. Responses fit 64 KiB, with explicit truncation.',
      inputSchema: listStandaloneInquiriesInputSchema,
    }, (input) => operation(input.cwd, 'Standalone inquiry list failed', async (_deps, assignment) =>
      listTaktStandaloneInquiries(input, globalConfigDirectory, assignment ?? await currentAssignment()), false));
    server.registerTool('takt_withdraw_standalone_inquiry', {
      title: 'Withdraw a standalone inquiry',
      description: 'Withdraw an obsolete pending standalone inquiry in the current manager assignment by id and required reason. Saves the reason and withdrawal time. Other states and saved answers remain unchanged and the current state is returned. Unknown IDs are errors. Responses fit 64 KiB.',
      inputSchema: withdrawStandaloneInquiryInputSchema,
    }, (input) => operation(input.cwd, 'Standalone inquiry withdrawal failed', async (_deps, assignment) =>
      withdrawTaktStandaloneInquiry(input, globalConfigDirectory, assignment ?? await currentAssignment()), false));
    server.registerTool('takt_record_goal_work_log', {
      title: 'Record manager work', description: 'Append a short account of submitted, integrated or abandoned work and its reasons. Available in conversation and event turns. Returns the saved entry and count within 64 KiB, with explicit truncation. Read the entry with takt_get_goal path workLog.summary, recordId and textOffset/maxBytes.', inputSchema: recordGoalWorkLogInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal work log failed', (deps) => recordTaktGoalWorkLog(
      projectInput(options.conversationTurn?.()?.patrol === true ? { ...input, kind: 'patrol' } : input, deps), deps, turnSignal(extra.signal)), false));
    server.registerTool('takt_list_goal_work_log', {
      title: 'Read manager work', description: 'Read recent manager work in reverse saved order with optional limit (1-50) and offset. Read full entries with takt_get_goal path workLog, recordId, and a text field path. Responses fit 64 KiB, with explicit truncation.', inputSchema: listGoalRecordsInputSchema,
    }, (input) => operation(input.cwd, 'Goal work log read failed', (deps) => listTaktGoalRecords(projectInput(input, deps), deps), false));
    server.registerTool('takt_ask_goal_question', {
      title: 'Ask a goal question', description: 'Save a pending inquiry with kind question (default) or operation_request, optional choices, recommendation and targetSha. Specify questionType: routine for ordinary choices; permission, irreversible, agreement, humanTask, humanFact or unsure for questions requiring a human. TAKT derives the recipient from this type and the saved questionRoute. Director questions are answered by its dedicated tools; human questions through TUI, Slack or the human answer tool. Tool approvals are retired and cannot be created. Pending inquiries with the same body, kind and questionType reuse the saved ID. Responses fit 64 KiB. Read saved content with takt_get_goal_question and questionId.',
      inputSchema: askGoalQuestionInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal question failed', (deps) => askTaktGoalQuestion(projectInput(input, deps), deps, turnSignal(extra.signal))));
    server.registerTool('takt_list_goal_questions', {
      title: 'List goal questions', description: 'Read pending inquiries first, then other saved inquiries, with offset/limit. Records include kind, structured answer decision/report/scope, withdrawalReason, withdrawnAt and approval consumedAt when saved. Retrieve one inquiry by questionId with takt_get_goal_question. Responses fit 64 KiB, with explicit truncation.',
      inputSchema: listGoalQuestionsInputSchema,
    }, (input) => operation(input.cwd, 'Goal question list failed', (deps) => listTaktGoalQuestions(projectInput(input, deps), deps), false));
    server.registerTool('takt_get_goal_question', {
      title: 'Read a goal question', description: 'Read an inquiry by questionId, including kind, structured answer decision/report/scope, withdrawalReason, withdrawnAt and approval consumedAt when saved. Select path body, recommendation, answer.text, options.N or withdrawalReason and textOffset/maxBytes to retrieve omitted text. Responses fit 64 KiB, with explicit truncation.',
      inputSchema: getGoalQuestionInputSchema,
    }, (input) => operation(input.cwd, 'Goal question read failed', (deps) => getTaktGoalQuestion(projectInput(input, deps), deps), false));
    server.registerTool('takt_withdraw_goal_question', {
      title: 'Withdraw a goal question', description: 'Withdraw a pending inquiry when it is resolved without a human answer, saving the withdrawal time and an optional reason. Returns saved state and IDs within 64 KiB. Read withdrawalReason and withdrawnAt with takt_get_goal_question and questionId.',
      inputSchema: withdrawGoalQuestionInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal question withdrawal failed', (deps) => withdrawTaktGoalQuestion(projectInput(input, deps), deps, turnSignal(extra.signal))));
    server.registerTool('takt_notify_goal', {
      title: 'Notify a goal event', description: 'Save and deliver a blocked or custom event that a human should know, with optional severity. Returns saved state and notificationId within 64 KiB, with explicit truncation. Read saved text with takt_get_goal path notifications.body, recordId and textOffset/maxBytes.',
      inputSchema: notifyGoalInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal notification failed', (deps) => notifyTaktGoal(projectInput(input, deps), deps, turnSignal(extra.signal))));
    server.registerTool('takt_enqueue_goal_task', {
      title: 'Enqueue goal work', description: 'Enqueue ready work locally from the goal branch. Instructions must be self-contained. Workflow names, scope references and paths are accepted. runtimeAssignment is optional and must be a name from takt_list_runtime_assignments. autoPr and shouldPublishBranchToOrigin default to false and may be specified on submission. Responses fit 64 KiB, with explicit truncation. Read saved work with takt_list_tasks offset/limit.',
      inputSchema: enqueueGoalTaskInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal task enqueue failed', (deps) => enqueueTaktGoalTask(projectInput(input, deps), deps, turnSignal(extra.signal)), false, ['workflow', 'runtimeAssignments']));
    server.registerTool('takt_requeue_goal_task', {
      title: 'Requeue stopped goal work', description: 'Resume the same failed or exceeded goal task from its saved stopping position, with an optional additional note. An optional runtimeAssignment replaces the runtime assignment saved on the task. A failed task may instead restart from startStep; if the saved position cannot be used, the call fails with the reason and the accepted startStep values. Responses fit 64 KiB, with explicit truncation. Read task state with takt_list_tasks offset/limit and saved records with takt_list_goal_work_log offset/limit. Read record text with takt_get_goal path workLog.summary, recordId and textOffset/maxBytes.',
      inputSchema: requeueGoalTaskInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal task requeue failed', (deps) => requeueTaktGoalTask(projectInput(input, deps), deps, turnSignal(extra.signal)), false, ['runtimeAssignments']));
    server.registerTool('takt_retry_goal_task', {
      title: 'Retry corrected goal work', description: 'Save corrected canonical instructions and return the same failed goal task to pending, optionally restarting from startStep. An optional runtimeAssignment replaces the runtime assignment saved on the task. If the saved position cannot be used and startStep is omitted, the call fails with the reason and the accepted startStep values. Responses fit 64 KiB, with explicit truncation. Read task state with takt_list_tasks offset/limit and saved records with takt_list_goal_work_log offset/limit. Read record text with takt_get_goal path workLog.summary, recordId and textOffset/maxBytes.',
      inputSchema: retryGoalTaskInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal task retry failed', (deps) => retryTaktGoalTask(projectInput(input, deps), deps, turnSignal(extra.signal)), false, ['runtimeAssignments']));
    server.registerTool('takt_merge_goal_task', {
      title: 'Merge reviewed goal work', description: 'Merge a task result into its saved goal branch after checking ownership and the reviewed SHA. Returns conflicts or checked-out worktree locations without moving the target. Responses fit 64 KiB, with explicit truncation. Read saved completion fields with takt_get_goal path and textOffset/maxBytes.',
      inputSchema: mergeGoalTaskInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal merge failed', (deps) => mergeTaktGoalTask(projectInput(input, deps), deps, turnSignal(extra.signal)), true));
    server.registerTool('takt_stop_goal_task', {
      title: 'Request a goal task stop',
      description: 'Save a stop request for one running goal task. From one task item returned by takt_list_tasks, pass its name value as taskName and use its goalId and executionId. Requires a live owner PID. If an owner start time is saved, the current start time must be available and match it. Without a saved start time, matching goalId, taskName and executionId, running status, and a live owner PID are sufficient. Rejects mismatched or ended executions and unavailable current start time when a saved start time exists. The worker observes the request and aborts itself; running status is kept until it finishes and saves a failed result with the task stop reason.',
      inputSchema: stopGoalTaskInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal task stop failed', (deps) => stopTaktGoalTask(projectInput(input, deps), deps, turnSignal(extra.signal)), false));
    server.registerTool('takt_remove_goal_task', {
      title: 'Remove goal work',
      description: 'Cancel pending goal work or clean up stopped or merged work with a required reason. Running tasks are rejected. Set discardUnmerged true to explicitly discard an unintegrated completed result. Pending tasks may be cancelled while the goal is paused. Responses fit 64 KiB, with explicit truncation. Read removal records with takt_list_goal_work_log offset/limit, and full reasons with takt_get_goal path workLog.summary, recordId and textOffset/maxBytes. Confirm task absence with takt_list_tasks offset/limit.',
      inputSchema: removeGoalTaskInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal task removal failed', (deps) => removeTaktGoalTask(projectInput(input, deps), deps, turnSignal(extra.signal)), false));
    server.registerTool('takt_complete_goal', {
      title: 'Complete a reviewed goal', description: 'Complete the goal according to the saved manager.main_merge mode. In branch mode, push only the reviewed goal branch SHA to origin when origin exists (never push without origin), create no PR, leave the integration branch unchanged, and complete with completion.targetSha set to the reviewed SHA. The completed notification in branch mode includes the goal branch name and the reviewed SHA. A failed push in branch mode returns status: blocked with the sanitized reason and records it in the work log and a blocked notification. When switching an awaiting_merge goal to branch or local and resubmitting the same SHA, omitting humanChecks retains the saved checks. Explicit humanChecks take precedence. In local mode, merge the reviewed SHA into the local integration branch while holding that branch in a temporary linked worktree during the ref update, without pushing or creating a PR; completion stops without completing when the target branch is checked out or the merge conflicts, and on success completion.targetSha is the resulting local integration branch SHA. TAKT cleans up the temporary worktree after success and handled errors or cancellations. After forcible process termination it may remain. In approve and auto modes, publish the reviewed goal SHA and acceptance evidence as a PR to the saved target branch; provide humanChecks. For awaiting_merge without a saved PR, retry the same expectedSha to reuse saved evidence and humanChecks; supply humanChecks only if it was not saved. If the goal branch tip has advanced, review the new tip again and resubmit with new expectedSha, summary, and humanChecks. To correct evidence already included in the target, call takt_complete_goal with the same expectedSha and corrected summary only if that SHA is still the current goal branch tip; without corrections use takt_check_goal_completion. For evidence not yet included, use takt_reopen_goal with a reason before resubmitting. Update existing PR text separately. Finish the PR with takt_merge_goal_pr only in approve and auto modes. Responses fit 64 KiB, with explicit truncation. Read saved completion fields with takt_get_goal path and textOffset/maxBytes.',
      inputSchema: completeGoalInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal completion failed', (deps) => completeTaktGoal(projectInput(input, deps), deps, turnSignal(extra.signal)), true));
    server.registerTool('takt_merge_goal_pr', {
      title: 'Prepare or merge a goal PR',
      description: 'Enqueue a pending PR merge task belonging to the goal and return its task name immediately. Enqueue it while CI is still running; there is no need to wait for CI to finish beforehand. All arguments are required. Use until: prepare for the configured merge.prepare_workflow (default merge-prepare) without merging; use until: merge for the configured merge.workflow (default merge-review-fix-simple). The default merge-prepare and merge-review-fix-simple workflows handle target-branch integration, CodeRabbit feedback, and CI waiting. For both initial synchronization and resynchronization, a clean base sync skips the full review; after AI conflict resolution, review and fixes run before push. Custom workflows follow their defined steps. TAKT selects the workflow. Rejects duplicate active targets, goals not awaiting merge, mismatched PRs, paused and aborted goals. Read the task completion event; when merged, call takt_check_goal_completion.',
      inputSchema: mergeGoalPrInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal PR merge failed', (deps) => mergeTaktGoalPr(projectInput(input, deps), deps, turnSignal(extra.signal)), false));
    server.registerTool('takt_reopen_goal', {
      title: 'Reopen a waiting goal', description: 'Return an unmerged awaiting-merge goal to created with a required reason saved in its work log. Preserves completion evidence. Rejects completed, created, aborted or paused goals and approved SHAs already included in the target. To correct evidence for an included SHA while awaiting_merge, call takt_complete_goal with the same expectedSha and corrected summary only if that SHA is still the current goal branch tip. If the goal branch tip has advanced, review the new tip again and resubmit takt_complete_goal with the new expectedSha, summary, and humanChecks. Without evidence corrections, use takt_check_goal_completion. Responses fit 64 KiB, with explicit truncation. Read saved reasons with takt_get_goal path workLog.summary, recordId and textOffset/maxBytes, and completion fields with path.',
      inputSchema: reopenGoalInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal reopen failed', (deps) => reopenTaktGoal(projectInput(input, deps), deps, turnSignal(extra.signal)), true));
    server.registerTool('takt_update_goal_branches', {
      title: 'Correct a goal integration branch', description: 'Correct the saved integration branch of a goal whose pull request destination changed after registration, with a required reason saved in its work log. Updates the goal record and, when completion evidence is saved, the completion target branch, so inclusion is checked against the corrected branch. Does not change the base of an existing goal PR; change it on the hosting service as well. Rejects completed, paused and aborted goals and the goal branch itself as the destination. Afterwards use takt_check_goal_completion to complete the goal when its content is already included in the corrected branch. Responses fit 64 KiB, with explicit truncation. Read saved reasons with takt_get_goal path workLog.summary, recordId and textOffset/maxBytes.',
      inputSchema: updateGoalBranchesInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal branch correction failed', (deps) => updateTaktGoalBranches(projectInput(input, deps), deps, turnSignal(extra.signal)), true));
    server.registerTool('takt_check_goal_completion', {
      title: 'Check goal PR completion', description: 'For a completed branch-mode goal, included reports whether its saved reviewed SHA is an ancestor of the local integration target or, if absent, its origin tracking branch. The check uses existing refs and does not fetch. Complete an awaiting-merge goal when its saved PR is merged from the goal branch into the saved integration branch, even after squash merging or additional PR commits. A matching saved PR that is closed without merging prevents completion even if the content is included. A created goal retaining completion evidence and its merged PR can also complete; other created goals are rejected. Awaiting-merge goals use the existing content comparison when the matching PR is open, no PR is saved, GitHub is unavailable, or PR identity or branches do not match. Paused and aborted goals cannot complete. Use this after a PR merge task completion event reports a merge, or when patrol discovers an external human merge; no corrective integration task is needed. Responses fit 64 KiB, with explicit truncation. Read saved completion fields with takt_get_goal path and textOffset/maxBytes.',
      inputSchema: goalWriteInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal completion check failed', (deps) => checkTaktGoalCompletion(projectInput(input, deps), deps, turnSignal(extra.signal)), true));
    server.registerTool('takt_get_goal_diff', {
      title: 'Read goal differences', description: 'Return bounded file counts and optionally a literal file patch, with explicit truncation. Compares task result against goal, or goal against integration target. Responses fit 64 KiB, with explicit truncation. Reduce limit or select file to retrieve omitted details.',
      inputSchema: goalDiffInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal diff failed', (deps) => getTaktGoalDiff(projectInput(input, deps), deps, turnSignal(extra.signal)), false));
    server.registerTool('takt_get_goal_history', {
      title: 'Read goal history', description: 'Return bounded commit history for a goal or its task result, with explicit message and count truncation. Responses fit 64 KiB, with explicit truncation. Reduce limit or select taskName to narrow the history.',
      inputSchema: goalHistoryInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal history failed', (deps) => getTaktGoalHistory(projectInput(input, deps), deps, turnSignal(extra.signal)), false));
    server.registerTool('takt_get_goal_relation', {
      title: 'Read goal containment', description: 'Return compared SHAs, containment in the integration target, and the number of goal commits ahead of that target. Responses fit 64 KiB, with explicit truncation. Read saved fields with takt_get_goal path.',
      inputSchema: goalWriteInputSchema,
    }, (input, extra) => operation(input.cwd, 'Goal relation failed', (deps) => getTaktGoalRelation(projectInput(input, deps), deps, turnSignal(extra.signal)), false));
  }

  if (options.toolSet === 'all') {
    server.registerTool('takt_cleanup_tasks', {
      title: 'Clean up stopped tasks',
      description: 'Select stopped tasks by statuses, goalId or branch; at least one filter and a reason are required. Running tasks are excluded. Branch alone selects completed tasks. Without confirm true, return the selected tasks without deleting anything. With confirm true, use the same cleanup as the task list. Responses fit 64 KiB with explicit truncation.',
      inputSchema: cleanupTasksInputSchema,
    }, (input) => operation(input.cwd, 'Task cleanup failed', (deps) => cleanupTaktTasks(input, deps), false));
  }

  if (options.toolSet === undefined || options.toolSet === 'all') {
    server.registerTool(
      'takt_enqueue_task',
      {
        title: 'Enqueue TAKT task',
        description: 'Save a pending TAKT task into .takt/tasks.yaml. Optionally link an existing issue or create one. Explicit draftPr overrides project and global draft settings; omission preserves inheritance. Success returns saved worktree, autoPr, and draftPr (null when omitted). Run queued tasks with `takt run` or monitor continuously with `takt watch`. Responses fit 64 KiB, with explicit truncation. Read saved task state with takt_list_tasks offset/limit.',
        inputSchema: enqueueTaskInputSchema,
      },
      (input, extra) => operation(input.cwd, 'Task enqueue failed', (deps) => enqueueTaktTask(projectInput(input, deps), deps, turnSignal(extra.signal))),
    );
    server.registerTool(
      'takt_create_goal',
      {
        title: 'Create TAKT goal',
        description: 'Register a new goal through the existing creation flow. The id must be an unused UUID and cwd the absolute path to the Git repository root. objective, outOfScope, acceptanceCriteria and constraints are saved as given; include compatibility with the agreed scope to keep or drop, or not applicable. Specifications, startBranch and integrationBranch are optional. The same id cannot be registered twice. Responses fit 64 KiB, with explicit truncation. Read the saved goal with takt_get_goal and list registered goals with takt_list_goals.',
        inputSchema: createGoalInputSchema,
      },
      (input, extra) => operation(input.cwd, 'Goal creation failed', (deps) => createTaktGoal(projectInput(input, deps), deps, turnSignal(extra.signal))),
    );
    server.registerTool(
      'takt_answer_goal_question',
      {
        title: 'Answer a goal question',
        description: 'Answer one pending question on a goal. Use answer.text for a question and answer.report (completed or unable) for an operation_request. The answer is recorded with source mcp. If delivery to the manager fails after the answer is saved, the answer stays saved and the TAKT daemon delivers it later; do not answer again. Questions for retired approval inquiries cannot be answered. Responses fit 64 KiB, with explicit truncation. Read the saved answer with takt_get_goal_question and path answer.text.',
        inputSchema: answerGoalQuestionInputSchema,
      },
      (input, extra) => operation(input.cwd, 'Goal question answer failed', (deps) => answerTaktGoalQuestion(projectInput(input, deps), deps, turnSignal(extra.signal))),
    );
    server.registerTool(
      'takt_approve_goal_proposal',
      {
        title: 'Approve a goal proposal',
        description: 'Approve the pending goal proposal selected by revision and conversationId, with the same handling as choosing to register in the TUI registration dialog. conversationId is required and must be the owning conversation returned by takt_list_goal_proposals. Registers the goal and returns it. A changed proposal or a conversationId that does not own the proposal returns an error. Read pending proposals with takt_list_goal_proposals and their text with takt_get_goal_proposal.',
        inputSchema: approveGoalProposalInputSchema,
      },
      (input, extra) => operation(input.cwd, 'Goal proposal approval failed', (deps) => approveTaktGoalProposal(projectInput(input, deps), deps, turnSignal(extra.signal)), false),
    );
    server.registerTool(
      'takt_reject_goal_proposal',
      {
        title: 'Reject a goal proposal',
        description: 'Dismiss the pending goal proposal selected by revision and conversationId without registering the goal, with the same handling as dismissing the TUI registration dialog. conversationId is required and must be the owning conversation returned by takt_list_goal_proposals. Returns the dismissed revision. A changed proposal or a conversationId that does not own the proposal returns an error. Read pending proposals with takt_list_goal_proposals and their text with takt_get_goal_proposal.',
        inputSchema: rejectGoalProposalInputSchema,
      },
      (input, extra) => operation(input.cwd, 'Goal proposal rejection failed', (deps) => rejectTaktGoalProposal(projectInput(input, deps), deps, turnSignal(extra.signal)), false),
    );
    server.registerTool(
      'takt_create_goal_proposal',
      {
        title: 'Create a goal proposal',
        description: 'Create the pending goal proposal of the current manager conversation from the given summary, with the same handling as a proposal the manager presents for registration. This tool requires that no proposals are pending. Read pending proposals with takt_list_goal_proposals and use takt_reject_goal_proposal to dismiss them. Returns the created proposal revision, conversationId, repositoryDirectory and field list. Approve it with takt_approve_goal_proposal or dismiss it with takt_reject_goal_proposal.',
        inputSchema: createGoalProposalInputSchema,
      },
      (input, extra) => operation(input.cwd, 'Goal proposal creation failed', (deps) => createTaktGoalProposal(projectInput(input, deps), deps, turnSignal(extra.signal)), false),
    );
  }

  server.registerTool(
    TAKT_MCP_READ_ONLY_TOOL_NAMES[2],
    {
      title: 'List TAKT goals',
      description: 'Read goals saved in .takt/goals/. Invalid saved records return individual errors alongside healthy goals. Path, access, and traversal identity failures remain whole-tool errors. Responses fit 64 KiB, with explicit truncation. Use offset for healthy goals and errorOffset for errors, both defaulting to 0. Optional limit (1-50, default 50) bounds each collection. Optional state selects open, finished (completed or aborted) or all goals (default all); invalid records are always reported as errors. Pass nextOffset as offset and errorPage.nextOffset as errorOffset for continuation, or use takt_get_goal for one healthy goal. pullRequest may include state (open, merged or closed) when GitHub confirms the saved pull request; state is omitted when it cannot be confirmed.',
      inputSchema: listGoalsInputSchema,
    },
    (input, extra) => operation(input.cwd, 'Goal list failed', (deps) => listTaktGoals(projectInput(input, deps), deps, turnSignal(extra.signal))),
  );

  server.registerTool(
    TAKT_MCP_READ_ONLY_TOOL_NAMES[3],
    {
      title: 'Get a TAKT goal',
      description: 'Read goal state, completion, pending questions and recent work. Select saved fields with path, optionally recordId, offset/limit or textOffset/maxBytes to retrieve omitted content. pullRequest may include state (open, merged or closed) when GitHub confirms the saved pull request; state is omitted when it cannot be confirmed. Responses fit 64 KiB, with explicit truncation.',
      inputSchema: getGoalInputSchema,
    },
    (input, extra) => operation(input.cwd, 'Goal read failed', (deps) => getTaktGoal(projectInput(input, deps), deps, turnSignal(extra.signal)), true, [], undefined, input.path === undefined),
  );

  server.registerTool(
    TAKT_MCP_READ_ONLY_TOOL_NAMES[0],
    {
      title: 'List TAKT tasks',
      description: `Read a compact summary of project tasks and their run state. Goal tasks include goalIntegration (integrated / not_integrated / unknown / direct_push) and goalIntegrationReason when unknown. direct_push identifies PR merge tasks that publish directly to the PR branch and does not confirm successful integration. Individual worktree or run failures return that task's available basic information with an error while preserving the other tasks. Invalid worktree references are not read. Queue or cwd access failures remain whole-tool errors. Logs and report contents are not loaded. Responses fit 64 KiB, with explicit truncation. Use offset/limit for continuation. Optional view workspace is manager only. ${workspaceRetrieval}`,
      inputSchema: listTasksInputSchema,
    },
    (input, extra) => input.view === 'workspace' ? workspaceOperation(async () => {
      if (options.toolSet !== 'manager') throw new Error('Workspace view is only available to managers');
      const assignment = await currentAssignment();
      if (assignment.kind !== 'workspace') throw new Error('Manager does not belong to a workspace');
      return { id: assignment.workspaceId, name: assignment.name, repositoryDirectories: assignment.repositoryDirectories };
    }, input) : operation(input.cwd, 'Task list failed', (deps) => listTaktTasks(projectInput(input, deps), deps, turnSignal(extra.signal))),
  );

  server.registerTool(
    TAKT_MCP_READ_ONLY_TOOL_NAMES[1],
    {
      title: 'Get TAKT run details',
      description: 'Read run metadata and body-free step/report lists with offset/limit. currentStep is the current step recorded for the run: the top-level step, or the branch step once a branch of a top-level parallel step starts a step of its child workflow. currentStepPath lists the running position as { workflow, step } entries from the top-level workflow down to the leaf step (the top-level step itself, a step inside child workflows, a parallel step itself, or a _loop_judge_ step in the workflow of the step that triggered it), and only its last entry carries startedAt and executionCount. When currentStep names a top-level parallel branch, the path goes through the parallel step and that branch while the latest step started in that branch in the current run of the parallel step runs. Once that step has completed or the child workflow of the branch has ended, the leaf is the parallel step itself, with the start of its current run, until the branch logs its next start. currentStepStartedAt and currentStepExecutionCount are the same values and belong to that leaf, not to currentStep. executionCount counts starts of the leaf from the same call site in the latest log; 0 means its start is not logged yet and the path holds only currentStep, and null means unknown. Task text is omitted by default. Use view task with offset/maxBytes for forward UTF-8 task text; pass task.nextOffset as offset to continue. Use view log and optional stepIndex (default last) for a log tail, or view report and report filename for one report. Use view instructions with offset/limit (1-50) to list saved instructions, then instructionId and offset/maxBytes for their forward UTF-8 text. Text uses offset/maxBytes; log offset counts backwards from the end. Follow nextOffset to retrieve omitted content. Responses fit 64 KiB, with explicit truncation.',
      inputSchema: getRunInputSchema,
    },
    (input) => operation(input.cwd, 'Run read failed', (deps) => getTaktRun(projectInput(input, deps), deps)),
  );

  server.registerTool(
    TAKT_MCP_READ_ONLY_TOOL_NAMES[4],
    {
      title: 'List goal proposals',
      description: 'List the goal proposals currently pending registration approval in the manager conversation of this project, the same state as the TUI registration dialog. Returns proposal summaries with its revision, conversationId, repositoryDirectory and fields (path, totalBytes and, for lists, totalCount), or an empty list when nothing is pending. Use offset and limit (1-50) to page through proposals and follow nextOffset. After approving or rejecting a proposal, restart listing at offset 0 before continuing because pending entries shift. Proposal text is not included; read it with takt_get_goal_proposal before approving. Responses fit 64 KiB, with explicit truncation.',
      inputSchema: listGoalProposalsInputSchema,
    },
    (input) => operation(input.cwd, 'Goal proposal list failed', (deps) => listTaktGoalProposals(projectInput(input, deps), deps), false),
  );

  server.registerTool(
    TAKT_MCP_READ_ONLY_TOOL_NAMES[5],
    {
      title: 'Get a goal proposal',
      description: 'Read the pending goal proposal owned by conversationId and selected by revision, as returned by takt_list_goal_proposals. Omitting revision reads the first proposal within the allowed project root, in the same order as the list. Select path from its fields list, for example summary.objective or summary.acceptanceCriteria.0, and use textOffset/maxBytes for forward UTF-8 text or offset/limit (1-50) for lists. Follow nextOffset for continuation. Without path, returns the whole proposal. Every response includes revision; approve with the revision you read. A conversationId that does not own the proposal returns an error. Responses fit 64 KiB, with explicit truncation.',
      inputSchema: getGoalProposalInputSchema,
    },
    (input) => operation(input.cwd, 'Goal proposal read failed', (deps) => getTaktGoalProposal(projectInput(input, deps), deps), false),
  );

  if (options.toolSet === undefined || options.toolSet === 'all') {
    server.registerTool(
      'takt_tell_run',
      {
        title: 'Send an instruction to a running TAKT task',
        description: 'Append an additional instruction to a running worktree-clone run after rechecking its identity and status. Responses fit 64 KiB, with explicit truncation. Read task state with takt_list_tasks offset/limit, and run state with takt_get_run and runSlug. Read saved instructions with takt_get_run, runSlug and view instructions using offset/limit (1-50), or select instructionId and offset/maxBytes for forward UTF-8 text. Follow nextOffset for continuation.',
        inputSchema: tellRunInputSchema,
      },
      (input) => operation(input.cwd, 'Run tell failed', (deps) => tellTaktRun(projectInput(input, deps), deps)),
    );
  }

  return server;
}
