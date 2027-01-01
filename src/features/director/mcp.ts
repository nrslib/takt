import { DirectorInquiryWithdrawalSchema, type DirectorInquiryWithdrawal } from '../../core/daemon/directorInquiry.js';
import type { TurnToolScope } from '../daemonTurn/toolScope.js';
import { ManagerRepositoriesError, resolveManagerRepositories } from './managerRepositories.js';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';
import { acquireRepositoryAssignmentLocks } from '../../infra/conversations/assignmentLock.js';
import type { DaemonSaveLockTiming } from '../../core/daemon/io.js';
import { FileLockBusyError } from '../../infra/daemon/lock.js';
import type { McpResponseResources } from '../mcp/responseResources.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import type { CallToolResult, RequestId } from '@modelcontextprotocol/sdk/types.js';
import { packageVersion } from '../../shared/package-info.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { listPendingInquiries } from '../../infra/goals/pending-inquiries.js';
import { DirectorNotificationTargetSchema, type DirectorNotificationSubject } from '../../infra/daemon/notifications.js';
import { listTaktGoals, getTaktGoal, errorResult } from '../mcp/operations.js';
import { getGoalInputSchema, listGoalsInputSchema, goalWriteInputSchema, listGoalQuestionsInputSchema, getGoalQuestionInputSchema, answerGoalQuestionInputSchema } from '../mcp/schemas.js';
import { GoalQuestionRouteSchema } from '../../infra/goals/schema.js';
import { getTaktGoalQuestion, listTaktGoalQuestions } from '../mcp/goalQuestionOperations.js';
import { answerDirectorGoalQuestion, assertDirectorGoalTarget, escalateDirectorGoalQuestion, type DirectorGoalTarget } from './goalQuestions.js';
import { jsonResult, pagedResult } from '../mcp/response.js';
import { listDirectorManagers, resolveDirectorManager } from './managers.js';
import { resolveDirectorNotificationSubject } from './notificationTarget.js';
import { directorNotificationTargetPrefix } from './notificationDisplay.js';
import { githubLookupInput, readUnassignedGitHubItem } from './githubLookup.js';
import { DirectorHistory, getDirectorHistorySchema, listDirectorHistorySchema } from './history.js';
import { DirectorMessageOriginSchema, type DirectorMessageOrigin } from '../../infra/conversations/schema.js';
import { listDirectorGoalActivity } from './goalActivity.js';
import { MAX_WATCH_ENTRIES } from '../daemon/watchers/files.js';
import { GithubAccountSchema } from '../../core/models/daemon-config-schema.js';
import { readManagerGithubAccounts } from '../../infra/config/global/managerGithubAccounts.js';
import { withManagerGithubAccount } from '../manager/githubAccount.js';

export const DIRECTOR_MCP_SERVER_NAME = 'takt_director';
const WITHDRAW_INQUIRY_TOOL = 'takt_withdraw_manager_inquiry';
export const DIRECTOR_TOOL_NAMES = [
  'takt_add_manager', 'takt_fire_manager', 'takt_set_manager_github_account',
  'takt_list_managers', 'takt_list_goals', 'takt_get_goal', 'takt_list_goal_activity', 'takt_list_manager_inquiries', 'takt_tell_manager', WITHDRAW_INQUIRY_TOOL, 'takt_notify_human',
  'takt_list_director_history', 'takt_get_director_history', 'takt_get_github_item',
  'takt_list_goal_questions', 'takt_get_goal_question', 'takt_answer_goal_question', 'takt_set_goal_question_route', 'takt_escalate_goal_question',
] as const;
export const DIRECTOR_TOOL_ALLOWLIST = DIRECTOR_TOOL_NAMES.map((name) => `mcp__${DIRECTOR_MCP_SERVER_NAME}__${name}`);

export interface DirectorStateActions {
  setQuestionRoute(target: DirectorGoalTarget, route: 'human' | 'director', origin: DirectorMessageOrigin): Promise<Record<string, unknown>>;
  authorizeAddManager(): void;
  addManager(canonicalRepositoryDirectories: readonly string[], signal: AbortSignal,
    assignmentLockTiming: DaemonSaveLockTiming, githubAccount?: string): Promise<{ managerId: string }>;
  setManagerGithubAccount(managerId: string, githubAccount: string | null, signal: AbortSignal): Promise<{ managerId: string; githubAccount: string | null }>;
  fireManager(managerId: string, signal: AbortSignal): Promise<{ managerId: string }>;
  tellManager(managerId: string, text: string, origin: DirectorMessageOrigin, cwd?: string, imageAttachmentIds?: readonly string[]): Promise<Record<string, unknown>>;
  withdrawManagerInquiry(input: DirectorInquiryWithdrawal, signal: AbortSignal, failIfAssignmentLocked: boolean): Promise<{ status: 'answered' | 'withdrawn' }>;
  notifyHuman(message: string, subject?: DirectorNotificationSubject): Promise<{ id: string; message: string; saved?: boolean }>;
}

