import { z } from 'zod/v4';

export const ProposalActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('create') }).strict(),
  z.object({ kind: z.literal('revise'), proposalId: z.uuid(), revision: z.number().int().positive().safe() }).strict(),
  z.object({ kind: z.literal('redisplay') }).strict(),
]);
