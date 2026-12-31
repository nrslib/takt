import type { AgentResponse, WorkflowEffect, WorkflowState, WorkflowStep } from '../../models/types.js';
import type { RuleEvaluatorContext } from '../evaluation/RuleEvaluator.js';
import type { StatusJudgmentPhaseContext } from '../phase-runner.js';
import type {
  SystemStepRuntimeState,
  SystemStepInputResolutionContext,
  SystemStepServicesFactory,
} from '../system/system-step-services.js';
import { resolveWorkflowStateReference } from '../state/workflow-state-access.js';
import { waitForStepDelay } from './step-delay.js';
import { evaluatePostExecutionRules } from './post-execution-rule-evaluator.js';
import type { RuntimeStepResolution } from '../types.js';
import { evaluateWhenExpression } from '../evaluation/when-evaluator.js';
import { PR_STATUS_TIMEOUT_MS, PrStatusTimeoutError, type PrMergeOptions } from '../system/pr-execution-context.js';
import { parseWorkflowRuleCondition } from '../../models/workflow-rule-condition.js';
import type { ProviderType, StreamCallback } from '../../../shared/types/provider.js';

interface SystemStepExecutorDeps extends PrMergeOptions {
  readonly task: string;
  readonly projectCwd: string;
  readonly childProcessEnv?: Readonly<Record<string, string>>;
  readonly getCwd: () => string;
  readonly getContextDirectory?: () => string;
  readonly taskContext?: {
    readonly issueNumber?: number;
    readonly runSlug?: string;
  };
  readonly getRuleContext: (
    step: WorkflowStep,
    runtime?: RuntimeStepResolution,
  ) => Omit<RuleEvaluatorContext, 'state'>;
  readonly getStatusJudgmentContext: (
    step: WorkflowStep,
    state: WorkflowState,
    lastResponse: string,
    runtime?: RuntimeStepResolution,
  ) => StatusJudgmentPhaseContext;
  readonly workflowSteps?: readonly WorkflowStep[];
  readonly systemStepServicesFactory?: SystemStepServicesFactory;
  readonly abortSignal?: AbortSignal;
  readonly persistState?: (state: WorkflowState) => void;
  readonly createProviderStream?: (step: WorkflowStep, provider: ProviderType, model: string | undefined) => StreamCallback | undefined;
}

function isPreparationComment(step: WorkflowStep, state: WorkflowState): boolean {
  const rules = step.rules ?? [];
  const prepares = (rule: typeof rules[number]) => rule.next === 'COMPLETE' || rule.returnValue === 'prepared';
  if (!rules.some(prepares)) return false;
  // A single comment can report either verdict. Evaluate its success route without publishing it.
  if (step.effects?.length !== 1 || rules.some(rule => rule.condition.kind !== 'when' || rule.interactiveOnly)) return true;
  const effectResults = new Map(state.effectResults);
  effectResults.set(step.name, { comment_pr: { success: true, failed: false } });
  const selected = rules.find(rule => rule.condition.kind === 'when'
    && evaluateWhenExpression(rule.condition.expression, { ...state, effectResults }));
  return selected === undefined || prepares(selected);
}

function isTemplateValue(value: string): boolean {
  return /^\{(?:context|structured|effect):.+\}$/.test(value);
}

function resolveTemplateReference(reference: string, state: WorkflowState): unknown {
  return resolveWorkflowStateReference(reference, state);
}

function resolveTemplateString(template: string, state: WorkflowState): unknown {
  if (isTemplateValue(template)) {
    const inner = template.slice(1, -1).replace(':', '.');
    return resolveTemplateReference(inner, state);
  }

  return template.replace(/\{(context|structured|effect):([^}]+)\}/g, (_match, root, ref) => {
    const value = resolveTemplateReference(`${root}.${ref.replace(/:/g, '.')}`, state);
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new Error(`Template interpolation requires scalar value for "${root}:${ref}"`);
    }
    return String(value);
  });
}

function resolveEffectPayload(effect: WorkflowEffect, state: WorkflowState): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(effect).map(([key, value]) => {
      if (typeof value === 'string') {
        return [key, resolveTemplateString(value, state)];
      }
      return [key, value];
    }),
  );
}

export class SystemStepExecutor {
  private waitAbort = new AbortController();
  private abortSignal: AbortSignal;
  private permanentlyCancelled = false;
  private readonly runtimeState: SystemStepRuntimeState = {
    cache: new Map(),
    cleanupHandlers: new Set(),
  };

  constructor(private readonly deps: SystemStepExecutorDeps) {
    this.abortSignal = this.createAbortSignal();
  }

  private createAbortSignal(): AbortSignal {
    return AbortSignal.any([
      this.waitAbort.signal,
      ...(this.deps.abortSignal === undefined ? [] : [this.deps.abortSignal]),
    ]);
  }

  private requireServices(cwd: string, step: WorkflowStep, evaluationState: () => WorkflowState) {
    if (!this.deps.systemStepServicesFactory) {
      throw new Error('System step services are not configured');
    }
    const createProviderStream = this.deps.createProviderStream;
    return this.deps.systemStepServicesFactory({
      stepName: step.name,
      workflowSteps: this.deps.workflowSteps,
      isPreparationComment: () => isPreparationComment(step, evaluationState()),
      cwd,
      contextDirectory: this.deps.getContextDirectory?.(),
      projectCwd: this.deps.projectCwd,
      childProcessEnv: this.deps.childProcessEnv,
      task: this.deps.task,
      taskContext: this.deps.taskContext,
      runtimeState: this.runtimeState,
      prExecutionContext: this.deps.prExecutionContext,
      mergeMethod: this.deps.mergeMethod,
      prGitOperations: this.deps.prGitOperations,
      abortSignal: this.abortSignal,
      createProviderStream: createProviderStream === undefined
        ? undefined
        : (provider, model) => createProviderStream(step, provider, model),
    });
  }

