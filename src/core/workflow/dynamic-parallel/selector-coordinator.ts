import { mcpExecutionCredentials } from '../../../infra/config/runtime-provider/mcp-credentials.js';
import { redactExecutionSecrets, redactExecutionValue, withExecutionSecrets } from '../../../shared/utils/execution-secrets.js';
import { getAgentOutputContext } from '../../../shared/utils/agent-output.js';
import {
  executeStructuredAgent,
  StructuredAgentResponseError,
} from '../../../agents/structured-caller/transport.js';
import {
  isDynamicParallelSubSteps,
  type AgentResponse,
  type DynamicParallelSelectionSnapshot,
  type WorkflowResumePointEntry,
  type WorkflowState,
  type WorkflowStep,
} from '../../models/types.js';
import type { WorkflowEngineOptions } from '../types.js';
import { createLogger } from '../../../shared/utils/index.js';
import { recordAgentUsageEvent } from '../engine/agent-usage-event.js';
import { buildDynamicParallelSelectionIdentityFromPath } from './identity.js';
import { createDynamicParallelSelectionSnapshot, resolveDynamicParallelSelection } from './snapshot.js';
import {
  createSelectorContract,
  createSelectorRedactor,
  describeSelectorError,
  SELECTOR_READ_ONLY_TOOLS,
  validateSelectorResponse,
} from '../selector-contract.js';
import {
  buildDynamicSelectorInstruction,
  resolveSelectorReportNames,
} from './selector-input.js';
import { SelectorInputReader } from './selector-input-reader.js';
import type { DynamicParallelSelectionStore } from './selection-store.js';
import { truncateUtf8 } from '../../../shared/utils/utf8.js';
import { createBoundedSensitiveValues } from '../../../shared/utils/sensitiveText.js';
import type {
  ProviderActivityCallback,
  StreamCallback,
} from '../../../shared/types/provider.js';
import { resolveSelectorPermissionMode } from '../selector-permission-resolution.js';
import { resolveInternalAgentMcpServers } from '../../../infra/config/runtime-provider/mcp-assignment.js';
import type { WorkflowMeta } from '../../../agents/types.js';
import { renderPhaseContext } from '../../../shared/prompts/phase-context.js';

const log = createLogger('dynamic-parallel-selector');
const SELECTOR_RATIONALE_LOG_MAX_BYTES = 1024;
const SELECTOR_LABEL = { label: 'Dynamic parallel' } as const;

export interface DynamicParallelSelectorCoordinatorDeps {
  readonly engineOptions: WorkflowEngineOptions;
  readonly getWorkflowMeta?: (step: WorkflowStep) => WorkflowMeta;
  readonly getAbortSignal?: () => AbortSignal | undefined;
  readonly onStream?: StreamCallback;
  readonly onActivity?: ProviderActivityCallback;
  readonly failureDir: string;
  readonly selectionStore: DynamicParallelSelectionStore;
  readonly getCwd: () => string;
  readonly getReportDirectory: () => string;
  readonly getReportsRootDirectory: () => string;
  readonly getReportNames: (step: WorkflowStep, state: WorkflowState) => readonly string[];
  readonly getWorkflowReference: () => string;
  readonly workflowCallPath: readonly WorkflowResumePointEntry[];
  readonly commitSelection: (
    identity: string,
    snapshot: import('../../models/types.js').DynamicParallelSelectionSnapshot,
  ) => Promise<void>;
  readonly inputReader?: SelectorInputReader;
}

export class DynamicParallelSelectorCoordinator {
  private readonly inputReader: SelectorInputReader | undefined;

  constructor(private readonly deps: DynamicParallelSelectorCoordinatorDeps) {
    this.inputReader = deps.inputReader;
  }

  private resolveAbortSignal(): AbortSignal | undefined {
    return this.deps.getAbortSignal?.() ?? this.deps.engineOptions.abortSignal;
  }

