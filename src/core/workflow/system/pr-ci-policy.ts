import type { PrStatus } from './pr-execution-context.js';

export const PR_CI_OBSERVATION_WINDOW_MS = 3 * 60 * 1000;

export function ciWaitFinished(ci: PrStatus['ci']): boolean {
  return ci.finished || ci.none === true || ci.skipped === true;
}

export function ciAccepted(ci: Pick<PrStatus['ci'], 'passed' | 'none' | 'skipped'>): boolean {
  return ci.passed || ci.none === true || ci.skipped === true;
}