export function createDirectorMcpServer(configDirectory: string, actions: DirectorStateActions, signal: AbortSignal,
  responses: McpResponseResources, turnScope?: TurnToolScope): McpServer {
  const server = new McpServer({ name: 'takt-director', version: packageVersion });
  const addInput = z.object({ repositoryDirectory: z.string().min(1).optional(),
    repositoryDirectories: z.array(z.string().min(1)).min(1).optional(), githubAccount: GithubAccountSchema.optional() }).strict()
    .refine(input => (input.repositoryDirectory === undefined) !== (input.repositoryDirectories === undefined),
      'Supply exactly one of repositoryDirectory or repositoryDirectories');
  type ManagerPreparation = { suppliedDirectories: readonly string[]; directories: readonly string[] };
  type PreparedTool = (ManagerPreparation & { assignmentLockTiming: DaemonSaveLockTiming }) | { error: unknown }
    | { failIfAssignmentLocked: true };
  const preparedTools = new Map<RequestId, PreparedTool>();
  const requests = responses.bind(server, signal, async (messages, active, retain) => {
    const prepared = new Map<RequestId, PreparedTool>();
    const recordPreparation = (id: RequestId, value: PreparedTool) => {
      prepared.set(id, value);
      preparedTools.set(id, value);
    };
    await retain('director-prepared-requests', async () => async () => {
      for (const [id, value] of prepared) if (preparedTools.get(id) === value) preparedTools.delete(id);
    });
    const managers = new Map<RequestId, ManagerPreparation>();
    for (const message of messages) {
      if (message.method !== 'tools/call' || message.params?.name !== 'takt_add_manager') continue;
      try {
        const input = addInput.parse(message.params.arguments);
        actions.authorizeAddManager();
        const suppliedDirectories = input.repositoryDirectory === undefined ? input.repositoryDirectories! : [input.repositoryDirectory];
        managers.set(message.id, { suppliedDirectories, directories: await resolveManagerRepositories(suppliedDirectories, active) });
      } catch (error) { recordPreparation(message.id, { error }); }
    }
    const directories = [...managers.values()].flatMap((value) => value.directories);
    if (directories.length === 0) return;
    try {
      await retain('director-assignment-locks', async () => {
        const { release, timing } = await acquireRepositoryAssignmentLocks(configDirectory, directories, active);
        for (const [id, value] of managers) recordPreparation(id, { ...value, assignmentLockTiming: timing });
        return release;
      });
    } catch (error) {
      for (const id of managers.keys()) recordPreparation(id, { error });
      return;
    }

    // This response holds repository locks while another operation holding a manager lock could wait on them.
    for (const message of messages) {
      if (message.method === 'tools/call' && message.params?.name === WITHDRAW_INQUIRY_TOOL) {
        recordPreparation(message.id, { failIfAssignmentLocked: true });
      }
    }
  });
  const managerId = z.string().regex(/^manager-[a-f0-9]{64}$/);
  const history = new DirectorHistory(configDirectory);
  const page = { offset: z.number().int().safe().nonnegative().optional(), limit: z.number().int().min(1).max(50).optional() };
  const guarded = <T>(action: (value: T, requestSignal: AbortSignal, requestId: RequestId) => Promise<CallToolResult>) => async (value: T, extra: { requestId: RequestId }): Promise<CallToolResult> => {
    try {
      const execute = async () => { signal.throwIfAborted(); return requests.run(extra.requestId, (active) => action(value, active, extra.requestId)); };
      return await (turnScope === undefined ? execute() : turnScope.run(execute));
    }
    catch (error) {
      if (error instanceof ManagerRepositoriesError) return jsonResult({ errors: error.errors.map(({ repositoryDirectory, reason }) =>
        ({ repositoryDirectory, reason: safeExternalErrorMessage(reason) })) }, true);
      return errorResult('Director operation failed', error);
    }
  };
  server.registerTool('takt_add_manager', { description: `Prepare or restore one manager for the explicit absolute repository path or paths supplied by the human. Use repositoryDirectory for one path or repositoryDirectories for an array, never both. Multiple repositories share a workspace manager. Accept at most ${MAX_WATCH_ENTRIES} repositories per request and ${MAX_WATCH_ENTRIES} distinct daemon routes including existing assignments; count already routed repositories only once. Reject limit violations before saving. Reject the entire request for any invalid or duplicate repository. Never discover repositories under a parent directory. Return managerId without creating a goal.`,
    inputSchema: addInput },
  guarded(async (_value: z.infer<typeof addInput>, active, requestId) => {
    const prepared = preparedTools.get(requestId);
    if (prepared === undefined || 'failIfAssignmentLocked' in prepared) throw new Error('Manager request was not prepared');
    if ('error' in prepared) throw prepared.error;
    active.throwIfAborted();
    try { return jsonResult(await actions.addManager(prepared.directories, active, prepared.assignmentLockTiming,
      ...(_value.githubAccount === undefined ? [] : [_value.githubAccount]))); }
    catch (error) {
      // The caller already supplied these paths; keep them separate from sanitized internal error details.
      return jsonResult({ repositoryDirectories: prepared.suppliedDirectories, reason: safeExternalErrorMessage(error) }, true);
    }
  }));
  server.registerTool('takt_set_manager_github_account', {
    description: 'Assign or replace the GitHub.com gh username for an existing manager. Set githubAccount to null to remove the assignment. Subsequent operations use the current assignment. This does not log in to gh.',
    inputSchema: z.object({ managerId, githubAccount: GithubAccountSchema.nullable() }).strict(),
  }, guarded(async (value: { managerId: string; githubAccount: string | null }, active) =>
    jsonResult(await actions.setManagerGithubAccount(value.managerId, value.githubAccount, active))));
  server.registerTool('takt_fire_manager', { description: 'Remove a manager from the director list only on a human request. Refuse when any assigned goal is unfinished. Preserve repositories, goals, branches, and conversations.',
    inputSchema: z.object({ managerId }).strict() },
  guarded(async (value: { managerId: string }, active) => jsonResult(await actions.fireManager(value.managerId, active))));
  server.registerTool('takt_list_managers', { description: 'List every manager assigned to this daemon.', inputSchema: z.object(page).strict() },
    guarded(async (value: { offset?: number; limit?: number }) => {
      const offset = value.offset ?? 0;
      const { managers, errors } = await listDirectorManagers(configDirectory);
      const accounts = await readManagerGithubAccounts(configDirectory);
      return pagedResult('managers', managers.slice(offset, offset + (value.limit ?? 50)).map((assignment) => ({
        id: conversationId(assignment), assignment,
        ...(Object.hasOwn(accounts, conversationId(assignment)) ? { githubAccount: accounts[conversationId(assignment)] } : {}),
      })), managers.length, offset, false, { errors });
    }));
  server.registerTool('takt_list_goals', { description: 'Read saved goals and states of an assigned manager repository. Optional state selects open, finished (completed or aborted) or all goals (default all).',
    inputSchema: listGoalsInputSchema.extend({ managerId }).strict() }, guarded(async (value: z.infer<typeof listGoalsInputSchema> & { managerId: string }) => {
    const assignment = await resolveDirectorManager(configDirectory, value.managerId);
    if (!assignment.repositoryDirectories.includes(value.cwd)) throw new Error('Repository is outside manager assignment');
    return withManagerGithubAccount(configDirectory, value.managerId, () => listTaktGoals(value, { readOnly: true, allowedProjectRoot: value.cwd }, signal));
  }));
  server.registerTool('takt_get_goal', { description: 'Read saved goal detail; never read run internals.',
    inputSchema: getGoalInputSchema.extend({ managerId }).strict() }, guarded(async (value: z.infer<typeof getGoalInputSchema> & { managerId: string }) => {
    const assignment = await resolveDirectorManager(configDirectory, value.managerId);
    if (!assignment.repositoryDirectories.includes(value.cwd)) throw new Error('Repository is outside manager assignment');
    const read = () => getTaktGoal(value, { readOnly: true, allowedProjectRoot: value.cwd }, signal);
    return value.path !== undefined ? read() : withManagerGithubAccount(configDirectory, value.managerId, read);
  }));
  const activityInput = goalWriteInputSchema.partial({ goalId: true }).extend({ managerId, ...page }).strict();
  server.registerTool('takt_list_goal_activity', {
    description: 'Read saved task activity for a registered goal or all goals in one assigned repository. Running, finishing and queued tasks appear before recent terminal work. The response reports its scope and when the task state was read. Running is a saved state and process liveness is unverified. Follow nextOffset for other saved tasks. A read error does not establish that the repository has no active work.',
    inputSchema: activityInput,
  }, guarded((input: z.infer<typeof activityInput>, active) => listDirectorGoalActivity(configDirectory, input, active)));
  server.registerTool('takt_list_manager_inquiries', { description: 'Read pending human inquiries of an assigned manager.',
    inputSchema: z.object({ managerId, ...page }).strict() }, guarded(async (value: { managerId: string; offset?: number; limit?: number }) => {
    const assignment = await resolveDirectorManager(configDirectory, value.managerId);
    const offset = value.offset ?? 0;
    const result = await listPendingInquiries(configDirectory, assignment);
    return pagedResult('inquiries', result.inquiries.slice(offset, offset + (value.limit ?? 50)), result.inquiries.length, offset,
      result.errors.length > 0, { errors: result.errors.map(({ repositoryDirectory, goalId }) => ({ repositoryDirectory, goalId })) });
  }));
  server.registerTool('takt_tell_manager', { description: 'Save a message for a manager through daemon IPC and return accepted with operationId and managerId immediately. Saved messages are processed in order. Replies, failures, and interruptions are saved and delivered to the director as events with the same operationId and managerId. The director decides what to notify the human. Acceptance does not mean a requested merge succeeded. Never automatically resend an accepted message. Optional imageAttachmentIds forwards only selected images received in this Director conversation, using IDs from its image attachment information. Drafts and images from other conversations are not eligible. Any unavailable image rejects the entire message.',
    inputSchema: z.object({ managerId, cwd: z.string().min(1).optional().describe('Assigned repository cwd. Specify it for repository-specific requests, including merge instructions.'), text: z.string().min(1), origin: DirectorMessageOriginSchema.describe('Use director for your own request. Use human only to relay an instruction received from a person; put that instruction in text and keep your own requests separate.'),
      imageAttachmentIds: z.array(z.uuid()).optional().describe('Optional image IDs received in this Director conversation, available in its image attachment information. Choose only images the manager needs. The whole message is rejected if any image is unavailable; saved drafts and other conversations are not eligible.') }).strict() }, guarded(async (value: { managerId: string; cwd?: string; text: string; origin: DirectorMessageOrigin; imageAttachmentIds?: string[] }) => {
    const assignment = await resolveDirectorManager(configDirectory, value.managerId);
    if (value.cwd !== undefined && !assignment.repositoryDirectories.includes(value.cwd)) throw new Error('Repository is outside manager assignment');
    signal.throwIfAborted();
    return jsonResult(await actions.tellManager(value.managerId, value.text, value.origin, value.cwd, value.imageAttachmentIds));
  }));
  server.registerTool(WITHDRAW_INQUIRY_TOOL, {
    description: 'Withdraw one human inquiry when a human explicitly instructed the same manager about the same pending decision and takt_tell_manager already accepted the instruction. Use only in a human message turn. Supply the accepted operationId and exact target. Keep separate inquiries pending. The saved status is withdrawn or answered if a human already answered. Withdrawal grants no approval and sends no message to the manager.',
    inputSchema: DirectorInquiryWithdrawalSchema,
  }, guarded(async (input: DirectorInquiryWithdrawal, active, requestId) => {
    const prepared = preparedTools.get(requestId);
    const failIfAssignmentLocked = prepared !== undefined && 'failIfAssignmentLocked' in prepared;
    try { return jsonResult({ ...input, ...await actions.withdrawManagerInquiry(input, active, failIfAssignmentLocked) }); }
    catch (error) {
      if (!(error instanceof FileLockBusyError)) throw error;
      throw new Error('Retry inquiry withdrawal in a separate MCP request because a manager or repository assignment lock is held');
    }
  }));
  server.registerTool('takt_list_director_history', {
    description: 'List previous requests sent to managers by this director, in acceptance order unless order is newest_first, or saved director notifications in newest-first order, ordered by ID when saved at the same time. Set managerResultsOnly for notices about manager results. Use delegations to find manager results whether or not any notice exists. Read the full result with takt_get_director_history using kind notification and the notification id. managerResultOperationId is for correlation and can refer to a turn without a delegation record. Use offset, limit and nextOffset to page through every entry. Previews can be incomplete. Use takt_get_director_history with a delegation operationId or notification id for full text. These are historical records; check current goal and question state separately.',
    inputSchema: listDirectorHistorySchema,
  }, guarded((input: z.infer<typeof listDirectorHistorySchema>, active) => history.list(input, active)));
  server.registerTool('takt_get_director_history', {
    description: 'Read a saved director record by ID. For a delegation use its operationId as id and field request (default) or reply. Read reply for the saved result even when the result event has not been processed. reply has a null page when no result text has been saved. Its notificationId identifies a human-facing notice if one has been recorded. For a notification use its id and read any saved goal or question target. Follow page.nextOffset to retrieve complete UTF-8 text. A watch_observation target describes the event that triggered the turn. It may only be a candidate for the notification target. Historical bodies and observed question IDs describe the past.',
    inputSchema: getDirectorHistorySchema,
  }, guarded((input: z.infer<typeof getDirectorHistorySchema>, active) => history.get(input, active)));
  server.registerTool('takt_get_github_item', {
    description: 'Read details for one GitHub.com Issue or pull request, or review and CI status for one pull request. If the repository has an assigned manager, returns assigned and its manager IDs. Use takt_tell_manager for an assigned repository. This tool performs no GitHub writes and does not create a manager.',
    inputSchema: githubLookupInput,
  }, guarded(async (input: z.infer<typeof githubLookupInput>, active) => jsonResult(await readUnassignedGitHubItem(configDirectory, input, active))));
  server.registerTool('takt_notify_human', { description: 'Save a director notification and show it in the director conversation. The saved flag reports whether a new notification was recorded. New notifications from this turn are grouped into one post when director Slack is configured.',
    inputSchema: z.object({ message: z.string().min(1).describe('Notification body. The application displays the speaker.'),
      target: DirectorNotificationTargetSchema.optional() }).strict() },
  guarded(async (value: { message: string; target?: z.infer<typeof DirectorNotificationTargetSchema> }) => {
    const subject = value.target === undefined ? undefined : await resolveDirectorNotificationSubject(configDirectory, value.target);
    signal.throwIfAborted();
    const message = value.target === undefined ? value.message : directorNotificationTargetPrefix(value.target) + value.message;
    const notification = await actions.notifyHuman(message, subject);
    return jsonResult(notification);
  }));
  server.registerTool('takt_list_goal_questions', { description: 'Read pending and historical questions and answers of an assigned goal.',
    inputSchema: listGoalQuestionsInputSchema.extend({ managerId }).strict() }, guarded(async (value: z.input<typeof listGoalQuestionsInputSchema> & { managerId: string }) => {
    await assertDirectorGoalTarget(configDirectory, value);
    return listTaktGoalQuestions(value, { readOnly: true, allowedProjectRoot: value.cwd });
  }));
  server.registerTool('takt_get_goal_question', { description: 'Read a saved question and its answer, including human answers.',
    inputSchema: getGoalQuestionInputSchema.extend({ managerId }).strict() }, guarded(async (value: z.input<typeof getGoalQuestionInputSchema> & { managerId: string }) => {
    await assertDirectorGoalTarget(configDirectory, value);
    return getTaktGoalQuestion(value, { readOnly: true, allowedProjectRoot: value.cwd });
  }));
  server.registerTool('takt_answer_goal_question', { description: 'Answer a pending question addressed to the director. Never answer a human question.',
    inputSchema: answerGoalQuestionInputSchema.extend({ managerId }).strict() }, guarded(async (value: z.input<typeof answerGoalQuestionInputSchema> & { managerId: string }) => {
    const answer = await answerDirectorGoalQuestion(configDirectory, value, value.questionId, value.answer, signal);
    return jsonResult({ questionId: value.questionId, answer });
  }));
  const routeInput = listGoalQuestionsInputSchema.pick({ cwd: true, goalId: true }).extend({ managerId, questionRoute: GoalQuestionRouteSchema, origin: DirectorMessageOriginSchema }).strict();
  server.registerTool('takt_set_goal_question_route', { description: 'Change the goal question route only to relay a current human instruction. Autonomous director decisions are rejected.', inputSchema: routeInput },
    guarded(async (value: z.infer<typeof routeInput>) => jsonResult(await actions.setQuestionRoute(value, value.questionRoute, value.origin))));
  const escalateInput = getGoalQuestionInputSchema.pick({ cwd: true, goalId: true, questionId: true }).extend({ managerId }).strict();
  server.registerTool('takt_escalate_goal_question', { description: 'Hand an uncertain director question directly to a human without changing the goal route.', inputSchema: escalateInput },
    guarded(async (value: z.infer<typeof escalateInput>) => jsonResult(await escalateDirectorGoalQuestion(configDirectory, value, value.questionId, signal))));
  return server;
}
