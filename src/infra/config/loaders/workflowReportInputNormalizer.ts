import type { z } from 'zod';
import type { WorkflowReportInputRawSchema } from '../../../core/models/workflow-schemas.js';
import type { WorkflowReportInput, WorkflowStep } from '../../../core/models/workflow-types.js';

type RawInput = z.infer<typeof WorkflowReportInputRawSchema>;

export function normalizeReportInputs(input: RawInput | undefined): WorkflowStep['inputReports'] {
  if (input === undefined) return undefined;
  const normalize = (entry: Exclude<RawInput, unknown[]>): WorkflowReportInput => ({
    fromStep: entry.from_step,
    ...(entry.fallback_from_step === undefined ? {} : { fallbackFromStep: entry.fallback_from_step }),
    ...(entry.select_latest === undefined ? {} : { selectLatest: entry.select_latest }),
    reports: entry.reports === 'all' ? 'all' : [...entry.reports, ...entry.include_if_produced ?? []],
    ...(entry.include_if_produced === undefined ? {} : { includeIfProduced: entry.include_if_produced }),
    optionalIfUnrun: entry.optional_if_unrun,
    ...(entry.previous_only === undefined ? {} : { previousOnly: entry.previous_only }),
    ...(entry.history === undefined ? {} : { history: entry.history }),
  });
  return Array.isArray(input) ? input.map(normalize) : normalize(input);
}
