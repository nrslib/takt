import { isAbsolute } from 'node:path';
import { z } from 'zod/v4';
import { ConversationIdSchema, ManagerConversationAssignmentSchema } from '../../infra/conversations/schema.js';
import { GoalSummaryInputSchema } from '../../infra/goals/schema.js';
import { GoalProposalRequestSchema } from '../../shared/types/goal-proposal-request.js';

export { MAKE_GOAL_COMMAND, MAKE_GOALS_COMMAND } from '../../shared/conversations/goal-proposal-command.js';
export { CLEAR_COMMAND } from '../../shared/conversations/commands.js';

const id = z.uuid();
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const directorGoalTarget = z.object({ managerId: z.string().regex(/^manager-[a-f0-9]{64}$/u),
  repositoryDirectory: z.string().refine(isAbsolute), goalId: id }).strict();
export const ConversationCommandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('message'), text: z.string().min(1), display: z.boolean().optional(), requestProposal: z.boolean().optional(),
    requestProposalBatch: z.literal(true).optional(), goalProposalRequest: GoalProposalRequestSchema.optional(),
    inheritAgentOverrides: z.literal(true).optional(), proposalReference: z.object({ proposalId: id, revision }).strict().optional(),
    goalRevisionTarget: directorGoalTarget.optional(), imageAttachmentIds: z.array(id).refine((ids) => new Set(ids).size === ids.length).optional() }).strict()
    .refine((command) => command.requestProposalBatch !== true || command.requestProposal === true && command.proposalReference === undefined)
    .refine(({ goalRevisionTarget, goalProposalRequest, proposalReference }) => goalRevisionTarget === undefined
      || goalProposalRequest?.mode === 'single' && proposalReference === undefined)
    .refine(({ goalProposalRequest, requestProposal, requestProposalBatch }) => goalProposalRequest === undefined
      || requestProposal === true && (goalProposalRequest.mode === 'batch') === (requestProposalBatch === true)),
  z.object({ kind: z.literal('approve_summary'), proposalId: id, revision, conversationId: ConversationIdSchema, requirePending: z.boolean().optional(), createIssue: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal('verify_summary_quint'), proposalId: id, revision, conversationId: ConversationIdSchema,
    inheritAgentOverrides: z.literal(true).optional() }).strict(),
  z.object({ kind: z.literal('dismiss_summary'), proposalId: id, revision, conversationId: ConversationIdSchema }).strict(),
  z.object({ kind: z.literal('propose_summary'), conversationId: ConversationIdSchema, repositoryDirectory: z.string().refine(isAbsolute).optional(), summary: GoalSummaryInputSchema }).strict(),
  z.object({ kind: z.literal('answer_question'), questionId: id,
    target: z.union([
      z.object({ goalId: id, repositoryDirectory: z.string().refine(isAbsolute) }).strict(),
      z.object({ goalId: z.null(), owner: ManagerConversationAssignmentSchema }).strict(),
    ]),
    answer: z.object({ text: z.string().max(128 * 1024).optional(), decision: z.enum(['allow', 'deny']).optional(),
      report: z.enum(['completed', 'unable']).optional(), scope: z.enum(['once', 'goal', 'project', 'workspace', 'global']).optional() }).strict(),
    source: z.enum(['tui', 'slack']).optional(),
  }).strict(),
  ...(['pause_goal', 'resume_goal'] as const).map((kind) => z.object({
    kind: z.literal(kind), goalId: id, repositoryDirectory: z.string().refine(isAbsolute).optional(),
  }).strict()),
  z.object({ kind: z.literal('abort_goal'), goalId: id }).strict(),
  z.object({ kind: z.literal('delete_goal'), goalId: id, repositoryDirectory: z.string().refine(isAbsolute).optional() }).strict(),
  z.object({ kind: z.literal('delete_director_goal'), target: directorGoalTarget,
    confirmation: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).strict(),
  z.object({ kind: z.literal('abort_turn'), operationId: id, generation: revision.optional() }).strict(),
]);