  reuseSelectionForGateRetry(
    step: WorkflowStep,
    state: WorkflowState,
    pendingStepNames: Iterable<string>,
  ): WorkflowStep[] {
    this.resolveAbortSignal()?.throwIfAborted();
    if (!step.parallel || !isDynamicParallelSubSteps(step.parallel)) {
      throw new Error(`Step "${step.name}" is not a dynamic parallel step`);
    }
    const identity = this.resolveIdentity(step.name);
    const snapshot = this.deps.selectionStore.snapshot().get(identity);
    if (snapshot === undefined) {
      throw new Error(`Dynamic parallel step "${step.name}" has no selection to retry`);
    }
    const participants = resolveDynamicParallelSelection(step.parallel, snapshot);
    const selectedNames = new Set(participants.map(({ name }) => name));
    for (const name of pendingStepNames) {
      if (!selectedNames.has(name)) {
        throw new Error(`Dynamic parallel step "${step.name}" cannot retry the quality gate for "${name}" outside its selection`);
      }
    }
    state.dynamicParallelSelections.set(identity, snapshot);
    state.activeDynamicParallelSelectionIdentity = identity;
    return participants;
  }

  async selectParticipants(step: WorkflowStep, state: WorkflowState, task: string): Promise<WorkflowStep[]> {
    const signal = this.resolveAbortSignal();
    signal?.throwIfAborted();
    if (!step.parallel || !isDynamicParallelSubSteps(step.parallel)) {
      throw new Error(`Step "${step.name}" is not a dynamic parallel step`);
    }
    const identity = this.resolveIdentity(step.name);
    const selections = this.deps.selectionStore.snapshot();
    const selectorProvider = this.deps.engineOptions.selectorProvider;
    if (selectorProvider?.provider === undefined) {
      throw new Error(`Dynamic parallel selector for "${step.name}" has no resolved provider`);
    }
    const selectorContract = createSelectorContract(step.parallel.pool.map(({ name, description }) => ({
      name,
      description,
    })));
    const previous = selections.get(identity);
    if (this.inputReader === undefined) {
      throw new Error('Dynamic parallel selector requires an input reader');
    }
    const reportDirectory = this.deps.getReportDirectory();
    const reportNames = resolveSelectorReportNames({
      reportDirectory,
      reportsRootDirectory: this.deps.getReportsRootDirectory(),
      reportNames: [...new Set([
        ...this.deps.getReportNames(step, state),
        ...(step.parallel.selection.reports ?? []),
      ])],
      stepName: step.name,
      workflowReference: this.deps.getWorkflowReference(),
      workflowCallPath: this.deps.workflowCallPath,
    });
    const inputs = await this.inputReader.readInputs(
      reportDirectory,
      reportNames,
      this.deps.getCwd(),
      signal,
    );
    signal?.throwIfAborted();
    const instruction = buildDynamicSelectorInstruction({
      task,
      reportDirectory: inputs.reportDirectory,
      reportNames: inputs.reportNames,
      changedPaths: inputs.changedPaths,
      pool: step.parallel.pool,
      selection: step.parallel.selection,
      selectorInstruction: step.parallel.selection.selector?.instruction,
      ...(previous === undefined ? {} : { previousSnapshot: previous }),
    });
    const sensitiveValues = createBoundedSensitiveValues();
    sensitiveValues.collect({
      task,
      report_directory: inputs.reportDirectory,
      report_names: inputs.reportNames,
      changed_paths: inputs.changedPaths,
      candidates: step.parallel.pool.map(({ name, description, selectionHint }) => ({
        name,
        description,
        selectionHint,
      })),
    });
    let secrets: readonly string[] = [];
    const redact = createSelectorRedactor(sensitiveValues.values, (text) => redactExecutionSecrets(text, secrets));
    let response: AgentResponse | undefined;
    let selectorResult: ReturnType<typeof validateSelectorResponse>;
    let selected: Set<string>;
    let snapshot: DynamicParallelSelectionSnapshot;
    let participants: WorkflowStep[];
    try {
      const workflowMeta = this.deps.getWorkflowMeta?.(step);
      const assignment = workflowMeta?.context?.assignment;
      const phaseInstruction = assignment === undefined ? instruction : [
        renderPhaseContext(assignment, 1, this.deps.engineOptions.language ?? 'en'),
        instruction,
      ].join('\n\n');
      const mcp = resolveInternalAgentMcpServers(
        this.deps.engineOptions.mcpAssignment, undefined, this.deps.engineOptions.projectCwd ?? this.deps.getCwd(),
      );
      secrets = mcpExecutionCredentials(mcp.servers ?? {}).values;
      response = await executeStructuredAgent(
        phaseInstruction,
        selectorContract.providerSchema,
        {
          name: 'dynamic-parallel-selector',
          cwd: this.deps.getCwd(),
          projectCwd: this.deps.engineOptions.projectCwd,
          persona: step.parallel.selection.selector?.persona,
          workflowBundleResourceRoot: this.deps.engineOptions.workflowBundleResourceRoot,
          systemPrompt: 'You are TAKT\'s internal dynamic parallel selector. Select only candidate IDs from the provided pool.',
          abortSignal: signal,
          onStream: this.deps.onStream,
          onActivity: this.deps.onActivity,
          language: this.deps.engineOptions.language,
          workflowMeta,
          executionPhase: 1,
          failureDir: this.deps.failureDir,
          personaPath: step.parallel.selection.selector?.personaPath,
          allowedTools: [...SELECTOR_READ_ONLY_TOOLS],
          allowedToolsSource: 'synthetic',
          resolution: {
            provider: selectorProvider.provider,
            model: selectorProvider.model,
            providerOptions: selectorProvider.providerOptions ?? {},
            ...resolveSelectorPermissionMode(selectorProvider.permissionMode),
          },
          mcpServers: mcp.servers,
          mcpServerIdentity: mcp.identity,
          mcpAssignment: this.deps.engineOptions.mcpAssignment,
        },
      );
      secrets = [...secrets, ...getAgentOutputContext(response).secrets];
      signal?.throwIfAborted();
      selectorResult = validateSelectorResponse(
        response,
        selectorContract,
        step.name,
        redact,
        SELECTOR_LABEL,
      );
      signal?.throwIfAborted();
      const selectedIds = selectorResult.selectedIds;
      selected = new Set(step.parallel.selection.mode === 'cumulative'
        ? [...(previous?.selected_pool_ids ?? []), ...selectedIds]
        : selectedIds);
      snapshot = createDynamicParallelSelectionSnapshot(
        identity,
        step.name,
        (previous?.round ?? 0) + 1,
        step.parallel,
        [...selected],
      );
      participants = resolveDynamicParallelSelection(step.parallel, snapshot);
      signal?.throwIfAborted();
    } catch (error) {
      if (error instanceof StructuredAgentResponseError) {
        response = error.response;
      }
      recordAgentUsageEvent(
        this.deps.engineOptions,
        `dynamic-selector:${identity}`,
        'parallel',
        selectorProvider,
        false,
        response?.providerUsage,
      );
      signal?.throwIfAborted();
      throw new Error(describeSelectorError(error, selectorContract, step.name, redact, SELECTOR_LABEL));
    }
    recordAgentUsageEvent(
      this.deps.engineOptions,
      `dynamic-selector:${identity}`,
      'parallel',
      selectorProvider,
      true,
      response.providerUsage,
    );
    signal?.throwIfAborted();
    await this.deps.commitSelection(identity, snapshot);
    signal?.throwIfAborted();
    state.activeDynamicParallelSelectionIdentity = identity;
    withExecutionSecrets(secrets, () => this.logSelection(step, identity, snapshot, 'selector', {
      selectorProvider: selectorProvider.provider,
      selectorProviderSource: selectorProvider.providerSource,
      rationale: truncateUtf8(selectorResult.rationale, SELECTOR_RATIONALE_LOG_MAX_BYTES).value,
    }));
    signal?.throwIfAborted();
    return participants;
  }

