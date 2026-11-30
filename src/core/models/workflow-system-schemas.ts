import { z } from 'zod/v4';
import { getWorkflowStepKind } from './workflow-step-kind.js';
import {
  workflowPrListWhereEquals,
} from './workflow-types.js';
import type { WorkflowPrListWhere, WorkflowTemplateReference } from './workflow-types.js';
import {
  IssueListSystemInputRawSchema,
  IssueSelectionSystemInputRawSchema,
} from './workflow-issue-system-schemas.js';

export const StructuredOutputRawSchema = z.object({
  schema_ref: z.string().min(1),
});

const ScopedTemplateReferenceSchema = z.string().regex(
  /^\{(?:context|structured):[^.}]+(?:\.[^}]+)+\}$/,
  'Expected full template reference like "{context:step.value}"',
);

const EffectTemplateReferenceSchema = z.string().regex(
  /^\{effect:[^.}]+(?:\.[^}]+){2,}\}$/,
  'Effect references must use "{effect:step.type.field}"',
);

const TemplateReferenceSchema = z.union([
  ScopedTemplateReferenceSchema,
  EffectTemplateReferenceSchema,
]).transform((value) => value as WorkflowTemplateReference);

const SystemInputBindingSchema = z.object({
  as: z.string().min(1),
});

export const PrListWhereRawSchema = z.object({
  author: z.string().min(1).optional(),
  base_branch: z.string().min(1).optional(),
  head_branch: z.string().min(1).optional(),
  managed_by_takt: z.boolean().optional(),
  labels: z.array(z.string().min(1)).min(1).optional(),
  same_repository: z.boolean().optional(),
  draft: z.boolean().optional(),
}).strict();

export const SystemInputRawSchema = z.discriminatedUnion('type', [
  SystemInputBindingSchema.extend({
    type: z.literal('command'),
    command: z.string().min(1),
    timeout_ms: z.number().int().min(1).max(2147483647),
    output: z.literal('json').optional(),
  }).strict(),
  SystemInputBindingSchema.extend({
    type: z.literal('pr_status'),
    source: z.literal('current_pr'),
    rerun_from: TemplateReferenceSchema.optional(),
    recheck_caccia_from: z.string().min(1).optional(),
  }),
  SystemInputBindingSchema.extend({
    type: z.literal('pr_ci_failure'),
    source: z.literal('current_pr'),
    head_sha: TemplateReferenceSchema,
  }),
  SystemInputBindingSchema.extend({
    type: z.literal('task_context'),
    source: z.literal('current_task'),
  }),
  SystemInputBindingSchema.extend({
    type: z.literal('branch_context'),
    source: z.literal('current_task'),
  }),
  SystemInputBindingSchema.extend({
    type: z.literal('pr_context'),
    source: z.literal('current_branch'),
  }),
  SystemInputBindingSchema.extend({
    type: z.literal('issue_context'),
    source: z.literal('current_task'),
  }),
  SystemInputBindingSchema.extend({
    type: z.literal('task_queue_context'),
    source: z.literal('current_project'),
    exclude_current_task: z.boolean().optional(),
  }),
  SystemInputBindingSchema.extend({
    type: z.literal('pr_list'),
    source: z.literal('current_project'),
    where: PrListWhereRawSchema.optional(),
  }),
  IssueListSystemInputRawSchema,
  SystemInputBindingSchema.extend({
    type: z.literal('pr_selection'),
    source: z.literal('current_project'),
    where: PrListWhereRawSchema.optional(),
  }),
  IssueSelectionSystemInputRawSchema,
]);

const EffectReferenceScalarSchema = z.union([TemplateReferenceSchema, z.number().int().positive()]);

const EnqueueIssueRawSchema = z.object({
  create: z.boolean().optional(),
  title: z.string().optional(),
  labels: z.array(z.string()).optional(),
}).strict();

const EnqueueWorktreeRawSchema = z.object({
  enabled: z.boolean().optional(),
  auto_pr: z.boolean().optional(),
  draft_pr: z.boolean().optional(),
  managed_pr: z.boolean().optional(),
}).strict().superRefine((data, ctx) => {
  if ((data.auto_pr === true || data.draft_pr === true || data.managed_pr === true) && data.enabled !== true) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['enabled'],
      message: 'worktree.auto_pr, worktree.draft_pr, and worktree.managed_pr require worktree.enabled to be true',
    });
  }
  if (data.managed_pr === true && data.auto_pr !== true) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['auto_pr'],
      message: 'worktree.managed_pr requires worktree.auto_pr to be true',
    });
  }
});

const EnqueueBaseBranchCreateIfMissingRawSchema = z.object({
  from: z.string().min(1),
  push: z.boolean().optional(),
}).strict();

const EnqueueBaseBranchRawSchema = z.union([
  z.string().min(1),
  z.object({
    name: z.string().min(1),
    create_if_missing: EnqueueBaseBranchCreateIfMissingRawSchema,
  }).strict(),
]);

const EnqueueTaskEffectBaseSchema = z.object({
  type: z.literal('enqueue_task'),
  mode: z.enum(['new', 'from_pr']),
  workflow: z.string().min(1),
  task: z.string().min(1),
  pr: EffectReferenceScalarSchema.optional(),
  issue_number: EffectReferenceScalarSchema.optional(),
  issue: z.union([EnqueueIssueRawSchema, TemplateReferenceSchema]).optional(),
  base_branch: EnqueueBaseBranchRawSchema.optional(),
  worktree: EnqueueWorktreeRawSchema.optional(),
}).strict();

