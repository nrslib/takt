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
export type DirectorProposalAction = z.infer<typeof DirectorProposalActionSchema>;
const envelopeSchema = z.object({ message: z.string().min(1), summary: z.unknown(), proposalAction: DirectorProposalActionSchema.nullable() }).strict()
  .refine((value) => (value.summary !== null) === (value.proposalAction?.kind === 'create' || value.proposalAction?.kind === 'revise' || value.proposalAction?.kind === 'create_revision'));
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
  description?: string;
}

export function getDirectorOutputSchema(provider: ProviderType, eventTurn?: true): Record<string, unknown> {
  if (eventTurn) return structuredClone(directorEventOutputSchema);
  const schema = structuredClone(getManagerOutputSchema(provider));
  const root = schema as OutputSchema;
  const message = root.properties?.message;
  if (message === undefined) throw new Error('Missing director message output schema');
  message.description = 'Reply body. The application displays the speaker.';
  const summary = root.properties?.summary?.anyOf?.find((branch) => branch.type === 'object');
  if (summary?.properties === undefined || summary.required === undefined) throw new Error('Missing goal summary output schema');
  summary.properties.managerId = { type: 'string', pattern: '^manager-[a-f0-9]{64}$' };
  summary.properties.repositoryDirectory = { type: 'string' };
  summary.required = [...new Set([...summary.required, 'managerId', 'repositoryDirectory'])];
  if (root.properties === undefined || root.required === undefined) throw new Error('Missing director envelope');
  root.properties.proposalAction = toManagerOutputSchema(DirectorProposalActionSchema.nullable()) as OutputSchema;
  root.required.push('proposalAction');
  return schema;
}

export function parseDirectorResponse(response: AgentResponse, provider: ProviderType, eventTurn?: true) {
  const raw: unknown = response.structuredOutput ?? (response.content.trimStart().startsWith('{') ? JSON.parse(response.content) : undefined);
  if (raw === undefined) return { ...parseManagerResponse(response, provider), summary: null, proposalAction: null };
  if (eventTurn) return eventEnvelopeSchema.parse(raw);
  const envelope = envelopeSchema.parse(raw);
  if (envelope.summary === null) return { message: envelope.message, summary: null, proposalAction: envelope.proposalAction };
  const summary = z.record(z.string(), z.unknown()).parse(envelope.summary);
  const { managerId, ...content } = summary;
  const selectedManager = managerIdSchema.parse(managerId);
  const parsed = parseManagerResponse({ ...response, structuredOutput: { message: envelope.message, summary: content } }, provider);
  if (parsed.summary === null) throw new Error('Missing director goal summary');
  return { ...parsed, proposalAction: envelope.proposalAction, summary: { ...parsed.summary, managerId: selectedManager,
    repositoryDirectory: repositorySchema.parse(parsed.summary.repositoryDirectory) } };
}