  cleanup(): void {
    this.waitAbort.abort();
    for (const cleanup of this.runtimeState.cleanupHandlers) {
      cleanup();
    }
    this.runtimeState.cleanupHandlers.clear();
    this.runtimeState.cache.clear();
    if (!this.permanentlyCancelled) {
      this.waitAbort = new AbortController();
      this.abortSignal = this.createAbortSignal();
    }
  }

  cancel(): void {
    this.permanentlyCancelled = true;
    this.waitAbort.abort();
  }

  private async waitInterval(intervalMs: number): Promise<void> {
    const signal = this.abortSignal;
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, intervalMs);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  async run(
    step: WorkflowStep,
    state: WorkflowState,
    runtime?: RuntimeStepResolution,
  ): Promise<AgentResponse> {
    await waitForStepDelay(step);
    const cwd = this.deps.getCwd();
    const ruleContext = this.deps.getRuleContext(step, runtime);

    const wait = step.kind === 'system' ? step.wait : undefined;
    const commandBindings = new Map<string, Record<string, unknown>>();
    const evaluationState = (): WorkflowState => {
      const systemContexts = new Map(state.systemContexts);
      for (const [binding, value] of commandBindings) {
        if (!systemContexts.has(binding)) systemContexts.set(binding, value);
      }
      return { ...state, systemContexts };
    };
    const resolveInputs = async (): Promise<boolean> => {
      commandBindings.clear();
      const resolvedContext: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      if ((step.systemInputs?.length ?? 0) > 0) {
        const services = this.requireServices(cwd, step, evaluationState);
        const resolutionContext: SystemStepInputResolutionContext = {
          cache: new Map(),
          resolvedBindings: new Map(),
          prStatusFetchOptions: {
            timeoutMs: PR_STATUS_TIMEOUT_MS,
            signal: this.abortSignal,
          },
        };
        for (const input of step.systemInputs ?? []) {
          const resolvedInput = await services.resolveSystemInput(input, state, step.name, resolutionContext);
          resolvedContext[input.as] = resolvedInput;
          if (input.type === 'command') {
            commandBindings.set(input.as, resolvedInput as Record<string, unknown>);
          }
          resolutionContext.resolvedBindings.set(input.as, resolvedInput);
        }
      }
      // Keep PR observations in execution order across polling loops and checkpoint restores.
      if (step.systemInputs?.some(input => input.type === 'pr_status')) state.systemContexts.delete(step.name);
      state.systemContexts.set(step.name, resolvedContext);
      return true;
    };
    const acquireInputs = async (): Promise<boolean> => {
      try {
        return await resolveInputs();
      } catch (error) {
        if (this.abortSignal.aborted) return false;
        if (wait && error instanceof PrStatusTimeoutError) return false;
        throw error;
      }
    };
    const interrupted = () => this.abortSignal.aborted;
    const interruptedResponse = (): AgentResponse => ({
      persona: step.name, status: 'blocked', content: 'System wait interrupted.', timestamp: new Date(),
    });
    if (interrupted()) return interruptedResponse();
    let inputsResolved = await acquireInputs();
    if (interrupted()) return interruptedResponse();
    let systemWaitTimeout = false;
    if (wait) {
      const condition = parseWorkflowRuleCondition(wait.until);
      if (condition.kind !== 'when') throw new Error('wait.until requires when(...)');
      const slot = step.systemInputs?.length === 1 && step.systemInputs[0]?.type === 'pr_status'
        ? this.deps.ciSlot : undefined;
      const ready = () => inputsResolved && evaluateWhenExpression(condition.expression, evaluationState());
      let retries = 0;
      while (!ready()) {
        if (retries === wait.maxRetries) {
          systemWaitTimeout = true;
          break;
        }
        slot?.release();
        try {
          do {
            await this.waitInterval(wait.intervalMs);
            if (interrupted()) return interruptedResponse();
            retries += 1;
            inputsResolved = await acquireInputs();
            if (interrupted()) return interruptedResponse();
          } while (!ready() && retries < wait.maxRetries);
        } finally {
          if (slot && !interrupted()) await slot.acquire(this.abortSignal);
        }
        if (interrupted()) return interruptedResponse();
        // The PR can change while another task owns the slot.
        if (slot && ready()) inputsResolved = await acquireInputs();
        if (interrupted()) return interruptedResponse();
      }
    }
    if (interrupted()) return interruptedResponse();
    if (!systemWaitTimeout && step.effects && step.effects.length > 0) {
      const stepEffectResults: Record<string, unknown> = {};
      for (const effect of step.effects) {
        const payload = resolveEffectPayload(effect, state);
        const services = this.requireServices(cwd, step, evaluationState);
        stepEffectResults[effect.type] = await services.executeEffect(effect, payload, state);
        state.effectResults.set(step.name, { ...stepEffectResults });
        this.deps.persistState?.(state);
      }
    }

    const responseContent = `System step "${step.name}" completed.`;
    const match = systemWaitTimeout ? undefined : await evaluatePostExecutionRules(step, () => this.deps.getStatusJudgmentContext(
      step,
      state,
      responseContent,
      runtime,
    ), {
      ...ruleContext,
      state: evaluationState(),
    });

    const response: AgentResponse = {
      persona: step.name,
      status: 'done',
      content: responseContent,
      timestamp: new Date(),
      matchedRuleIndex: match?.index,
      matchedRuleMethod: match?.method,
      ...(systemWaitTimeout ? { systemWaitTimeout: true } : {}),
    };

    state.stepOutputs.set(step.name, response);
    state.lastOutput = response;
    return response;
  }
}