  private resolveIdentity(stepName: string): string {
    return buildDynamicParallelSelectionIdentityFromPath(
      this.deps.getWorkflowReference(),
      stepName,
      this.deps.workflowCallPath,
    );
  }

  private logSelection(
    step: WorkflowStep,
    identity: string,
    snapshot: DynamicParallelSelectionSnapshot,
    selectionSource: 'selector',
    selectorDetails?: {
      readonly selectorProvider: string;
      readonly selectorProviderSource: string | undefined;
      readonly rationale: string;
    },
  ): void {
    if (!step.parallel || !isDynamicParallelSubSteps(step.parallel)) {
      throw new Error(`Step "${step.name}" is not a dynamic parallel step`);
    }
    const selected = new Set(snapshot.selected_pool_ids);
    log.debug('Dynamic parallel selection resolved', redactExecutionValue({
      step: step.name,
      identity,
      round: snapshot.round,
      mode: step.parallel.selection.mode,
      selectionSource,
      ...selectorDetails,
      fixed: step.parallel.fixed.map((subStep) => subStep.name),
      selected: step.parallel.pool
        .filter((subStep) => selected.has(subStep.name))
        .map((subStep) => subStep.name),
      unselected: step.parallel.pool
        .filter((subStep) => !selected.has(subStep.name))
        .map((subStep) => subStep.name),
    }));
  }
}
