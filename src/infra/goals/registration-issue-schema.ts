import { z } from 'zod/v4';

export const TrackingIssueSchema = z.object({
  number: z.number().int().safe().positive(),
  url: z.url({ protocol: /^https?$/u }),
}).strict();
export type TrackingIssue = z.infer<typeof TrackingIssueSchema>;

export const TrackingIssueAttemptSchema = z.object({ targetUrl: z.url({ protocol: /^https?$/u }), marker: z.string().min(1) }).strict();
export type TrackingIssueAttempt = z.infer<typeof TrackingIssueAttemptSchema>;

export const RegistrationIssueSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('pending') }).strict(),
  TrackingIssueAttemptSchema.extend({ state: z.literal('started') }),
  TrackingIssueAttemptSchema.extend({ state: z.literal('skipped') }),
  z.object({ state: z.literal('created'), issue: TrackingIssueSchema }).strict(),
]);
export type RegistrationIssue = z.infer<typeof RegistrationIssueSchema>;
