import type { ResolvedReportReferenceScope } from './report-reference.js';
import type { WorkflowStep } from '../../models/types.js';
import type { Language } from '../../models/types.js';
import type { ReportExecutionMetadata } from '../report-execution-store.js';
import type { TaskReviewScope } from '../review-scope.js';

export interface ReportReferenceConsumer {
  readonly workflowRef: string;
  readonly callPath: readonly { readonly workflowRef: string; readonly step: string }[];
  readonly stepPath: readonly string[];
}

export interface ReportReferenceResolution {
  readonly reference: string;
  readonly scope: ResolvedReportReferenceScope | 'declared-producer';
  readonly producer?: string;
}

export interface ReportReferenceObserver {
  resolved(step: WorkflowStep, currentStep: string, reports: readonly ReportReferenceResolution[]): void;
}

export interface ReportReferencesResolved {
  readonly consumer: ReportReferenceConsumer;
  readonly reports: readonly ReportReferenceResolution[];
}

export interface InjectedReport {
  readonly execution?: ReportExecutionMetadata;
  readonly origin?: ReportExecutionMetadata;
  readonly path?: string;
  /** A current host snapshot of a public report from a run without execution-version records. */
  readonly legacyPublicBody?: true;
  readonly discovered?: true;
  readonly history?: string;
  readonly kind?: 'history';
  readonly reference: string;
  readonly scope: ResolvedReportReferenceScope | 'declared-producer';
  readonly content: string;
  readonly producer?: string;
}

export const CURRENT_REPORT_BODY_LIMIT = 8_000;

export function renderCurrentReport(report: InjectedReport, language: Language = 'en'): string {
  if (report.content.length <= CURRENT_REPORT_BODY_LIMIT) return report.content;
  if (report.path === undefined) throw new Error(`A fixed version is required to truncate report "${report.reference}"`);
  if (report.legacyPublicBody) {
    const notice = language === 'ja'
      ? `今回作成したsnapshot: \`${report.path}\`。元の完了実行の固定版と実行IDは未供給`
      : `snapshot created for this call: \`${report.path}\`. Original completed execution version and ID not supplied`;
    return `${report.content.slice(0, CURRENT_REPORT_BODY_LIMIT)}\n\n[${notice}]`;
  }
  return `${report.content.slice(0, CURRENT_REPORT_BODY_LIMIT)}\n\n[Report truncated; full version: \`${report.path}\`]`;
}

export interface DeclaredReportInputs {
  readonly declaredNames: readonly string[];
  readonly reports: readonly InjectedReport[];
  readonly unavailable?: readonly { readonly producer: string; readonly names: readonly string[] }[];
}

export interface PreparedInstruction {
  readonly text: string;
  /** Full contents explicitly required after the inlined excerpt. */
  readonly requiredReferenceContents?: readonly string[];
  readonly injectedReports: readonly InjectedReport[];
  readonly reportInputs?: Phase1ReportInputs;
}

/** A step's instruction with the review scope it was built from, so later identity uses that same scope. */
export interface PreparedStepInstruction extends PreparedInstruction {
  readonly declaredReports?: readonly InjectedReport[];
  readonly reviewScope: TaskReviewScope;
}

/** Inputs actually supplied to Phase 1, independent of provider session history. */
export interface Phase1ReportInputs {
  readonly userInputs: readonly string[];
  readonly previousResponse?: string;
  readonly directiveCheckIds?: readonly string[];
}
