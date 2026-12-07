import { z } from 'zod/v4';
import type { ToolActivityEvent, ToolActivityTurnState, IdentifiedToolActivityEvent } from './types.js';

const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const id = z.string().min(1).max(128);
const toolId = z.string();
const context = z.object({ callId: z.string(), operationId: z.string().optional(), generation: z.number().optional() }).strict();
const input = z.record(z.string(), z.unknown());

export const ToolActivityEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('tool_use'), data: z.object({ id: toolId, tool: z.string(), input }).strict(), toolActivity: context.optional() }).strict(),
  z.object({ type: z.literal('tool_result'), data: z.object({ id: toolId.optional(), completedToolIds: z.array(toolId).optional(),
    content: z.string(), isError: z.boolean(), fileChangeApplied: z.literal(true).optional() }).strict(), toolActivity: context.optional() }).strict(),
  z.object({ type: z.literal('tool_output'), data: z.object({ id: toolId.optional(), tool: z.string(), output: z.string(), preview: z.string().optional() }).strict(),
    toolActivity: context.optional() }).strict(),
]) satisfies z.ZodType<ToolActivityEvent>;

export const IdentifiedToolActivityEventSchema = z.discriminatedUnion('type', [
  ToolActivityEventSchema.options[0].extend({ toolActivity: context, data: ToolActivityEventSchema.options[0].shape.data.extend({ id: z.string().min(1) }) }),
  ToolActivityEventSchema.options[1].extend({ toolActivity: context, data: ToolActivityEventSchema.options[1].shape.data.extend({ id: z.string().min(1) }) }),
  ToolActivityEventSchema.options[2].extend({ toolActivity: context, data: ToolActivityEventSchema.options[2].shape.data.extend({ id: z.string().min(1) }) }),
]) satisfies z.ZodType<IdentifiedToolActivityEvent>;

export const ManagerToolActivityEntrySchema = z.object({ key: z.string().min(1), context, toolId: z.string().min(1),
  tool: z.string(), input, output: z.string(), result: z.string().optional(),
  status: z.enum(['running', 'success', 'failure']), association: z.enum(['matched', 'unmatched']),
  startedAt: z.number().optional(), completedAt: z.number().optional(),
  startSequence: sequence.optional(), completionSequence: sequence.optional(), transcriptSummaryOnly: z.literal(true).optional(),
}).strict();

export const ToolActivityTurnStateSchema = z.object({ operationId: id, generation: sequence.refine((value) => value > 0),
  finished: z.boolean(), history: z.object({ entries: z.array(ManagerToolActivityEntrySchema) }).strict() }).strict()
  .refine((state) => state.history.entries.every((item) => item.context.operationId === state.operationId
    && item.context.generation === state.generation && (!state.finished || item.status !== 'running'))) satisfies z.ZodType<ToolActivityTurnState>;