export const WorkflowEffectRawSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('rerun_ci'),
    pr: EffectReferenceScalarSchema,
    failure: TemplateReferenceSchema,
  }).strict(),
  z.object({
    type: z.literal('caccia'),
    pr: EffectReferenceScalarSchema,
  }).strict(),
  z.object({
    type: z.literal('commit_and_push'),
    pr: EffectReferenceScalarSchema,
  }).strict(),
  EnqueueTaskEffectBaseSchema.superRefine((data, ctx) => {
    if (data.mode === 'from_pr' && data.pr === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pr'],
        message: 'enqueue_task mode "from_pr" requires "pr"',
      });
    }
    if (data.mode === 'new' && data.pr !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pr'],
        message: 'enqueue_task mode "new" does not allow "pr"',
      });
    }
    if (data.mode === 'from_pr' && data.issue !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['issue'],
        message: 'enqueue_task mode "from_pr" does not allow "issue"',
      });
    }
    if (data.mode === 'from_pr' && data.issue_number !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['issue_number'],
        message: 'enqueue_task mode "from_pr" does not allow "issue_number"',
      });
    }
    if (
      data.issue_number !== undefined
      && typeof data.issue === 'object'
      && data.issue !== null
      && 'create' in data.issue
      && data.issue.create === true
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['issue_number'],
        message: 'enqueue_task does not allow "issue_number" when "issue.create" is true',
      });
    }
    if (data.mode === 'from_pr' && data.worktree !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['worktree'],
        message: 'enqueue_task mode "from_pr" does not allow "worktree"',
      });
    }
  }),
  z.object({
    type: z.literal('comment_pr'),
    pr: EffectReferenceScalarSchema,
    body: z.string().min(1),
    body_format: z.literal('plain_text').optional(),
  }).strict(),
  z.object({
    type: z.literal('sync_with_root'),
    pr: EffectReferenceScalarSchema,
  }).strict(),
  z.object({
    type: z.literal('resolve_conflicts_with_ai'),
    pr: EffectReferenceScalarSchema,
  }).strict(),
  z.object({
    type: z.literal('merge_pr'),
    pr: EffectReferenceScalarSchema,
    head_sha: TemplateReferenceSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal('close_pr'),
    pr: EffectReferenceScalarSchema,
  }).strict(),
]);

export function validateSystemStepFields(
  data: {
    kind?: 'agent' | 'system' | 'workflow_call';
    mode?: 'system';
    call?: unknown;
    system_inputs?: Array<{
      as?: string;
      type?: string;
      where?: WorkflowPrListWhere;
    }>;
    effects?: Array<{ type: string }>;
  } & Record<string, unknown>,
  ctx: z.core.$RefinementCtx,
): void {
  const stepKind = getWorkflowStepKind(data);
  const hasSystemFields = data.system_inputs !== undefined || data.effects !== undefined || data.wait !== undefined;
  if (hasSystemFields && stepKind !== 'system') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['mode'],
      message: 'Steps with "system_inputs" or "effects" must set kind to "system"',
    });
  }

  if (stepKind === 'system') {
    for (const field of ['parallel', 'arpeggio', 'team_leader'] as const) {
      if (data[field] !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `System step does not allow "${field}"`,
        });
      }
    }

    for (const field of [
      'persona',
      'persona_name',
      'tags',
      'policy',
      'knowledge',
      'allow_git_commit',
      'mcp_servers',
      'provider',
      'model',
      'required_permission_mode',
      'provider_options',
      'edit',
      'instruction',
      'structured_output',
      'output_contracts',
      'quality_gates',
    ] as const) {
      if (data[field] !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `System step does not allow "${field}"`,
        });
      }
    }
  }

  const systemInputBindings = new Set<string>();
  for (const [index, input] of (data.system_inputs ?? []).entries()) {
    if (!input.as) {
      continue;
    }
    if (systemInputBindings.has(input.as)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['system_inputs', index, 'as'],
        message: `Duplicate system input binding "${input.as}" is not allowed in a single step`,
      });
      continue;
    }
    systemInputBindings.add(input.as);
  }

  const prListInputs = (data.system_inputs ?? []).filter((input) => input.type === 'pr_list');
  if (prListInputs.length > 0) {
    for (const [index, input] of (data.system_inputs ?? []).entries()) {
      if (input.type !== 'pr_selection') {
        continue;
      }
      const matchesCandidateSet = prListInputs.some((prListInput) => workflowPrListWhereEquals(
        prListInput.where,
        input.where,
      ));
      if (!matchesCandidateSet) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['system_inputs', index, 'where'],
          message: 'pr_selection.where must match a pr_list.where in the same step',
        });
      }
    }
  }

  const resolvedIssueSelectionBindings = new Set<string>();
  for (const [index, input] of (data.system_inputs ?? []).entries()) {
    if (input.type === 'issue_selection' && typeof input.as === 'string') {
      resolvedIssueSelectionBindings.add(input.as);
      continue;
    }
    if (
      input.type !== 'issue_list'
      || !('exclude_selected_from' in input)
      || typeof input.exclude_selected_from !== 'string'
    ) {
      continue;
    }
    if (!resolvedIssueSelectionBindings.has(input.exclude_selected_from)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['system_inputs', index, 'exclude_selected_from'],
        message: 'issue_list.exclude_selected_from must match an earlier issue_selection.as in the same step',
      });
    }
  }

  const effectTypes = new Set<string>();
  for (const [index, effect] of (data.effects ?? []).entries()) {
    if (effectTypes.has(effect.type)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['effects', index, 'type'],
        message: `Duplicate effect type "${effect.type}" is not allowed in a single step`,
      });
      continue;
    }
    effectTypes.add(effect.type);
  }
}
