import { z } from 'zod/v4';
import { GoalSummarySchema } from '../../infra/goals/schema.js';
import { RegistrationIssueSchema } from '../../infra/goals/registration-issue-schema.js';

export const ApprovedDirectorGoalSchema = z.object({
  proposalId: z.uuid(),
  directorConversationId: z.string().regex(/^director-[a-f0-9]{64}$/),
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  managerId: z.string().regex(/^manager-[a-f0-9]{64}$/),
  repositoryDirectory: z.string().min(1),
  summary: GoalSummarySchema,
  createIssue: z.literal(true).optional(),
}).strict();
export type ApprovedDirectorGoal = z.infer<typeof ApprovedDirectorGoalSchema>;

export const DirectorRegistrationDecisionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('goal') }).strict(),
  z.object({ kind: z.literal('epic'), members: z.array(z.object({
    repositoryDirectory: z.string().min(1),
    acceptanceCriteriaIndices: z.array(z.number().int().nonnegative()).min(1),
  }).strict()).min(2) }).strict(),
  z.object({ kind: z.literal('return'), reason: z.string().trim().min(1).max(128 * 1024)
    .describe('Required reason for returning the approved proposal to the director without registration.') }).strict(),
]);
export type DirectorRegistrationDecision = z.infer<typeof DirectorRegistrationDecisionSchema>;

export const DirectorRegistrationProgressSchema = z.object({
  state: z.enum(['running', 'completed', 'failed', 'returned']),
  decision: DirectorRegistrationDecisionSchema.optional(),
  goals: z.array(z.object({
    id: z.uuid(), repositoryDirectory: z.string().min(1),
    acceptanceCriteriaIndices: z.array(z.number().int().nonnegative()).min(1),
  }).strict()),
  createdGoalIds: z.array(z.uuid()),
  epicId: z.uuid().optional(),
  registrationIssue: RegistrationIssueSchema.optional(),
  operation: z.enum(['goal', 'epic', 'member']).optional(),
  error: z.string().optional(),
}).strict();
export type DirectorRegistrationProgress = z.infer<typeof DirectorRegistrationProgressSchema>;

export interface DirectorRegistrationContext {
  operationId: string;
  proposal: ApprovedDirectorGoal;
}
