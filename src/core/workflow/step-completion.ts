import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import type { InjectedReport } from './instruction/prepared-instruction.js';
import type { StepReportEvidence, StepReportSelection } from './report-execution-store.js';
import type { WorkflowEngineOptions, WorkflowEvents } from './types.js';

type Complete = WorkflowEvents['step:reviewable'];
type CompletionEvent = 'step:complete' | 'step:reviewable' | 'parallel:step_complete';
export interface StepReportExecution {
  readonly id?: string;
  readonly selectedInputs?: StepReportSelection;
}
export type StepReportEvidenceReader = (execution: StepReportExecution) => StepReportEvidence | undefined;

export interface StepSource {
  enableReportReviewEvidence?(): StepReportEvidenceReader;
  on(event: CompletionEvent, listener: Complete): void;
  off(event: CompletionEvent, listener: Complete): void;
}
export interface CompletedStep {
  name: string;
  status: string;
  content: string;
  truncated: boolean;
  path: string[];
}

export function stepReportExecutionArgs(
  options: Pick<WorkflowEngineOptions, 'sharedRuntime' | 'inheritedReportInputs'>,
  id: string | undefined,
  prepared: readonly InjectedReport[] | undefined,
  hasLocalInputs: boolean,
): [] | [StepReportExecution] {
  const store = options.sharedRuntime?.reportExecutions;
  if (!store?.reviewEvidenceEnabled) return [];
  const inputs = prepared ?? (hasLocalInputs ? [] : options.inheritedReportInputs?.reports ?? []);
  return id === undefined && inputs.length === 0 ? [] : [store.prepareStepReportExecution(id, inputs)];
}

export function observeSteps(
  engine: StepSource,
  accept: (step: CompletedStep, execution?: StepReportExecution) => void,
  includeReportExecution?: boolean,
): () => void {
  const complete: Complete = (step, response, _instruction, _resume, stack, execution) => {
    const text = sanitizeSensitiveText(response.content);
    const content = truncateUtf8(text, 8192).value;
    const completed = { name: truncateUtf8(sanitizeSensitiveText(step.name), 512).value, status: response.status,
      content, truncated: content !== text,
      path: stack.slice(-32).map(entry => truncateUtf8(sanitizeSensitiveText(entry.step), 512).value) };
    if (includeReportExecution && execution !== undefined) accept(completed, execution);
    else accept(completed);
  };
  const completionEvent = includeReportExecution && engine.enableReportReviewEvidence !== undefined
    ? 'step:reviewable' : 'step:complete';
  engine.on(completionEvent, complete);
  engine.on('parallel:step_complete', complete);
  return () => {
    engine.off(completionEvent, complete);
    engine.off('parallel:step_complete', complete);
  };
}
