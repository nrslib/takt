export interface ResolvedWorkflowDraftStep {
  readonly name: string;
  readonly call?: string;
  readonly parallel: boolean;
  readonly rules?: readonly {
    readonly condition: string;
    readonly next?: string;
    readonly returned?: string;
  }[];
}
