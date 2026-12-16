import type { WorkflowConfig } from '../../core/models/index.js';
import { isDynamicParallelSubSteps } from '../../core/models/types.js';
import { formatWorkflowRuleCondition } from '../../core/models/workflow-rule-condition.js';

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

export function resolvedWorkflowSteps(workflow: WorkflowConfig): ResolvedWorkflowDraftStep[] {
  return workflow.steps.map((step) => ({
    name: step.name,
    call: step.kind === 'workflow_call' ? step.call : undefined,
    parallel: step.parallel === undefined ? undefined
      : isDynamicParallelSubSteps(step.parallel) ? 'dynamic' : 'static',
    onTimeout: 'wait' in step ? step.wait?.onTimeout : undefined,
    rules: step.rules?.map(({ condition, next, returnValue }) => ({
      condition: formatWorkflowRuleCondition(condition), next, returned: returnValue,
    })),
  }));
}
