import { isAbsolute } from 'node:path';
import { z } from 'zod/v4';

const managerId = z.string().regex(/^manager-[a-f0-9]{64}$/);
const target = z.union([
  z.object({ managerId, cwd: z.string().refine(isAbsolute), goalId: z.uuid(), questionId: z.uuid() }).strict(),
  z.object({ managerId, inquiryId: z.uuid() }).strict(),
]);
export const DirectorInquiryWithdrawalSchema = z.object({
  operationId: z.uuid().describe('Operation ID from the accepted human instruction sent with takt_tell_manager.'),
  target: target.describe('For a goal question, use managerId, repository cwd, goalId and questionId. For a standalone inquiry, use managerId and inquiryId.'),
}).strict();
export type DirectorInquiryWithdrawal = z.infer<typeof DirectorInquiryWithdrawalSchema>;
