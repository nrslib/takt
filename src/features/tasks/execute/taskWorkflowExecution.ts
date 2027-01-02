import type { WorkflowConfig } from '../../../core/models/index.js';
import type {
  ProviderPermissionProfile,
  ProviderPermissionProfiles,
  ProviderProfileName,
} from '../../../core/models/provider-profiles.js';
import {
  loadGlobalConfig,
  loadProjectConfig,
  loadWorkflowByIdentifier,
  isWorkflowPath,
  resolveWorkflowConfigValues,
} from '../../../infra/config/index.js';
import { resolveProviderOptionsWithTrace } from '../../../infra/config/resolveConfigValue.js';
import {
  resolveAssistantScopedProviderModelFromConfig,
} from '../../../core/config/provider-resolution.js';
import type {
  StepProviderInfo,
  WorkflowTraceTaskMetadata,
} from '../../../core/workflow/types.js';
import { info, error } from '../../../shared/ui/index.js';
import { createLogger } from '../../../shared/utils/index.js';
import { sanitizeTerminalText } from '../../../shared/utils/text.js';
import type { ExecuteTaskOptions, WorkflowExecutionOptions, WorkflowExecutionResult } from './types.js';
import { buildTraceTaskMetadata } from './traceTaskMetadata.js';
import { resolveWorkflowSystemCommandsForProject } from '../../../infra/config/loaders/workflowNormalizationPolicies.js';
import { getWorkflowTrustInfo } from '../../../infra/config/loaders/workflowTrustSource.js';
import { DEFAULT_PR_MERGE_WORKFLOW } from '../../merge/settings.js';

const log = createLogger('task');

type WorkflowExecutor = (
  workflowConfig: WorkflowConfig,
  task: string,
  cwd: string,
  options: WorkflowExecutionOptions,
) => Promise<WorkflowExecutionResult>;

function cloneProviderProfile(profile: ProviderPermissionProfile): ProviderPermissionProfile {
  return {
    defaultPermissionMode: profile.defaultPermissionMode,
    ...(profile.stepPermissionOverrides
      ? { stepPermissionOverrides: { ...profile.stepPermissionOverrides } }
      : {}),
  };
}

function mergeProviderProfileOverrides(
  base: ProviderPermissionProfiles | undefined,
  overrides: ProviderPermissionProfiles | undefined,
): ProviderPermissionProfiles | undefined {
  if (!overrides) {
    return base;
  }

  const providers = new Set([
    ...Object.keys(base ?? {}),
    ...Object.keys(overrides),
  ] as ProviderProfileName[]);
  const merged: ProviderPermissionProfiles = {};

  for (const provider of providers) {
    const baseProfile = base?.[provider];
    const overrideProfile = overrides[provider];
    if (!baseProfile && overrideProfile) {
      merged[provider] = cloneProviderProfile(overrideProfile);
      continue;
    }
    if (baseProfile && !overrideProfile) {
      merged[provider] = cloneProviderProfile(baseProfile);
      continue;
    }
    if (baseProfile && overrideProfile) {
      merged[provider] = {
        defaultPermissionMode: overrideProfile.defaultPermissionMode,
        stepPermissionOverrides: {
          ...baseProfile.stepPermissionOverrides,
          ...overrideProfile.stepPermissionOverrides,
        },
      };
    }
  }

  return merged;
}

function emitMissingWorkflowFile(outputMode: ExecuteTaskOptions['outputMode'], safeWorkflowIdentifier: string): void {
  if (outputMode === 'silent') {
    return;
  }
  error(`Workflow file not found: ${safeWorkflowIdentifier}`);
}

function emitMissingWorkflow(outputMode: ExecuteTaskOptions['outputMode'], safeWorkflowIdentifier: string): void {
  if (outputMode === 'silent') {
    return;
  }
  error(`Workflow "${safeWorkflowIdentifier}" not found.`);
  info('Available workflows are searched in .takt/workflows/ and ~/.takt/workflows/.');
  info('If the same workflow name exists in multiple locations, project workflows/ take priority over user workflows/.');
  info('Specify a valid workflow when creating tasks (e.g., via "takt add").');
}

