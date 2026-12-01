import { z } from 'zod/v4';
import {
  DEFAULT_MACHINE_CHECK_MAX_ATTEMPTS,
  DEFAULT_MACHINE_CHECK_ON_EXHAUSTED,
} from '../../models/machine-check-types.js';
import { compileMachineCheckGlob } from './applicability-glob.js';

const MachineCheckNameSchema = z.string().regex(
  /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)+$/,
  'machine check name must be a namespaced lowercase identifier',
);

const GlobSchema = z.string().trim().min(1).refine(
  (pattern) => !pattern.startsWith('/') && !pattern.split('/').includes('..'),
  'glob must be repository-relative and cannot contain ".."',
).refine((pattern) => {
  try {
    compileMachineCheckGlob(pattern);
    return true;
  } catch {
    return false;
  }
}, 'glob must be valid');

const ApplicabilitySchema = z.object({
  changed_files: z.object({
    any: z.array(GlobSchema).min(1),
  }).strict().optional(),
  project_files: z.object({
    any: z.array(GlobSchema).min(1),
  }).strict().optional(),
  tools: z.object({
    all: z.array(z.string().regex(/^[A-Za-z0-9._-]+$/, 'tool must be a bare executable name')).min(1),
  }).strict().optional(),
}).strict();

const ExecutorSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('builtin'),
    check: z.literal('redundant_optional_call'),
  }).strict(),
  z.object({
    type: z.literal('command'),
    command: z.string().trim().min(1),
    cwd: z.string().trim().min(1).optional(),
    timeout_ms: z.number().int().positive().max(2_147_483_647).safe().optional(),
  }).strict(),
]);

export const MachineCheckDefinitionSchema = z.object({
  name: MachineCheckNameSchema,
  executor: ExecutorSchema,
  applicability: ApplicabilitySchema,
  defaults: z.object({
    scope: z.literal('task_diff'),
    enforcement: z.enum(['required', 'advisory']).optional(),
    max_attempts: z.number().int().positive().safe().optional(),
    on_exhausted: z.enum(['abort', 'continue']).optional(),
  }).strict().superRefine((defaults, ctx) => {
    if (defaults.enforcement === 'advisory'
      && (defaults.max_attempts !== undefined || defaults.on_exhausted !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'advisory machine checks do not accept max_attempts or on_exhausted',
      });
    }
  }).transform((defaults) => ({
    ...defaults,
    enforcement: defaults.enforcement ?? 'required',
    max_attempts: defaults.max_attempts ?? DEFAULT_MACHINE_CHECK_MAX_ATTEMPTS,
    on_exhausted: defaults.on_exhausted ?? DEFAULT_MACHINE_CHECK_ON_EXHAUSTED,
  })),
}).strict();
