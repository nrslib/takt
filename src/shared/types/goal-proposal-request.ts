import { z } from 'zod/v4';

export const GoalProposalModeSchema = z.enum(['single', 'batch']);
export const GoalProposalRequestSchema = z.object({
  mode: GoalProposalModeSchema,
  comment: z.string().min(1).optional(),
}).strict();

export type GoalProposalRequest = z.infer<typeof GoalProposalRequestSchema>;
