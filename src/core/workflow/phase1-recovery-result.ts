import type { AgentResponse } from '../models/types.js';

export interface Phase1RecoveryState {
  readonly sessionDiscarded: boolean;
  readonly resumeRecoveryFailed: boolean;
}

export interface Phase1RecoveryResponse {
  readonly response: AgentResponse;
  readonly recovery?: Phase1RecoveryState;
  readonly freshRetryFailure?: AgentResponse;
  readonly responseSessionDiscarded?: true;
}

export class Phase1ResumeRecoveryError extends Error {
  constructor(cause: unknown) {
    super('Phase 1 fresh retry after session refusal failed', { cause });
    this.name = 'Phase1ResumeRecoveryError';
  }
}
