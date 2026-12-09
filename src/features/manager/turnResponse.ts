import { z } from 'zod/v4';
import { GoalSummaryInputSchema, GoalSummarySchema } from '../../infra/goals/schema.js';
import type { ProviderType } from '../../infra/providers/index.js';
import { toDisplayText } from '../tui/displayText.js';
import { toManagerOutputSchema, toStrictManagerOutputSchema } from './outputSchema.js';
import type { AgentResponse } from '../../core/models/response.js';

const repositoryDirectory = z.string().min(1).optional();
const storedSummary = GoalSummarySchema.extend({ repositoryDirectory });
function hasSafeSummaryDisplay(summary: z.infer<typeof storedSummary>): boolean {
  return [
    summary.objective, ...summary.outOfScope, ...summary.acceptanceCriteria, ...summary.constraints,
    summary.specifications?.gherkin, summary.specifications?.quint, summary.specifications?.alloy,
    summary.title, summary.repositoryDirectory, summary.startBranch, summary.integrationBranch,
  ].every((value) => value === undefined || toDisplayText(value) === value);
}
const summarySchema = storedSummary.refine(hasSafeSummaryDisplay, 'Summary contains unsafe display characters');
const inputSummarySchema = GoalSummaryInputSchema.extend({ repositoryDirectory })
  .refine(hasSafeSummaryDisplay, 'Summary contains unsafe display characters');
const responseSchema = z.object({ message: z.string().min(1), summary: inputSummarySchema.nullable() }).strict();

export function validateManagerSummary(value: unknown) {
  return summarySchema.parse(value);
}
export function validateManagerProposal(value: unknown) {
  return inputSummarySchema.parse(value);
}
export const managerOutputSchema = toManagerOutputSchema(responseSchema);
const codexOutputSchema = toStrictManagerOutputSchema(z.object({
  message: z.string(),
  summary: z.object({
    repositoryDirectory: z.string().nullable(),
    title: z.string().nullable(),
    objective: z.string(),
    outOfScope: z.array(z.string()),
    acceptanceCriteria: z.array(z.string()),
    constraints: z.array(z.string()),
    specifications: z.object({
      gherkin: z.string().nullable(), quint: z.string().nullable(), alloy: z.string().nullable(),
    }).strict().nullable(),
    startBranch: z.string().nullable(),
    integrationBranch: z.string().nullable(),
  }).strict().nullable(),
}).strict());
const codexResponseSchema = responseSchema.extend({
  summary: z.preprocess((value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    const summary = { ...value } as Record<string, unknown>;
    if (summary.specifications === null) delete summary.specifications;
    else if (typeof summary.specifications === 'object' && summary.specifications !== undefined) {
      summary.specifications = Object.fromEntries(Object.entries(summary.specifications).filter(([, text]) => text !== null));
    }
    if (summary.repositoryDirectory === null) delete summary.repositoryDirectory;
    if (summary.title === null) delete summary.title;
    if (summary.startBranch === null) delete summary.startBranch;
    if (summary.integrationBranch === null) delete summary.integrationBranch;
    return summary;
  }, inputSummarySchema.nullable()),
});

export function getManagerOutputSchema(providerType: ProviderType): Record<string, unknown> {
  return providerType === 'codex' ? codexOutputSchema : managerOutputSchema;
}

function normalizeResponseContent(content: string): unknown {
  const trimmed = content.trimStart();
  const looksLikeArray = /^\[\s*(?:\]|\{|\[|"|-|\d|true\b|false\b|null\b|$)/u.test(trimmed);
  if (trimmed.startsWith('{') || looksLikeArray) return JSON.parse(content);
  return { message: content, summary: null };
}

export function parseManagerResponse(response: AgentResponse, provider: ProviderType) {
  const raw: unknown = response.structuredOutput ?? normalizeResponseContent(response.content);
  return (provider === 'codex' ? codexResponseSchema : responseSchema).parse(raw);
}