async function dispatchMissingWorkflowFailure(
  eventSink: ExecuteTaskOptions['eventSink'],
  reason: string,
): Promise<WorkflowExecutionResult> {
  await eventSink?.({
    type: 'completed',
    success: false,
    reason,
  });
  return { success: false, reason, setupFailed: true };
}

export async function executeTaskWorkflow(
  options: ExecuteTaskOptions,
  workflowExecutor: WorkflowExecutor,
): Promise<WorkflowExecutionResult> {
  const {
    task,
    cwd,
    workflowIdentifier,
    projectCwd,
    workflowResourceRoot,
    agentOverrides,
    outputMode,
    toolDisplayMode,
    eventSink,
    onAskUserQuestion,
    mcpServers,
    interactiveUserInput,
    interactiveMetadata,
    startStep,
    retryNote,
    resumePoint,
    restartPoint,
    resumeSource,
    sourceResumePoint,
    reportDirName,
    taskSpec,
    abortSignal,
    handleSigint,
    taskPrefix,
    taskColorIndex,
    taskDisplayLabel,
    maxStepsOverride,
    initialIterationOverride,
    currentTaskIssueNumber,
    prContext,
    cacciaExecutionSource,
    goalPrClonePush,
    cacciaPushedHead,
    finalReview,
    ciSlot,
    prMergePushRecorder,
    prExecutionContext,
    mergeMethod,
    prGitOperations,
    loopAnalysisPublication,
    runPathsDirectory,
    resumeReportCleanup,
    assertExecutionCurrent,
    sessionStorageDirectory,
    skipWorktreeRuntimeProtection,
  } = options;
  const traceTaskMetadata = resolveTraceTaskMetadata(options);
  const globalConfig = loadGlobalConfig();
  const projectConfig = loadProjectConfig(projectCwd);
  const workflowSystemCommandsPolicy = options.workflowSystemCommandsPolicy
    ?? resolveWorkflowSystemCommandsForProject(globalConfig, projectConfig);
  const workflowConfig = loadWorkflowByIdentifier(
    workflowIdentifier,
    projectCwd,
    { lookupCwd: cwd, resourceRoot: workflowResourceRoot, workflowSystemCommandsPolicy },
  );
  const safeWorkflowIdentifier = sanitizeTerminalText(workflowIdentifier);

  if (!workflowConfig) {
    if (isWorkflowPath(workflowIdentifier)) {
      emitMissingWorkflowFile(outputMode, safeWorkflowIdentifier);
      return dispatchMissingWorkflowFailure(
        eventSink,
        `Workflow file not found: ${safeWorkflowIdentifier}`,
      );
    }

    emitMissingWorkflow(outputMode, safeWorkflowIdentifier);
    return dispatchMissingWorkflowFailure(
      eventSink,
      `Workflow "${safeWorkflowIdentifier}" not found.`,
    );
  }
  log.debug('Running workflow', {
    name: workflowConfig.name,
    steps: workflowConfig.steps.map((s: { name: string }) => s.name),
  });

  const config = resolveWorkflowConfigValues(projectCwd, ['language', 'personaProviders', 'providerRouting', 'providerProfiles']);
  const providerOptions = resolveProviderOptionsWithTrace(projectCwd);
  const concurrency = prExecutionContext?.mergeConcurrency;
  const isBuiltinWorkflow = getWorkflowTrustInfo(workflowConfig, projectCwd).source === 'builtin';
  const preparedHeadCanBeReused = isBuiltinWorkflow && workflowConfig.name === DEFAULT_PR_MERGE_WORKFLOW;
  // Each conflict resolution can repeat a full child review within the shared step budget.
  const mergeResyncBudget = concurrency !== undefined
    && workflowConfig.maxSteps !== 'infinite'
    && ['merge-review-fix', 'merge-review-fix-simple', 'merge-prepare'].includes(workflowConfig.name)
    && isBuiltinWorkflow
    ? workflowConfig.maxSteps * Math.max(2, concurrency - 1) : 0;
  const maxSteps = maxStepsOverride ?? workflowConfig.maxSteps;
  return workflowExecutor(workflowConfig, task, cwd, {
    projectCwd,
    goalId: options.goalId,
    workflowResourceRoot,
    workflowSystemCommandsPolicy,
    language: config.language,
    provider: agentOverrides?.provider,
    providerSource: agentOverrides?.providerSource,
    model: agentOverrides?.model,
    modelSource: agentOverrides?.modelSource,
    autoStrategy: agentOverrides?.autoStrategy,
    reportFallbackProvider: resolveReportFallbackProviderModel(projectConfig, globalConfig),
    selectorProviderOverrides: agentOverrides === undefined
      ? undefined
      : {
          provider: agentOverrides.provider,
          model: agentOverrides.model,
          autoStrategy: agentOverrides.autoStrategy,
          providerSource: agentOverrides.providerSource,
          modelSource: agentOverrides.modelSource,
        },
    outputMode,
    toolDisplayMode,
    eventSink,
    onAskUserQuestion,
    mcpServers,
    providerOptions: providerOptions.value,
    providerOptionsSource: providerOptions.source,
    providerOptionsOriginResolver: providerOptions.originResolver,
    personaProviders: config.personaProviders,
    providerRouting: config.providerRouting,
    providerProfiles: mergeProviderProfileOverrides(config.providerProfiles, options.providerProfileOverrides),
    interactiveUserInput,
    interactiveMetadata,
    startStep,
    retryNote,
    resumePoint,
    restartPoint,
    resumeSource,
    sourceResumePoint,
    reportDirName,
    taskSpec,
    abortSignal,
    handleSigint,
    taskPrefix,
    taskColorIndex,
    taskDisplayLabel,
    maxStepsOverride: mergeResyncBudget > 0 && maxSteps !== 'infinite'
      ? maxSteps + mergeResyncBudget
      : maxStepsOverride,
    initialIterationOverride,
    currentTaskIssueNumber,
    traceTaskMetadata,
    ...(prContext ? { prContext } : {}),
    cacciaExecutionSource,
    ...(goalPrClonePush === undefined ? {} : { goalPrClonePush }),
    cacciaPushedHead,
    finalReview,
    ciSlot,
    prMergePushRecorder,
    prExecutionContext: prExecutionContext?.preparedHeadSha !== undefined && !preparedHeadCanBeReused
      ? { ...prExecutionContext, preparedHeadSha: undefined } : prExecutionContext,
    mergeMethod,
    prGitOperations,
    ...(loopAnalysisPublication === undefined
      ? {}
      : { loopAnalysisPublication }),
    ...(runPathsDirectory === undefined ? {} : { runPathsDirectory }),
    ...(resumeReportCleanup === undefined ? {} : { resumeReportCleanup }),
    ...(assertExecutionCurrent === undefined ? {} : { assertExecutionCurrent }),
    ...(sessionStorageDirectory === undefined ? {} : { sessionStorageDirectory }),
    ...(skipWorktreeRuntimeProtection === undefined ? {} : { skipWorktreeRuntimeProtection }),
  });
}

function resolveReportFallbackProviderModel(
  project: ReturnType<typeof loadProjectConfig>,
  global: ReturnType<typeof loadGlobalConfig>,
): StepProviderInfo | undefined {
  const resolved = resolveAssistantScopedProviderModelFromConfig({
    local: {
      provider: project.provider,
      model: project.model,
      taktProviders: project.taktProviders,
    },
    global: {
      provider: global.provider,
      model: global.model,
      taktProviders: global.taktProviders,
    },
  });

  if (resolved.provider === undefined) {
    return undefined;
  }

  return {
    provider: resolved.provider,
    model: resolved.model,
  };
}

function resolveTraceTaskMetadata(options: ExecuteTaskOptions): WorkflowTraceTaskMetadata | undefined {
  if (options.traceTaskMetadata && options.traceTaskContext) {
    throw new Error('Use either traceTaskMetadata or traceTaskContext, not both');
  }
  if (options.traceTaskMetadata) {
    return options.traceTaskMetadata;
  }
  if (!options.traceTaskContext) {
    return undefined;
  }
  return buildTraceTaskMetadata({
    taskContent: options.task,
    ...options.traceTaskContext,
  });
}
