export interface ResolvedWorkflowDraftStep {
  readonly name: string;
  readonly call?: string;
  readonly parallel: boolean;
  readonly onTimeout?: string;
  readonly rules?: readonly {
    readonly condition: string;
    readonly next?: string;
    readonly returned?: string;
  }[];
}

export interface WorkflowCallPreview {
  readonly name: string;
  readonly file: string;
  readonly content: string;
  readonly steps: readonly ResolvedWorkflowDraftStep[];
}
