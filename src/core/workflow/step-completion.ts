import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import type { WorkflowEvents } from './types.js';

type Complete = WorkflowEvents['step:complete'];
type CompletionEvent = 'step:complete' | 'parallel:step_complete';
export interface StepSource {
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

export function observeSteps(engine: StepSource, accept: (step: CompletedStep) => void): () => void {
  const complete: Complete = (step, response, _instruction, _resume, stack) => {
    const text = sanitizeSensitiveText(response.content);
    const content = truncateUtf8(text, 8192).value;
    accept({ name: truncateUtf8(sanitizeSensitiveText(step.name), 512).value, status: response.status, content, truncated: content !== text,
      path: stack.slice(-32).map(entry => truncateUtf8(sanitizeSensitiveText(entry.step), 512).value) });
  };
  engine.on('step:complete', complete);
  engine.on('parallel:step_complete', complete);
  return () => {
    engine.off('step:complete', complete);
    engine.off('parallel:step_complete', complete);
  };
}
