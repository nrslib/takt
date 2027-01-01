import type { z } from 'zod';
import type { WorkflowReportInputRawSchema } from '../../../core/models/workflow-schemas.js';
import type { WorkflowReportInput, WorkflowStep } from '../../../core/models/workflow-types.js';

type RawInput = z.infer<typeof WorkflowReportInputRawSchema>;

function normalizeReportNames(reports: Exclude<RawInput, unknown[]>['reports']): Pick<WorkflowReportInput, 'reports' | 'optionalReports'> {
  if (reports === 'all') return { reports };
  const optionalReports: string[] = [];
  const names = reports.map(report => {
    if (typeof report === 'string') return report;
    optionalReports.push(report.name);
    return report.name;
  });
  return optionalReports.length === 0 ? { reports: names } : { reports: names, optionalReports };
}

export function normalizeReportInputs(input: RawInput | undefined): WorkflowStep['inputReports'] {
  if (input === undefined) return undefined;
  const normalize = (entry: Exclude<RawInput, unknown[]>): WorkflowReportInput => ({
    fromStep: entry.from_step,
    ...(entry.fallback_from_step === undefined ? {} : { fallbackFromStep: entry.fallback_from_step }),
    ...(entry.select_latest === undefined ? {} : { selectLatest: entry.select_latest }),
    ...normalizeReportNames(entry.reports),
    optionalIfUnrun: entry.optional_if_unrun,
    ...(entry.previous_only === undefined ? {} : { previousOnly: entry.previous_only }),
    ...(entry.history === undefined ? {} : { history: entry.history }),
  });
  return Array.isArray(input) ? input.map(normalize) : normalize(input);
}
