export interface ResolvedWorkflowDraftStep {
  readonly name: string;
  readonly call?: string;
  readonly parallel?: 'static' | 'dynamic';
  readonly onTimeout?: string;
  readonly rules?: readonly {
    readonly condition: string;
    readonly next?: string;
    readonly returned?: string;
  }[];
}

export interface WorkflowCallPreviewRequest {
  readonly content: string;
  readonly builtinRevision?: string;
  readonly calls: readonly string[];
  readonly ancestorRevisions: readonly string[];
}

export interface WorkflowCallPreview {
  readonly name: string;
  readonly file: string;
  readonly revision: string;
  readonly content: string;
  readonly steps: readonly ResolvedWorkflowDraftStep[];
}
