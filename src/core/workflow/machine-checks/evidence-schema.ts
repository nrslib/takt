import { z } from 'zod/v4';
import {
  MACHINE_CHECK_STATUSES,
  type MachineCheckEvidence,
} from '../../models/machine-check-types.js';

const nonEmptyString = z.string().min(1);
const positiveInteger = z.number().int().positive();
const artifactPath = nonEmptyString.optional();
const uint32 = z.number().int().min(0).max(0xffff_ffff);
export const MachineCheckFingerprintSchema = z.tuple([uint32, uint32, uint32, uint32]);
export const MachineCheckIdFingerprintSchema = z.union([
  MachineCheckFingerprintSchema,
  z.tuple([uint32, uint32, uint32, uint32, uint32, uint32, uint32, uint32]),
]);

export const MachineCheckBranchAncestrySchema = z.array(z.object({
  parallel: MachineCheckFingerprintSchema,
  occurrence: positiveInteger,
  branch: MachineCheckFingerprintSchema,
}).strict()).optional();

export const MachineCheckEvidenceSchema = z.object({
  uses: nonEmptyString,
  stepName: nonEmptyString,
  artifactStepId: MachineCheckFingerprintSchema.optional(),
  entrySequence: positiveInteger,
  branchAncestry: MachineCheckBranchAncestrySchema,
  enforcement: z.enum(['required', 'advisory']),
  onExhausted: z.enum(['abort', 'continue']),
  status: z.enum(MACHINE_CHECK_STATUSES),
  attempt: positiveInteger,
  artifactSequence: positiveInteger,
  maxAttempts: positiveInteger,
  exhausted: z.boolean(),
  continuedAfterExhaustion: z.boolean(),
  startedAt: z.iso.datetime(),
  completedAt: z.iso.datetime(),
  findings: z.array(z.object({
    message: z.string(),
    path: z.string().optional(),
    line: positiveInteger.optional(),
  }).strict()),
  reason: z.string().optional(),
  exitCode: z.number().int().nullable().optional(),
  resultPath: artifactPath,
  inputPath: artifactPath,
  stdoutPath: artifactPath,
  stderrPath: artifactPath,
  summaryPath: artifactPath,
}).strict() satisfies z.ZodType<MachineCheckEvidence>;
