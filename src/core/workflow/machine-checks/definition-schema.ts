import { win32 } from 'node:path';
import { z } from 'zod/v4';
import {
  BUILTIN_MACHINE_CHECK_EXECUTORS,
  DEFAULT_MACHINE_CHECK_MAX_ATTEMPTS,
  DEFAULT_MACHINE_CHECK_ON_EXHAUSTED,
} from '../../models/machine-check-types.js';
import { compileMachineCheckGlob } from './applicability-glob.js';

const MachineCheckNameSchema = z.string().regex(
  /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)+$/,
  'machine check name must be a namespaced lowercase identifier',
);

function isRepositoryRelativeGlob(pattern: string): boolean {
  return win32.parse(pattern).root === '' && !pattern.split('/').includes('..');
}

const GlobSchema = z.string().trim().min(1).superRefine((pattern, ctx) => {
  const normalizedPattern = pattern.replaceAll('\\', '/');
  let expandedPatterns: string[];
  try {
    expandedPatterns = compileMachineCheckGlob(normalizedPattern).globSet;
  } catch {
    ctx.addIssue({ code: 'custom', message: 'glob must be valid' });
    return;
  }
  // Check the alternatives before minimatch's path optimization can remove '..' segments.
  if (!isRepositoryRelativeGlob(normalizedPattern) || !expandedPatterns.every(isRepositoryRelativeGlob)) {
    ctx.addIssue({ code: 'custom', message: 'glob must be repository-relative and cannot contain ".."' });
  }
});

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

const BuiltinExecutorSchema = z.object({
  type: z.literal('builtin'),
  check: z.enum(BUILTIN_MACHINE_CHECK_EXECUTORS),
}).strict();
const bareExecutable = z.string().regex(/^[A-Za-z0-9._-]+$/);
const definitionPath = z.string().regex(/^[^/\\:]+(?:\/[^/\\:]+)*$/)
  .refine((path) => path.split('/').every((component) => component !== '.' && component !== '..'))
  .refine((path) => Array.from(path).every((character) => character.charCodeAt(0) >= 0x20));
const language = z.string().regex(/^[a-z][a-z0-9-]*$/);
const timeout = z.number().int().positive().max(2_147_483_647).safe().optional();

const ExecutorSchema = z.discriminatedUnion('type', [
  BuiltinExecutorSchema,
  z.object({
    type: z.literal('command'),
    command: z.string().trim().min(1),
    cwd: z.string().trim().min(1).optional(),
    quint_replay: z.boolean().optional(),
    timeout_ms: timeout,
  }).strict(),
]);

const DefinitionBaseSchema = z.object({
  name: MachineCheckNameSchema,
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
});

export const MachineCheckDefinitionSchema = DefinitionBaseSchema.extend({
  executor: ExecutorSchema,
}).strict();

const GuidanceSchema = z.object({
  common: definitionPath,
  languages: z.record(language, definitionPath).optional(),
}).strict();

export const MachineCheckDirectorySchema = DefinitionBaseSchema.extend({
  applicability: ApplicabilitySchema.optional(),
  implementations: z.array(z.object({
    languages: z.array(language).min(1),
    executor: z.discriminatedUnion('type', [
      BuiltinExecutorSchema,
      z.object({
        type: z.literal('command'),
        interpreter: bareExecutable,
        script: definitionPath,
        timeout_ms: timeout,
      }).strict(),
    ]),
  }).strict()),
  guidance: z.object({
    ja: GuidanceSchema.optional(),
    en: GuidanceSchema.optional(),
  }).strict().optional(),
}).strict().refine((definition) => definition.implementations.length > 0
  || definition.guidance?.ja !== undefined || definition.guidance?.en !== undefined, {
  message: 'A machine check must define at least one implementation or guidance',
});

export const MachineCheckLanguagesSchema = z.record(
  language,
  z.array(z.string().regex(/^\.[a-z][a-z0-9]*$/)).min(1),
);
