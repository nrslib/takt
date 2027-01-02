import { z } from 'zod/v4';
import { ManagerIdSchema } from '../models/daemon-config-schema.js';
import { RemoteProjectRequestSchema, RemoteProjectReplySchema, RemoteTaskRecordSchema } from './remoteProtocol.js';

export const PROJECT_REQUEST_TIMEOUT_MS = 30_000;
// Summary preparation, media capture and publication have separate deadlines.
export const PROJECT_SUMMARY_REFRESH_TIMEOUT_MS = 255_000;

export const ProjectSummaryHeadSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const ProjectSummaryRefreshSchema = z.object({
  goalId: z.uuid(), managerId: ManagerIdSchema, url: z.url(), number: z.number().int().positive(),
  headBranch: z.string().min(1), baseBranch: z.string().min(1), head: ProjectSummaryHeadSchema,
}).strict();
export type ProjectSummaryRefresh = z.infer<typeof ProjectSummaryRefreshSchema>;

const StartResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('started') }).strict(),
  z.object({ kind: z.literal('declined') }).strict(),
  z.object({ kind: z.literal('claim_retry'), retryAt: z.number().finite() }).strict(),
  z.object({ kind: z.literal('preparation_failed'), message: z.string() }).strict(),
]);

export const ProjectRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('remote'), id: z.string(), deadlineAt: z.number().int().positive(), request: RemoteProjectRequestSchema }).strict(),
  z.object({ kind: z.literal('refresh_pr_summary'), id: z.string(), deadlineAt: z.number().int().positive(),
    observation: ProjectSummaryRefreshSchema }).strict(),
  z.object({ kind: z.literal('inspect'), id: z.string() }).strict(),
  z.object({ kind: z.literal('waiting'), id: z.string(), reasons: z.array(z.object({
    taskName: z.string().min(1), reason: z.string().optional(),
  }).strict()) }).strict(),
  z.object({ kind: z.literal('start'), id: z.string(), deadlineAt: z.number().int().positive(),
    taskName: z.string().min(1), workerName: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('shutdown'), id: z.string() }).strict(),
]);

export const ProjectReplySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('remote'), id: z.string(), result: RemoteProjectReplySchema }).strict(),
  z.object({ kind: z.literal('pr_summary_processed'), id: z.string() }).strict(),
  z.object({ kind: z.literal('snapshot'), id: z.string(), work: z.object({
    ciWaiting: z.array(z.string().min(1)).optional(),
    concurrency: z.number().int().positive(), available: z.boolean(),
    tasks: z.array(z.object({ taskName: z.string(), mergeTask: z.boolean(), origin: z.string().min(1).optional(),
      retryWorker: z.string().optional(), retryReady: z.boolean().optional(), remoteOnly: z.boolean().optional(),
      builtinOnly: z.boolean().optional() }).strict()),
    remoteRecords: z.array(RemoteTaskRecordSchema).optional(),
  }).strict() }).strict(),
  z.object({ kind: z.literal('started'), id: z.string(), result: StartResultSchema }).strict(),
  z.object({ kind: z.literal('updated'), id: z.string() }).strict(),
  z.object({ kind: z.literal('claim_retry'), id: z.string(), retryAt: z.number().finite() }).strict(),
  z.object({ kind: z.literal('error'), id: z.string(), message: z.string() }).strict(),
  z.object({ kind: z.literal('finished'), taskName: z.string() }).strict(),
]);

export type ProjectRequest = z.infer<typeof ProjectRequestSchema>;
export type ProjectReply = z.infer<typeof ProjectReplySchema>;
