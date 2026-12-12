import { isAbsolute } from 'node:path';
import { z } from 'zod/v4';
import type { AgentResponse } from '../../core/models/response.js';
import type { ProviderType } from '../../infra/providers/types.js';
import { toManagerOutputSchema, toStrictManagerOutputSchema } from '../manager/outputSchema.js';
import { getManagerOutputSchema, parseManagerResponse } from '../manager/turnResponse.js';

const managerIdSchema = z.string().regex(/^manager-[a-f0-9]{64}$/);
const repositorySchema = z.string().min(1).refine(isAbsolute);
const DirectorProposalActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('create') }).strict(),
  z.object({ kind: z.literal('create_revision'), goalId: z.uuid(), reason: z.string().trim().min(1).max(128 * 1024) }).strict(),
  z.object({ kind: z.literal('revise'), proposalId: z.uuid(), revision: z.number().int().positive().safe() }).strict(),
  z.object({ kind: z.literal('redisplay') }).strict(),
]);
const batchAction = z.object({ kind: z.literal('create_batch') }).strict();
export type DirectorProposalAction = z.infer<typeof DirectorProposalActionSchema>
  | { kind: 'create_batch'; summaries: ReturnType<typeof parseDirectorSummary>[] };
const humanReplyDescription = 'Non-empty reply to the person. The application displays the speaker.';
const humanReplySchema = z.string().min(1).describe(humanReplyDescription);
const envelopeSchema = z.object({ message: humanReplySchema, summary: z.unknown(), proposalAction: DirectorProposalActionSchema.nullable() }).strict()
  .refine((value) => (value.summary !== null) === (value.proposalAction?.kind === 'create' || value.proposalAction?.kind === 'revise' || value.proposalAction?.kind === 'create_revision'));
const batchEnvelopeSchema = z.object({ message: humanReplySchema, summary: z.array(z.unknown()).nonempty().nullable(),
  proposalAction: batchAction.nullable() }).strict()
  .refine((value) => (value.summary !== null) === (value.proposalAction !== null));
const eventEnvelopeSchema = z.object({
  message: z.string().describe('Reply body for information still to convey. Use an empty string if there is nothing to add. The application displays the speaker.'),
  summary: z.null(),
  proposalAction: z.null(),
}).strict();
const directorEventOutputSchema = toStrictManagerOutputSchema(eventEnvelopeSchema);

interface OutputSchema {
  type?: string;
  properties?: Record<string, OutputSchema>;
  anyOf?: OutputSchema[];
  required?: string[];
  pattern?: string;
  minimum?: number;
  items?: OutputSchema;
  description?: string;
}

export function getDirectorOutputSchema(provider: ProviderType, eventTurn?: true, proposalBatch?: true): Record<string, unknown> {
  if (eventTurn) return structuredClone(directorEventOutputSchema);
  const schema = structuredClone(getManagerOutputSchema(provider));
  const root = schema as OutputSchema;
  if (root.properties === undefined || root.required === undefined) throw new Error('Missing director envelope');
  const message = root.properties.message;
  if (message === undefined) throw new Error('Missing director message output schema');
  message.description = humanReplyDescription;
  const summary = root.properties.summary?.anyOf?.find((branch) => branch.type === 'object');
  if (summary?.properties === undefined || summary.required === undefined) throw new Error('Missing goal summary output schema');
  summary.properties.managerId = { type: 'string', ...(proposalBatch ? {} : { pattern: '^manager-[a-f0-9]{64}$' }) };
  summary.properties.repositoryDirectory = { type: 'string' };
  summary.required = [...new Set([...summary.required, 'managerId', 'repositoryDirectory'])];
  if (proposalBatch) root.properties.summary = { anyOf: [{ type: 'array', items: summary }, { type: 'null' }] };
  root.properties.proposalAction = toManagerOutputSchema((proposalBatch ? batchAction : DirectorProposalActionSchema).nullable()) as OutputSchema;
  root.required.push('proposalAction');
  return schema;
}

function parseDirectorSummary(value: unknown, response: AgentResponse, provider: ProviderType, message: string) {
  const summary = z.record(z.string(), z.unknown()).parse(value);
  const { managerId, ...content } = summary;
  const selectedManager = managerIdSchema.parse(managerId);
  const parsed = parseManagerResponse({ ...response, structuredOutput: { message, summary: content } }, provider);
  if (parsed.summary === null) throw new Error('Missing director goal summary');
  return { ...parsed.summary, managerId: selectedManager, repositoryDirectory: repositorySchema.parse(parsed.summary.repositoryDirectory) };
}

export function parseDirectorResponse(response: AgentResponse, provider: ProviderType, eventTurn?: true, proposalBatch?: true) {
  const raw: unknown = response.structuredOutput ?? (response.content.trimStart().startsWith('{') ? JSON.parse(response.content) : undefined);
  if (raw === undefined) return { ...parseManagerResponse(response, provider), summary: null, proposalAction: null };
  if (eventTurn) return eventEnvelopeSchema.parse(raw);
  if (proposalBatch) {
    const envelope = batchEnvelopeSchema.parse(raw);
    const proposalAction = envelope.summary === null ? null : {
      kind: 'create_batch' as const,
      summaries: envelope.summary.map((value) => parseDirectorSummary(value, response, provider, envelope.message)),
    };
    return { message: envelope.message, summary: null, proposalAction };
  }
  const envelope = envelopeSchema.parse(raw);
  const summary = envelope.summary === null ? null : parseDirectorSummary(envelope.summary, response, provider, envelope.message);
  return { message: envelope.message, summary, proposalAction: envelope.proposalAction };
}
