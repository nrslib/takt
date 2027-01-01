import type { AutoRoutingConfig } from '../core/models/config-types.js';
import {
  ROUTING_REASON_CODE_VALUES,
  validateRoutingReasonCodes,
  type WorkRequirementEstimator,
  type WorkRequirementEstimate,
  type RoutingModelInput,
} from '../core/workflow/auto-routing/contracts.js';
import { assertStrictStructuredOutputSchema } from '../core/workflow/engine/structured-output-schema-validator.js';
import type { RunAgentOptions } from './runner.js';
import type { PermissionMode } from '../core/models/types.js';
import type { StepProviderOptions } from '../core/models/workflow-types.js';
import { executeStructuredAgent } from './structured-caller/transport.js';
import { renderPhaseContext } from '../shared/prompts/phase-context.js';

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    required_tier: { type: 'string', enum: ['low', 'medium', 'high'] },
    reason_codes: {
      type: 'array',
      items: {
        type: 'string',
        enum: ROUTING_REASON_CODE_VALUES,
      },
    },
    confidence: { type: ['number', 'null'] },
  },
  required: ['required_tier', 'reason_codes', 'confidence'],
};

const WORK_REQUIREMENT_ESTIMATOR_TIMEOUT_MS = 30_000;

export interface WorkRequirementEstimatorOptions {
  cwd: string;
  projectCwd?: string;
  provider: AutoRoutingConfig['router']['provider'];
  model: AutoRoutingConfig['router']['model'];
  providerOptions?: StepProviderOptions;
  permissionMode?: PermissionMode;
  language?: RunAgentOptions['language'];
  childProcessEnv?: RunAgentOptions['childProcessEnv'];
  abortSignal?: RunAgentOptions['abortSignal'];
  failureDir?: RunAgentOptions['failureDir'];
}

interface EstimatorAbortScope {
  signal: AbortSignal;
  aborted: Promise<never>;
  cleanup(): void;
}

function toAbortError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error('Auto routing estimator aborted');
}

function createEstimatorAbortScope(signals: readonly (AbortSignal | undefined)[]): EstimatorAbortScope {
  const controller = new AbortController();
  const listenerScope = new AbortController();
  const abortFrom = (signal: AbortSignal): void => {
    controller.abort(signal.reason);
  };

  for (const signal of signals) {
    if (signal?.aborted) {
      abortFrom(signal);
      break;
    }
    signal?.addEventListener('abort', () => abortFrom(signal), {
      once: true,
      signal: listenerScope.signal,
    });
  }

  const timeoutId = controller.signal.aborted
    ? undefined
    : setTimeout(() => {
        controller.abort(
          new Error(`Auto routing estimator timed out after ${WORK_REQUIREMENT_ESTIMATOR_TIMEOUT_MS}ms`),
        );
      }, WORK_REQUIREMENT_ESTIMATOR_TIMEOUT_MS);
  const aborted = new Promise<never>((_, reject) => {
    const rejectOnAbort = (): void => reject(toAbortError(controller.signal.reason));
    if (controller.signal.aborted) {
      rejectOnAbort();
      return;
    }
    controller.signal.addEventListener('abort', rejectOnAbort, {
      once: true,
      signal: listenerScope.signal,
    });
  });

  return {
    signal: controller.signal,
    aborted,
    cleanup(): void {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      listenerScope.abort();
    },
  };
}

function parseEstimate(parsed: unknown): WorkRequirementEstimate {
  if (typeof parsed !== 'object' || parsed === null) throw new Error('Auto routing estimator response must be an object');
  const value = parsed as Record<string, unknown>;
  if (value.required_tier !== 'low' && value.required_tier !== 'medium' && value.required_tier !== 'high') {
    throw new Error('Auto routing estimator response has an invalid required_tier');
  }
  validateRoutingReasonCodes(value.reason_codes);
  if (value.confidence !== undefined && value.confidence !== null && typeof value.confidence !== 'number') {
    throw new Error('Auto routing estimator response has invalid confidence');
  }
  return {
    requiredTier: value.required_tier,
    reasonCodes: [...value.reason_codes],
    ...(typeof value.confidence === 'number' ? { confidence: value.confidence } : {}),
  };
}

function buildPrompt(input: RoutingModelInput): string {
  return [
    'Estimate the minimum routing tier required to complete this work.',
    'Return required_tier as low, medium, or high, with reason_codes from the provided schema only.',
    'Work input:',
    JSON.stringify(input),
  ].join('\n');
}

export function createWorkRequirementEstimator(options: WorkRequirementEstimatorOptions): WorkRequirementEstimator {
  assertStrictStructuredOutputSchema(OUTPUT_SCHEMA);

  return {
    async estimate(
      input: RoutingModelInput,
      estimateOptions?: Parameters<WorkRequirementEstimator['estimate']>[1],
    ): Promise<WorkRequirementEstimate> {
      options.abortSignal?.throwIfAborted();
      estimateOptions?.abortSignal?.throwIfAborted();
      const abortScope = createEstimatorAbortScope([
        options.abortSignal,
        estimateOptions?.abortSignal,
      ]);
      try {
        const assignment = estimateOptions?.workflowMeta?.context?.assignment;
        const instruction = assignment === undefined ? buildPrompt(input) : [
          renderPhaseContext(assignment, 1, options.language ?? 'en'),
          buildPrompt(input),
        ].join('\n\n');
        const response = await Promise.race([
          executeStructuredAgent<Record<string, unknown>>(instruction, OUTPUT_SCHEMA, {
            name: 'auto-router',
            persona: 'auto-router',
            cwd: options.cwd,
            projectCwd: options.projectCwd,
            resolution: {
              provider: options.provider,
              model: options.model,
              providerOptions: options.providerOptions,
              permissionMode: options.permissionMode,
            },
            abortSignal: abortScope.signal,
            onStream: estimateOptions?.onStream,
            onActivity: estimateOptions?.onActivity,
            language: options.language,
            workflowMeta: estimateOptions?.workflowMeta,
            executionPhase: 1,
            childProcessEnv: options.childProcessEnv,
            failureDir: options.failureDir,
          }),
          abortScope.aborted,
        ]);
        if (response.status !== 'done') {
          throw new Error('Auto routing estimator did not complete');
        }
        return parseEstimate(response.structuredOutput ?? JSON.parse(response.content));
      } finally {
        abortScope.cleanup();
      }
    },
  };
}
