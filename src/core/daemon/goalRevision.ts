import { z } from 'zod/v4';
import { GoalAgreementChangeSchema, GoalIdSchema } from '../../infra/goals/schema.js';

export const GoalRevisionEventSchema = z.object({
  kind: z.literal('goal_revised'), repositoryDirectory: z.string(), goalId: GoalIdSchema,
  previousVersion: z.number().int().positive().safe(), version: z.number().int().positive().safe(),
  changes: z.array(GoalAgreementChangeSchema).max(GoalAgreementChangeSchema.shape.path.options.length), historyPath: z.string().regex(/^definitionHistory\.\d+$/),
  reason: z.string().min(1), approvedAt: z.iso.datetime(),
}).strict();
export type GoalRevisionEvent = z.infer<typeof GoalRevisionEventSchema>;
