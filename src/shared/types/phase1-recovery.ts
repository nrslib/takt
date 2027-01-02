export type Phase1SessionRetryPolicy = 'return_resume_refusal' | 'single_attempt';

export interface Phase1ToolObservation {
  readonly tool: string | undefined;
  readonly toolUse: number;
  readonly toolOutput: number;
  readonly toolResult: number;
}

export interface Phase1RecoveryContext {
  readonly failureReason: string;
  readonly tools: readonly Phase1ToolObservation[];
}
