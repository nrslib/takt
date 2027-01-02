import { vi } from 'vitest';
import type { runAgent as run } from '../../agents/runner.js';

export const workflowAgent = vi.fn<typeof run>();
export const finalReviewAgent = vi.fn<typeof run>();
export const stepReviewAgent = vi.fn<typeof run>(async () => ({
  persona: 'manager-step-review', status: 'done', content: '', timestamp: new Date(),
  structuredOutput: { decision: 'continue', evidence: '', correction: '' },
}));

export const runAgent: typeof run = (...args) => {
  switch (args[2].internalAgentName) {
    case 'manager-step-review': return stepReviewAgent(...args);
    case 'manager-final-review': return finalReviewAgent(...args);
    default: return workflowAgent(...args);
  }
};
