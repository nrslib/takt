import { buildWorkflowPromptTree } from '../workflow-prompt-context.js';
import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { WorkflowResultsStore } from '../run/workflow-results.js';
import { ProviderNeutralStructuredCaller, type StructuredCaller } from '../../../agents/structured-caller.js';
import { createWorkRequirementEstimator } from '../../../agents/auto-routing-usecase.js';
import { createLogger, generateReportDir, getErrorMessage, isValidReportDirName } from '../../../shared/utils/index.js';
import { getAllParallelSubSteps, isDynamicParallelSubSteps } from '../../models/types.js';
import type {
  AgentResponse,
  WorkflowConfig,
  WorkflowMaxSteps,
  WorkflowResumePoint,
  WorkflowResumePointEntry,
  WorkflowState,
  WorkflowStep,
} from '../../models/types.js';
import { WorkflowRestartPointSchema } from '../../models/workflow-resume-schema.js';
import { cloneDynamicParallelSelections } from '../dynamic-parallel/snapshot.js';
import { cloneWorkflowResumePoint, parseWorkflowResumePoint } from '../resume-point-codec.js';
import { DynamicParallelSelectionStore } from '../dynamic-parallel/selection-store.js';
import { DynamicFacetSelectionStore, cloneDynamicFacetSelections } from '../dynamic-facets/dynamicFacetSelectionStore.js';
import {
  restoreWorkflowCallInvocationEvidence,
  serializeWorkflowCallInvocationEvidence,
  snapshotWorkflowCallInvocationEvidence,
} from '../workflow-call-invocation-index.js';
import { restoreWorkflowStepParticipationIndex } from '../workflow-step-participation-index.js';
import { ReportGenerationIndex } from '../report-generation-index.js';
import { ReportExecutionStore } from '../report-execution-store.js';
import { matchWorkflowResumeRecords } from '../workflow-resume-records.js';
import { buildWorkflowStepParticipationIdentity } from '../workflow-step-participation-index.js';
import { getWorkflowReference } from '../workflow-reference.js';
import { getReportFiles } from '../output-contract-files.js';
import { buildRunPaths, buildRunPathsFromRunsDirectory, type RunPaths } from '../run/run-paths.js';
import { createRunFailure } from '../run/run-failure.js';
import type {
  WorkflowCallChildEngine,
  WorkflowAbortKind,
  WorkflowAbortResult,
  AutoRoutingEstimatorSource,
  WorkflowEngineOptions,
  WorkflowRunResult,
  WorkflowSharedRuntimeState,
} from '../types.js';
import { LoopDetector } from './loop-detector.js';
import { createInitialState, addUserInput as addUserInputToState } from './state-manager.js';
import { CycleDetector } from './cycle-detector.js';
import { runSingleWorkflowIteration, runWorkflowToCompletion } from './WorkflowRunLoop.js';
import { validateWorkflowConfig } from './WorkflowValidator.js';
import { getWorkflowResumeFrameKind, isWorkflowCallStep } from '../step-kind.js';
import { applyAutoRoutingStrategyOverride } from '../auto-routing/resolver.js';
import { RoutingRuntime } from '../auto-routing/runtime.js';
import { resolveEffectiveAutoRouting } from '../auto-routing/effective-auto-routing.js';
import { buildWorkflowResumePointEntry } from '../workflow-reference.js';
import { runWithWorkflowSpan, type WorkflowSpanOutcome, type WorkflowSpanParams } from '../observability/workflowSpans.js';
import { WorkflowEngineStepCoordinator } from './WorkflowEngineStepCoordinator.js';
import type { WorkflowCallExecutionToken } from './WorkflowCallRunner.js';
import {
  applyRuntimeEnvironment,
  assertTaskPrefixPair,
  createSharedRuntime,
  createWorkflowEngineServices,
  ensureRunDirsExist,
  type WorkflowEngineServices,
} from './WorkflowEngineSetup.js';
import {
  readMachineCheckAttemptAllocations,
  restoreMachineCheckEvidenceHistory,
} from '../machine-checks/evidence.js';
import { MachineCheckAttemptTracker, type MachineCheckEntry } from '../machine-checks/attempts.js';
import {
  createStructuredOutputNormalizerRegistry,
  type StructuredOutputNormalizerRegistry,
} from './structured-output-normalizer.js';
import { runQualityGates } from '../quality-gates/qualityGateRunner.js';
import { ERROR_MESSAGES } from '../constants.js';
import { inheritReviewReports, writeReviewReportInheritanceDiagnostic } from '../report-inheritance.js';
import {
  createReviewReportDiscoveryContext,
  resolveInheritedReviewReportNamesWithDiagnostics,
} from '../review-report-discovery.js';
import { getRemoteRepositoryIdentifiers } from '../../../infra/git/detect.js';
import { omitRepositoryIdentityEnv } from '../../../shared/utils/repository-identity-env.js';
import { WorkflowResumeContinuation } from './workflow-resume-continuation.js';
import { getAttachedWorkflowBundleNodeId, inheritWorkflowConfigMetadata, translateWorkflowConfigError } from '../../../shared/workflowConfigMetadata.js';
import { WorkflowRestartNavigator } from './WorkflowRestartNavigator.js';
import { withWorkflowTargetContext } from '../provider-target-resolution.js';
import { readResumeReportSnapshotManifest } from '../run/resume-report-snapshot.js';
import { ResumeArtifactOccurrenceIndex } from '../run/resume-artifact-occurrence-index.js';
import { readRunMetaBySlug } from '../run/run-meta.js';
import type { SessionDiscardCallback, SessionDiscardPredicate } from './session-invalidation.js';
import { resumeWorkflowMatches, validateWorkflowResumeRoot } from '../run/resume-point.js';
const log = createLogger('workflow-engine');

type WorkflowEngineRuntimeOptions = WorkflowEngineOptions & {
  structuredOutputNormalizers: StructuredOutputNormalizerRegistry;
  autoRoutingEstimatorSource: AutoRoutingEstimatorSource;
};
export type {
  WorkflowEvents,
  StepProviderInfo,
  UserInputRequest,
  IterationLimitRequest,
  SessionUpdateCallback,
  IterationLimitCallback,
  WorkflowEngineOptions,
} from '../types.js';
export { COMPLETE_STEP, ABORT_STEP } from '../constants.js';

const workflowRunExecutors = new WeakMap<WorkflowEngine, () => Promise<WorkflowRunResult>>();
const FIX_STEP_NAME = 'fix';

function snapshotWorkflowState(state: WorkflowState): WorkflowState {
  return {
    ...state,
    ...(state.companion === undefined ? {} : { companion: { ...state.companion } }),
    dynamicParallelSelections: cloneDynamicParallelSelections(state.dynamicParallelSelections),
    dynamicFacetSelections: cloneDynamicFacetSelections(state.dynamicFacetSelections),
  };
}

function getWorkflowRunExecutor(engine: WorkflowEngine): () => Promise<WorkflowRunResult> {
  const executor = workflowRunExecutors.get(engine);
  if (!executor) {
    throw new Error('WorkflowEngine executor is not registered');
  }
  return executor;
}

export class WorkflowEngine extends EventEmitter {
  readonly openCodeExternalDirectories: readonly string[];

  enableReportReviewEvidence(): import('../step-completion.js').StepReportEvidenceReader {
    return this.sharedRuntime.reportExecutions!.enableReviewEvidence();
  }

  private reportExecutionResumePending = true;
  private state: WorkflowState;
  private config: WorkflowConfig;
  private projectCwd: string;
  private cwd: string;
  private task: string;
  private options: WorkflowEngineRuntimeOptions;
  private maxSteps: WorkflowMaxSteps;
  private loopDetector: LoopDetector;
  private cycleDetector: CycleDetector;
  private reportDir: string;
  private runPaths: RunPaths;
  private readonly workflowResults: WorkflowResultsStore;
  private abortRequested = false;
  private readonly sharedRuntime: WorkflowSharedRuntimeState;
  private readonly resumeStackPrefix: WorkflowResumePointEntry[];
  private activeResumePoint: WorkflowResumePoint | undefined;
  private readonly resumeContinuation: WorkflowResumeContinuation;
  private reservedNextWorkflowCall: { step: string; occurrence: number } | undefined;
  private machineCheckRetryEntry: MachineCheckEntry | undefined;

  private readonly optionsBuilder: WorkflowEngineServices['optionsBuilder'];
  private readonly stepExecutor: WorkflowEngineServices['stepExecutor'];
  private readonly parallelRunner: WorkflowEngineServices['parallelRunner'];
  private readonly arpeggioRunner: WorkflowEngineServices['arpeggioRunner'];
  private readonly teamLeaderRunner: WorkflowEngineServices['teamLeaderRunner'];
  private readonly systemStepExecutor: WorkflowEngineServices['systemStepExecutor'];
  private readonly loopMonitorJudgeRunner: WorkflowEngineServices['loopMonitorJudgeRunner'];
  private readonly workflowCallRunner: WorkflowEngineServices['workflowCallRunner'];
  private readonly stepAbortSignalContext: WorkflowEngineServices['stepAbortSignalContext'];
  private readonly stepCoordinator: WorkflowEngineStepCoordinator;
  private readonly structuredCaller: StructuredCaller;
  #onSessionDiscard?: SessionDiscardCallback;
  #isSessionDiscarded?: SessionDiscardPredicate;

  constructor(
    config: WorkflowConfig,
    cwd: string,
    task: string,
    options: WorkflowEngineOptions,
  ) {
    super();
    const publicResumeInvocationSource = options.sharedRuntime?.resumeInvocationSource;
    let resumePoint = options.resumePoint === undefined ? undefined : parseWorkflowResumePoint(options.resumePoint);
    const restartPoint = options.restartPoint === undefined
      ? undefined
      : WorkflowRestartPointSchema.parse(options.restartPoint);
    const sourceResumePoint = options.sourceResumePoint === undefined
      ? undefined
      : parseWorkflowResumePoint(options.sourceResumePoint);
    if (resumePoint !== undefined && restartPoint !== undefined) {
      throw new Error('Workflow engine cannot own both resumePoint and restartPoint');
    }
    if (restartPoint !== undefined && options.initialIteration !== undefined) {
      throw new Error('Workflow engine cannot own both restartPoint and initialIteration');
    }
    if (resumePoint !== undefined && (options.resumeStackPrefix?.length ?? 0) === 0) {
      validateWorkflowResumeRoot(config, resumePoint);
    }
    const recordContext = { workflow: config, workflowCallResolver: options.workflowCallResolver, projectCwd: options.projectCwd, lookupCwd: cwd };
    let resumeRecords = resumePoint !== undefined && (options.resumeStackPrefix?.length ?? 0) === 0
      ? matchWorkflowResumeRecords(resumePoint, recordContext) : undefined;
    if (resumeRecords !== undefined) resumePoint = resumeRecords.point;
    this.config = config;
    inheritWorkflowConfigMetadata(config, this.config);
    const restartNavigator = restartPoint === undefined
      ? undefined
      : new WorkflowRestartNavigator(restartPoint);
    const restartStartStep = restartNavigator?.resolveRootStartStep(
      this.config,
      options.startStep,
    );
    assertTaskPrefixPair(options.taskPrefix, options.taskColorIndex);
    this.structuredCaller = options.structuredCaller ?? new ProviderNeutralStructuredCaller();
    if (options.reportDirName !== undefined && !isValidReportDirName(options.reportDirName)) {
      throw new Error(`Invalid reportDirName: ${options.reportDirName}`);
    }

    const reportDirName = options.reportDirName ?? generateReportDir(task);
    const runPaths = options.runPathsDirectory === undefined
      ? buildRunPaths(cwd, reportDirName, options.runPathNamespace)
      : buildRunPathsFromRunsDirectory(options.runPathsDirectory, reportDirName, options.runPathNamespace);
    const traceTaskMetadata = {
      ...options.traceTaskMetadata,
      runDir: runPaths.runRootAbs,
    };
    const inheritedAutoRouting = resolveEffectiveAutoRouting(options.autoRouting);
    if (options.autoStrategyOverride !== undefined && inheritedAutoRouting !== undefined) {
      options.onEffectiveAutoRoutingReached?.();
    }
    const effectiveAutoRouting = withWorkflowTargetContext(
      applyAutoRoutingStrategyOverride(inheritedAutoRouting, options.autoStrategyOverride),
      config.name,
    );
    const inheritedEstimatorSource = options.autoRoutingEstimatorSource;
    const autoRoutingEstimatorSource = inheritedEstimatorSource
      ?? (options.autoRoutingEstimator !== undefined
        ? 'injected'
        : effectiveAutoRouting === undefined
          ? 'absent'
          : 'engine-default');
    const autoRoutingEstimator = effectiveAutoRouting === undefined
      ? options.autoRoutingEstimator
      : options.autoRoutingEstimator ?? createWorkRequirementEstimator({
        cwd,
        projectCwd: options.projectCwd,
        provider: effectiveAutoRouting.router.provider,
        model: effectiveAutoRouting.router.model,
        providerOptions: effectiveAutoRouting.router.providerOptions,
        language: options.language,
        // Repository names are kept from the router (see routingSensitiveValues).
        childProcessEnv: omitRepositoryIdentityEnv(options.childProcessEnv),
        abortSignal: options.abortSignal,
        failureDir: join(runPaths.runRootAbs, 'failures'),
      });
    const routingSensitiveValues = effectiveAutoRouting === undefined
      ? options.routingSensitiveValues
      : options.routingSensitiveValues ?? getRemoteRepositoryIdentifiers(options.projectCwd);
    const routingRuntime = effectiveAutoRouting === undefined || autoRoutingEstimator === undefined
      ? undefined
      : options.routingRuntime ?? new RoutingRuntime({
        autoRouting: effectiveAutoRouting,
        estimator: autoRoutingEstimator,
      });
    // Each workflow decides for itself whether `gh` / `glab` are named (`repository_identity`), so a
    // called workflow neither inherits the parent's choice nor loses its own.
    const baseChildProcessEnv = omitRepositoryIdentityEnv(options.childProcessEnv);
    const repositoryIdentityEnv = options.repositoryIdentityEnv ?? {};
    const childProcessEnv = config.repositoryIdentity === true && Object.keys(repositoryIdentityEnv).length > 0
      ? { ...baseChildProcessEnv, ...repositoryIdentityEnv }
      : baseChildProcessEnv;
    this.options = {
      ...options,
      childProcessEnv,
      ...(resumePoint === undefined ? {} : { resumePoint }),
      ...(restartPoint === undefined ? {} : { restartPoint }),
      ...(restartStartStep === undefined ? {} : { startStep: restartStartStep }),
      rateLimitFallback: options.rateLimitFallback,
      structuredCaller: this.structuredCaller,
      structuredOutputNormalizers: options.structuredOutputNormalizers ?? createStructuredOutputNormalizerRegistry([]),
      autoRouting: effectiveAutoRouting,
      providerRouting: withWorkflowTargetContext(options.providerRouting, config.name),
      providerLadders: withWorkflowTargetContext(options.providerLadders, config.name),
      autoRoutingEstimator,
      autoRoutingEstimatorSource,
      routingRuntime,
      routingSensitiveValues,
      traceTaskMetadata,
    };
    this.projectCwd = this.options.projectCwd;
    this.cwd = cwd;
    this.task = task;
    this.loopDetector = new LoopDetector(this.config.loopDetection);
    this.cycleDetector = new CycleDetector(this.config.loopMonitors ?? []);
    const initialMaxSteps = this.options.maxStepsOverride ?? this.config.maxSteps;
    ensureRunDirsExist(runPaths);
    this.sharedRuntime = this.options.sharedRuntime ?? createSharedRuntime(
      this.options.resumePoint,
      initialMaxSteps,
    );
    this.sharedRuntime.machineCheckAttempts ??= new MachineCheckAttemptTracker();
    const machineCheckEvidence = this.sharedRuntime.machineCheckEvidence ??= [];
    restoreMachineCheckEvidenceHistory({
      runRoot: runPaths.runRootAbs,
      projectRoot: cwd,
      isChildWorkflow: (this.options.resumeStackPrefix?.length ?? 0) > 0,
      guidanceByDefinition: this.options.machineCheckGuidanceByDefinition,
    }, machineCheckEvidence);
    this.sharedRuntime.machineCheckAttempts.restoreArtifactSequences(
      machineCheckEvidence,
      readMachineCheckAttemptAllocations(runPaths.runRootAbs),
    );
    if (restartPoint !== undefined) {
      const sourceRunSlug = this.options.resumeSource?.sourceRunSlug;
      const restoredSourceResumePoint = sourceResumePoint ?? (sourceRunSlug === undefined
        ? undefined
        : readRunMetaBySlug(
          this.cwd,
          sourceRunSlug,
          undefined,
          this.options.runPathsDirectory,
        )?.resumePoint);
      if (restoredSourceResumePoint !== undefined) {
        resumeRecords = matchWorkflowResumeRecords(restoredSourceResumePoint, recordContext);
        resumeWorkflowMatches(restoredSourceResumePoint.stack[0]!, this.config);
      }
    }
    this.sharedRuntime.resumeInvocationSource ??= this.options.resumePoint;
    this.sharedRuntime.reportExecutions ??= new ReportExecutionStore(runPaths.reportsRootAbs);
    if (resumeRecords !== undefined) {
      this.sharedRuntime.resumeInvocationSource = resumeRecords.point;
      this.sharedRuntime.workflowCallInvocationEvidence = restoreWorkflowCallInvocationEvidence(resumeRecords.point);
      this.sharedRuntime.workflowStepParticipationIndex = restoreWorkflowStepParticipationIndex(resumeRecords.point);
      this.sharedRuntime.reportExecutions.restoreInheritedReports(resumeRecords.inheritedReports);
    }
    this.options.sharedRuntime = this.sharedRuntime;
    if (restartNavigator !== undefined) {
      if (this.sharedRuntime.restartNavigator !== undefined) {
        throw new Error('Workflow restart navigator is already initialized');
      }
      this.sharedRuntime.restartNavigator = restartNavigator;
    }
    this.sharedRuntime.dynamicParallelSelectionStore ??= new DynamicParallelSelectionStore(new Map());
    this.sharedRuntime.dynamicFacetSelectionStore ??= new DynamicFacetSelectionStore(new Map());
    this.sharedRuntime.workflowCallInvocationEvidence ??=
      restoreWorkflowCallInvocationEvidence(this.options.resumePoint);
    this.sharedRuntime.workflowStepParticipationIndex ??=
      restoreWorkflowStepParticipationIndex(this.options.resumePoint);
    this.sharedRuntime.reportGenerationIndex ??=
      new ReportGenerationIndex(
        this.options.resumePoint?.missing_report_generations,
        this.options.resumePoint?.report_input_recoveries,
      );
    if (
      this.sharedRuntime.resumeArtifactOccurrenceIndex === undefined
      && (this.options.resumeSource?.resumeMode === 'requeue' || this.options.resumeSource?.resumeMode === 'retry')
    ) {
      const manifest = readResumeReportSnapshotManifest(this.cwd, runPaths.slug, this.options.runPathsDirectory);
      const artifactSourceResumePoint = sourceResumePoint ?? (manifest === undefined
        ? undefined
        : readRunMetaBySlug(this.cwd, manifest.sourceRunSlug, undefined, this.options.runPathsDirectory)?.resumePoint);
      if (manifest !== undefined && artifactSourceResumePoint === undefined) {
        log.warn(
          `${this.options.resumeSource?.resumeMode === 'retry' ? 'Retry' : 'Requeue'} artifact occurrence restoration is unavailable because source run metadata or resume point is missing`,
          { sourceRunSlug: manifest.sourceRunSlug },
        );
      }
      this.sharedRuntime.resumeArtifactOccurrenceIndex = new ResumeArtifactOccurrenceIndex(
        manifest,
        artifactSourceResumePoint,
      );
    }
    restoreActiveResumePoint(
      this.sharedRuntime,
      this.options.resumePoint,
      this.options.initialIteration,
    );
    this.sharedRuntime.workflowCallInvocationEvidence.index.validateResumePoint(this.options.resumePoint);
    this.sharedRuntime.maxSteps ??= initialMaxSteps;
    this.maxSteps = this.sharedRuntime.maxSteps;
    this.resumeStackPrefix = this.options.resumeStackPrefix ?? [];
    this.runPaths = runPaths;
    // Local metadata keeps its historical project-relative path. Central
    // execution must expose the state-owned absolute path to engine services;
    // otherwise a service that resolves reportDir against cwd writes into the
    // project/worktree instead of the central run root.
    this.reportDir = options.runPathsDirectory === undefined
      ? this.runPaths.reportsRel
      : this.runPaths.reportsAbs;
    applyRuntimeEnvironment(this.cwd, this.config, 'init');
    try {
      validateWorkflowConfig(this.config, this.options);
    } catch (error) {
      throw translateWorkflowConfigError(this.config, error);
    }

    // Only bundle resolvers read already resolved definitions without invoking live calls.
    if (this.resumeStackPrefix.length === 0 && getAttachedWorkflowBundleNodeId(this.config) !== undefined) {
      this.sharedRuntime.workflowPromptTree ??= buildWorkflowPromptTree(
        this.config, this.options.workflowCallResolver, this.projectCwd, this.cwd,
      );
    }
    this.state = createInitialState(this.config, this.options);
    const currentStep = this.config.steps.find((step) => step.name === this.state.currentStep)!;
    const selectedRestartOccurrence = this.getSelectedRestartOccurrence(currentStep, this.resumeStackPrefix);
    const shouldRestoreResults = this.state.currentStep !== this.config.initialStep
      || this.options.resumePoint !== undefined
      || (selectedRestartOccurrence !== undefined
        && this.sharedRuntime.restartNavigator?.isSelectedCallAncestor(currentStep, this.resumeStackPrefix) === true);
    const sourceSlug = this.options.resumeSource?.sourceRunSlug;
    const sourcePaths = sourceSlug === undefined || this.resumeStackPrefix.length > 0 ? runPaths : buildRunPathsFromRunsDirectory(
      dirname(runPaths.runRootAbs), sourceSlug, this.options.runPathNamespace,
    );
    // An authored restart may reach a saved child later, even when the parent starts fresh.
    this.workflowResults = new WorkflowResultsStore(runPaths.contextAbs, this.config, this.state);
    const resultResumeFrame = this.options.resumePoint?.stack[this.resumeStackPrefix.length];
    this.workflowResults.initialize(
      sourcePaths.contextAbs,
      shouldRestoreResults,
      this.resumeStackPrefix.length === 0 && sourceSlug !== undefined && (shouldRestoreResults || restartPoint !== undefined),
      selectedRestartOccurrence
        ?? (resultResumeFrame?.step === this.state.currentStep ? resultResumeFrame.occurrence : undefined),
      { source: publicResumeInvocationSource ?? this.sharedRuntime.resumeInvocationSource, target: restartPoint ?? this.options.resumePoint },
    );
    this.resumeContinuation = new WorkflowResumeContinuation(
      this.config,
      this.options.resumePoint,
      this.sharedRuntime.resumeArtifactOccurrenceIndex,
    );
    this.syncStateDynamicParallelSelections();
    this.syncStateDynamicFacetSelections();
    this.inheritPreviousReviewReports();
    const services = createWorkflowEngineServices({
      workflowResults: this.workflowResults,
      config: this.config,
      state: this.state,
      task: this.task,
      projectCwd: this.projectCwd,
      getCwd: () => this.cwd,
      getReportDir: () => this.reportDir,
      getRunPaths: () => this.runPaths,
      getMaxSteps: () => this.maxSteps,
      options: this.options,
      structuredCaller: this.structuredCaller,
      sharedRuntime: this.sharedRuntime,
      resumeStackPrefix: this.resumeStackPrefix,
      getCurrentWorkflowStack: () => this.activeResumePoint?.stack,
      runPaths: this.runPaths,
      updateMaxSteps: (maxSteps) => {
        this.maxSteps = maxSteps;
        this.sharedRuntime.maxSteps = maxSteps;
      },
      claimStepOccurrence: (step, resumeStackPrefix) => (
        this.claimStepOccurrence(step, resumeStackPrefix)
      ),
      consumeWorkflowCallContinuation: (step, occurrence, resumeStackPrefix) => (
        this.resumeContinuation.consumeWorkflowCallFrame({
          step,
          occurrence,
          resumeStackPrefix,
        })
      ),
      setActiveResumePoint: this.setActiveResumePoint.bind(this),
      commitDynamicParallelSelection: this.commitDynamicParallelSelection.bind(this),
      commitDynamicFacetSelection: this.commitDynamicFacetSelection.bind(this),
      updatePersonaSession: this.updatePersonaSession.bind(this),
      onSessionDiscard: (sessionKey, sessionId) => this.#onSessionDiscard?.(sessionKey, sessionId),
      isSessionDiscarded: (sessionKey, sessionId) => this.#isSessionDiscarded?.(sessionKey, sessionId) === true,
      resolveNextStepFromDone: this.resolveNextStepFromDone.bind(this),
      resetCycleDetector: () => this.cycleDetector.reset(),
      emitEvent: (event, ...args) => this.emitEvent(event, ...args),
      createEngine: (
        nestedConfig, nestedCwd, nestedTask, nestedOptions, onChildSessionDiscard, isChildSessionDiscarded,
      ): WorkflowCallChildEngine => {
        const nestedEngine = new WorkflowEngine(nestedConfig, nestedCwd, nestedTask, nestedOptions);
        nestedEngine.#onSessionDiscard = onChildSessionDiscard;
        nestedEngine.#isSessionDiscarded = isChildSessionDiscarded;
        return {
          on: nestedEngine.on.bind(nestedEngine),
          runWithResult: () => getWorkflowRunExecutor(nestedEngine)(),
        };
      },
    });
    this.openCodeExternalDirectories = services.openCodeExternalDirectories;
    this.optionsBuilder = services.optionsBuilder;
    this.stepExecutor = services.stepExecutor;
    this.parallelRunner = services.parallelRunner;
    this.arpeggioRunner = services.arpeggioRunner;
    this.teamLeaderRunner = services.teamLeaderRunner;
    this.systemStepExecutor = services.systemStepExecutor;
    this.loopMonitorJudgeRunner = services.loopMonitorJudgeRunner;
    this.workflowCallRunner = services.workflowCallRunner;
    this.stepAbortSignalContext = services.stepAbortSignalContext;
    this.stepCoordinator = new WorkflowEngineStepCoordinator({
      persistResults: () => this.workflowResults.save(),
      beginReportExecution: (step) => {
        const resume = this.reportExecutionResumePending && this.options.resumePoint !== undefined;
        this.reportExecutionResumePending = false;
        const names = [...getReportFiles(step.outputContracts), ...(step.parallel === undefined ? [] : getAllParallelSubSteps(step.parallel).flatMap((child) => getReportFiles(child.outputContracts)))];
        if (names.length === 0 && step.kind !== 'workflow_call' && step.parallel === undefined) return undefined;
        return this.sharedRuntime.reportExecutions!.begin(
          buildWorkflowStepParticipationIdentity(getWorkflowReference(this.config), step.name, this.resumeStackPrefix),
          step.name, this.runPaths.reportsAbs, names, resume,
        );
      },
      finishReportExecution: (...args) => this.sharedRuntime.reportExecutions!.finish(...args),
      config: this.config,
      state: this.state,
      task: this.task,
      getMaxSteps: () => this.maxSteps,
      getOptions: () => this.options,
      optionsBuilder: this.optionsBuilder,
      stepAbortSignalContext: this.stepAbortSignalContext,
      stepExecutor: this.stepExecutor,
      parallelRunner: this.parallelRunner,
      arpeggioRunner: this.arpeggioRunner,
      teamLeaderRunner: this.teamLeaderRunner,
      systemStepExecutor: this.systemStepExecutor,
      loopMonitorJudgeRunner: this.loopMonitorJudgeRunner,
      workflowCallRunner: this.workflowCallRunner,
      updatePersonaSession: this.updatePersonaSession.bind(this),
      emitReport: (step, filePath, fileName, context) => this.emit(
        'step:report',
        step,
        filePath,
        fileName,
        context,
      ),
      recordParticipation: (step, reportNames, parallelParentStepName) => {
        this.sharedRuntime.workflowStepParticipationIndex!.record(
          this.config,
          step.name,
          this.resumeStackPrefix,
          reportNames,
          parallelParentStepName,
        );
      },
    });
    workflowRunExecutors.set(this, async () => {
      return this.runWithSystemCleanup(
        () => runWithWorkflowSpan(
        this.buildWorkflowSpanParams('full'),
        () => runWorkflowToCompletion({
          state: this.state,
          options: this.options,
          getWorkflowName: () => this.config.name,
          getWorkflowSteps: () => this.config.steps,
          getTask: () => this.task,
          getCurrentWorkflowStack: () => this.activeResumePoint?.stack,
          getCwd: () => this.cwd,
          machineCheckAttempts: this.sharedRuntime.machineCheckAttempts,
          getMachineCheckRetryEntry: () => this.machineCheckRetryEntry,
          setMachineCheckRetryEntry: (entry) => { this.machineCheckRetryEntry = entry; },
          getMaxSteps: () => this.maxSteps,
          getReportDir: () => this.runPaths.reportsAbs,
          abortRequested: () => this.abortRequested,
          getStep: this.stepCoordinator.getStep.bind(this.stepCoordinator),
          beginStepDeadline: this.stepCoordinator.beginStepDeadline.bind(this.stepCoordinator),
          refreshStepDeadline: this.stepCoordinator.refreshStepDeadline.bind(this.stepCoordinator),
          disposeStepDeadline: this.stepCoordinator.disposeStepDeadline.bind(this.stepCoordinator),
          disposeAllStepDeadlines: this.stepCoordinator.disposeAllStepDeadlines.bind(this.stepCoordinator),
          stepAbortSignalContext: this.stepAbortSignalContext,
          applyRuntimeEnvironment: (stage) => applyRuntimeEnvironment(this.cwd, this.config, stage),
          loopDetectorCheck: (stepName) => {
            const result = this.loopDetector.check(stepName);
            return {
              shouldWarn: result.shouldWarn ?? false,
              shouldAbort: result.shouldAbort ?? false,
              count: result.count,
              isLoop: result.isLoop,
            };
          },
          cycleDetectorRecordAndCheck: (stepName, nextStep) => this.cycleDetector.recordAndCheck(stepName, nextStep),
          resolveDoneTransition: this.stepCoordinator.resolveTransitionFromDone.bind(this.stepCoordinator),
          runLoopMonitorJudge: this.stepCoordinator.runLoopMonitorJudge.bind(this.stepCoordinator),
          runStep: this.stepCoordinator.runStep.bind(this.stepCoordinator),
          runQualityGates,
          persistPreviousResponseSnapshot: this.stepExecutor.persistPreviousResponseSnapshot.bind(this.stepExecutor),
          prepareInstruction: this.stepCoordinator.prepareInstruction.bind(this.stepCoordinator),
          buildPhase1Instruction: this.stepCoordinator.buildPhase1Instruction.bind(this.stepCoordinator),
          prepareNormalStepExecution: this.stepCoordinator.prepareNormalStepExecution.bind(this.stepCoordinator),
          resolveStepProviderModel: (step, runtime) => this.optionsBuilder.resolveStepProviderModel(step, runtime),
          resolveStepProviderModelBeforeAutoRouting: (step, runtime) => this.optionsBuilder.resolveStepProviderModelBeforeAutoRouting(step, runtime),
          buildWorkflowMeta: (step, runtime) => this.optionsBuilder.buildWorkflowMeta(step, runtime),
          resolveRuntimeForStep: this.stepCoordinator.resolveRuntimeForStep.bind(this.stepCoordinator),
          claimStepOccurrence: (step) => (
            this.claimRunLoopStepOccurrence(step)
          ),
          setActiveStep: this.activateStep.bind(this),
          cancelPendingStepActivation: () => this.workflowCallRunner.cancelPendingInvocation(),
          addUserInput: this.addUserInput.bind(this),
          emit: (event, ...args) => this.emitEvent(event, ...args),
          updateMaxSteps: (maxSteps) => {
            this.maxSteps = maxSteps;
            this.sharedRuntime.maxSteps = maxSteps;
          },
        }),
        (result) => ({
          status: result.state.status,
          abortKind: result.abort?.kind,
          abortReason: result.abort?.reason,
          failure: result.abort?.failure,
          iterations: result.state.iteration,
        }),
        (error) => this.buildWorkflowErrorSpanOutcome(error),
      ),
        () => true,
      );
    });

    log.debug('WorkflowEngine initialized', {
      workflow: config.name,
      steps: config.steps.map((step) => step.name),
      initialStep: config.initialStep,
      maxSteps: config.maxSteps,
      effectiveMaxSteps: this.maxSteps,
    });
  }

  getState(): WorkflowState {
    return snapshotWorkflowState(this.state);
  }

  private getSelectedRestartOccurrence(
    step: WorkflowStep,
    resumeStackPrefix: readonly WorkflowResumePointEntry[],
  ): number | undefined {
    return isWorkflowCallStep(step)
      && this.sharedRuntime.restartNavigator?.isSelectedCallPath(step, resumeStackPrefix) === true
      ? this.sharedRuntime.workflowCallInvocationEvidence!.index.getSelectedRestartCallInstance(
          this.sharedRuntime.resumeInvocationSource,
          this.config,
          step.name,
          resumeStackPrefix,
        )
      : undefined;
  }

  private claimStepOccurrence(
    step: WorkflowStep,
    resumeStackPrefix: readonly WorkflowResumePointEntry[],
  ): number {
    const selectedRestartOccurrence = this.getSelectedRestartOccurrence(step, resumeStackPrefix);
    return this.resumeContinuation.claimStepOccurrence({
      step,
      resumeStackPrefix,
      state: this.state,
      ...(selectedRestartOccurrence === undefined ? {} : { selectedRestartOccurrence }),
      ...(isWorkflowCallStep(step)
        ? {
            isOccurrenceNamespaceReserved: (occurrence: number) => (
              this.workflowCallRunner.isArtifactNamespaceReserved(
                step,
                occurrence,
                resumeStackPrefix,
              )
            ),
          }
        : {}),
    });
  }

  private claimRunLoopStepOccurrence(step: WorkflowStep): number {
    if (this.reservedNextWorkflowCall?.step === step.name) {
      const occurrence = this.reservedNextWorkflowCall.occurrence;
      this.reservedNextWorkflowCall = undefined;
      return occurrence;
    }
    return this.claimStepOccurrence(step, this.resumeStackPrefix);
  }

  private emitEvent(event: string, ...args: unknown[]): void {
    if (event === 'workflow:complete' || event === 'workflow:abort') {
      this.emit(event, snapshotWorkflowState(this.state), ...args.slice(1));
      return;
    }
    this.emit(event, ...args);
  }

  private rebindResumeInvocationsForReportDiscovery(): void {
    const rebinds = this.sharedRuntime.workflowCallInvocationEvidence!.index.rebindResumeInvocationsForReportDiscovery(
      this.sharedRuntime.resumeInvocationSource,
      this.config,
      this.resumeStackPrefix,
      (step) => this.options.workflowCallResolver?.({
        parentWorkflow: this.config,
        step,
        projectCwd: this.projectCwd,
        lookupCwd: this.cwd,
      }) ?? null,
    );
    for (const rebind of rebinds) {
      this.sharedRuntime.reportExecutions?.rebindInheritedInvocation(rebind.from, rebind.to, rebind.previousCallInstance, rebind.callInstance);
      this.sharedRuntime.workflowStepParticipationIndex!.rebindInvocation(
        rebind.from,
        rebind.to,
        rebind.previousCallInstance,
        rebind.callInstance,
      );
    }
  }

  private inheritPreviousReviewReports(): void {
    const resumeSource = this.options.resumeSource;
    const currentStep = this.config.steps.find((step) => step.name === this.state.currentStep);
    if (!resumeSource || !currentStep || currentStep.name !== FIX_STEP_NAME || !this.isResumeTarget(currentStep)) {
      return;
    }
    this.rebindResumeInvocationsForReportDiscovery();
    const reportNameResult = resolveInheritedReviewReportNamesWithDiagnostics(createReviewReportDiscoveryContext({
      reportExecutions: this.sharedRuntime.reportExecutions,
      step: currentStep,
      workflow: this.config,
      workflowCallResolver: this.options.workflowCallResolver,
      projectCwd: this.projectCwd,
      lookupCwd: this.cwd,
      resumeStackPrefix: this.resumeStackPrefix,
      stepOutputNames: new Set(this.state.stepOutputs.keys()),
      restoredStepIterationNames: this.state.restoredStepIterationNames,
      workflowCallInvocations: snapshotWorkflowCallInvocationEvidence(
        this.sharedRuntime.workflowCallInvocationEvidence!,
      ),
      workflowStepParticipations: this.sharedRuntime.workflowStepParticipationIndex!.snapshot(),
      dynamicParallelSelections: this.sharedRuntime.dynamicParallelSelectionStore!.snapshot(),
    }));
    const fatalFailure = reportNameResult.failures.find((failure) => failure.kind === 'fatal');
    if (fatalFailure !== undefined) {
      throw new Error(`Invalid review report discovery state: ${fatalFailure.reason}`);
    }
    const recoverableFailures = reportNameResult.failures.map((failure) => failure.reason);
    const inheritanceOptions = {
      cwd: this.cwd,
      sourceRunSlug: resumeSource.sourceRunSlug,
      currentRunSlug: this.runPaths.slug,
      targetReportDirectory: this.runPaths.reportsAbs,
      reviewReportNames: reportNameResult.reportNames,
      discoveryFailures: recoverableFailures,
      ...(this.options.runPathsDirectory === undefined ? {} : { runsDirectory: this.options.runPathsDirectory }),
    };
    try {
      const result = inheritReviewReports(inheritanceOptions);
      try {
        writeReviewReportInheritanceDiagnostic(inheritanceOptions, result);
      } catch (error) {
        log.warn('Failed to write review report inheritance diagnostic', { error: getErrorMessage(error), result });
      }
      if (result.fallbackUsed) {
        log.warn('Review report inheritance completed with fallback', result);
      } else {
        log.info('Review report inheritance completed', result);
      }
    } catch (error) {
      const diagnosticOptions = {
        cwd: this.cwd,
        sourceRunSlug: resumeSource.sourceRunSlug,
        currentRunSlug: this.runPaths.slug,
        targetReportDirectory: this.runPaths.reportsAbs,
        reviewReportNames: [],
        ...(this.options.runPathsDirectory === undefined ? {} : { runsDirectory: this.options.runPathsDirectory }),
      };
      const result = {
        ...(resumeSource.sourceRunSlug ? { sourceRunSlug: resumeSource.sourceRunSlug } : {}),
        targetReportDirectory: this.runPaths.reportsAbs,
        status: 'unavailable' as const,
        fallbackUsed: true,
        copied: [],
        skipped: [{ reportName: '*', reason: `resolution_failed:${getErrorMessage(error)}` }],
      };
      try {
        writeReviewReportInheritanceDiagnostic(diagnosticOptions, result);
      } catch (diagnosticError) {
        log.warn('Failed to write review report inheritance diagnostic', {
          error: getErrorMessage(diagnosticError),
          result,
        });
      }
      log.warn('Review report inheritance completed with fallback', result);
    }
  }

  private isResumeTarget(step: WorkflowStep): boolean {
    if (this.options.startStep === step.name) {
      return true;
    }
    const resumePoint = this.options.resumePoint;
    const entry = resumePoint?.stack[this.resumeStackPrefix.length];
    return entry !== undefined
      && entry.step === step.name
      && resumeWorkflowMatches(entry, this.config);
  }

  private buildResumePoint(
    step: WorkflowStep,
    iteration: number,
    occurrence: number,
    resumeStackPrefix: readonly WorkflowResumePointEntry[],
  ): WorkflowResumePoint {
    const workflowCallInstance = isWorkflowCallStep(step)
      ? this.sharedRuntime.workflowCallInvocationEvidence!.index.get(
          this.config,
          step.name,
          resumeStackPrefix,
        )?.call_instance
      : undefined;
    const workflowCallInvocations = serializeWorkflowCallInvocationEvidence(
      this.sharedRuntime.workflowCallInvocationEvidence!,
    );
    const workflowStepParticipations =
      this.sharedRuntime.workflowStepParticipationIndex!.serialized();
    return {
      version: 2,
      stack: [
        ...resumeStackPrefix,
        buildWorkflowResumePointEntry(
          this.config,
          step.name,
          getWorkflowResumeFrameKind(step),
          occurrence,
          this.state.stepIterations,
          workflowCallInstance,
        ),
      ],
      iteration,
      elapsed_ms: Date.now() - this.sharedRuntime.startedAtMs,
      workflow_call_invocations: workflowCallInvocations,
      workflow_step_participations: workflowStepParticipations,
      missing_report_generations: this.sharedRuntime.reportGenerationIndex!.serialized(),
      report_input_recoveries: this.sharedRuntime.reportGenerationIndex!.serializedInputRecoveries(),
    };
  }

  private setActiveResumePoint(
    step: WorkflowStep,
    iteration: number,
    occurrence: number,
    resumeStackPrefix: readonly WorkflowResumePointEntry[],
  ): void {
    this.syncStateDynamicParallelSelections();
    const activeResumePoint = this.buildResumePoint(
      step,
      iteration,
      occurrence,
      resumeStackPrefix,
    );
    this.activeResumePoint = activeResumePoint;
    this.sharedRuntime.activeResumePoint = activeResumePoint;
  }

  private activateStep(
    step: WorkflowStep,
    iteration: number,
    occurrence: number,
    preparingNextStep = false,
  ): WorkflowCallExecutionToken | undefined {
    if (!preparingNextStep) this.workflowResults.startStep(step.name, occurrence);
    if (isWorkflowCallStep(step)) {
      if (preparingNextStep && this.sharedRuntime.resumeArtifactOccurrenceIndex !== undefined) {
        occurrence = this.claimStepOccurrence(step, this.resumeStackPrefix);
        this.reservedNextWorkflowCall = { step: step.name, occurrence };
      }
      return this.workflowCallRunner.activateInvocation(
        step,
        iteration,
        occurrence,
        this.resumeStackPrefix,
      );
    }
    this.rebindResumeInvocationsForReportDiscovery();
    this.workflowCallRunner.cancelPendingInvocation();
    if (step.parallel !== undefined && !isDynamicParallelSubSteps(step.parallel)) {
      this.sharedRuntime.workflowCallInvocationEvidence!.index.clearPreviousParallelChildInvocations(
        this.config,
        step.name,
        getAllParallelSubSteps(step.parallel).filter(isWorkflowCallStep).map((child) => child.name),
        this.resumeStackPrefix,
        occurrence,
      );
    }
    this.setActiveResumePoint(step, iteration, occurrence, this.resumeStackPrefix);
    return undefined;
  }

  private async commitDynamicParallelSelection(
    identity: string,
    selection: import('../../models/types.js').DynamicParallelSelectionSnapshot,
  ): Promise<void> {
    const selections = await this.sharedRuntime.dynamicParallelSelectionStore!.commit(identity, selection);
    this.sharedRuntime.workflowStepParticipationIndex!.clearParallelParticipants(
      this.config,
      selection.step_name,
      this.resumeStackPrefix,
    );
    this.syncStateDynamicParallelSelections(selections);
  }

  private async commitDynamicFacetSelection(
    identity: string,
    selection: import('../../models/types.js').DynamicFacetSelectionSnapshot,
  ): Promise<void> {
    const selections = await this.sharedRuntime.dynamicFacetSelectionStore!.commit(identity, selection);
    this.syncStateDynamicFacetSelections(selections);
  }

  private syncStateDynamicFacetSelections(
    selections = this.sharedRuntime.dynamicFacetSelectionStore!.snapshot(),
  ): void {
    this.state.dynamicFacetSelections.clear();
    for (const [identity, selection] of selections) {
      this.state.dynamicFacetSelections.set(identity, selection);
    }
  }

  getResumePoint(): WorkflowResumePoint | undefined {
    const activeResumePoint = this.sharedRuntime.activeResumePoint;
    const activeEntry = activeResumePoint?.stack[this.resumeStackPrefix.length];
    if (activeResumePoint === undefined || activeEntry === undefined) {
      return activeResumePoint;
    }
    if (activeResumePoint.stack.length > this.resumeStackPrefix.length + 1) {
      return activeResumePoint;
    }
    const stack = [...activeResumePoint.stack];
    const activeStep = this.config.steps.find((step) => step.name === activeEntry.step);
    const workflowCallInstance = activeStep !== undefined && isWorkflowCallStep(activeStep)
      ? this.sharedRuntime.workflowCallInvocationEvidence!.index.get(
          this.config,
          activeStep.name,
          this.resumeStackPrefix,
        )?.call_instance
      : undefined;
    stack[this.resumeStackPrefix.length] = buildWorkflowResumePointEntry(
      this.config,
      activeEntry.step,
      activeEntry.kind,
      activeEntry.occurrence,
      this.state.stepIterations,
      workflowCallInstance,
    );
    const workflowCallInvocations = serializeWorkflowCallInvocationEvidence(
      this.sharedRuntime.workflowCallInvocationEvidence!,
    );
    const workflowStepParticipations =
      this.sharedRuntime.workflowStepParticipationIndex!.serialized();
    const refreshedResumePoint = {
      ...activeResumePoint,
      stack,
      workflow_call_invocations: workflowCallInvocations,
      workflow_step_participations: workflowStepParticipations,
      missing_report_generations: this.sharedRuntime.reportGenerationIndex!.serialized(),
      report_input_recoveries: this.sharedRuntime.reportGenerationIndex!.serializedInputRecoveries(),
    };
    this.activeResumePoint = refreshedResumePoint;
    this.sharedRuntime.activeResumePoint = refreshedResumePoint;
    return cloneWorkflowResumePoint(refreshedResumePoint);
  }

  private syncStateDynamicParallelSelections(
    selections = this.sharedRuntime.dynamicParallelSelectionStore!.snapshot(),
  ): void {
    this.state.dynamicParallelSelections.clear();
    for (const [identity, selection] of selections) {
      this.state.dynamicParallelSelections.set(identity, selection);
    }
  }

  buildResumePointForStepName(stepName: string): WorkflowResumePoint | undefined {
    const step = this.config.steps.find((candidate) => candidate.name === stepName);
    if (step === undefined) {
      return undefined;
    }
    const nextOccurrence = (this.state.stepIterations.get(stepName) ?? 0) + 1;
    return this.buildResumePoint(
      step,
      this.state.iteration,
      nextOccurrence,
      this.resumeStackPrefix,
    );
  }

  addUserInput(input: string): void {
    addUserInputToState(this.state, input);
  }

  updateCwd(newCwd: string): void { this.cwd = newCwd; }
  getCwd(): string { return this.cwd; }
  getProjectCwd(): string { return this.projectCwd; }

  abort(): void {
    if (this.abortRequested) return;
    this.abortRequested = true;
    this.systemStepExecutor.cancel();
    log.info('Abort requested');
  }

  isAbortRequested(): boolean { return this.abortRequested; }

  private updatePersonaSession(persona: string, sessionId: string | undefined): void {
    const previousSessionId = this.state.personaSessions.get(persona);
    if (sessionId === previousSessionId) return;

    if (sessionId === undefined) {
      this.state.personaSessions.delete(persona);
    } else {
      this.state.personaSessions.set(persona, sessionId);
    }

    if (this.options.onSessionUpdate && sessionId !== previousSessionId) {
      this.options.onSessionUpdate(persona, sessionId);
    }
  }

  private resolveNextStepFromDone(step: WorkflowStep, response: AgentResponse): string {
    return this.stepCoordinator.resolveNextStepFromDone(step, response);
  }

  private finalizeSystemStepResources(): void {
    this.systemStepExecutor.cleanup();
  }

  private buildWorkflowSpanParams(runMode: WorkflowSpanParams['runMode']): WorkflowSpanParams {
    return {
      enabled: this.options.observability?.enabled === true,
      runId: this.options.observabilityRunId,
      workflowName: this.config.name,
      initialStep: this.config.initialStep,
      stepCount: this.config.steps.length,
      maxSteps: this.maxSteps,
      runMode,
      resumeDepth: this.resumeStackPrefix.length,
      sanitizeText: this.options.sanitizeObservabilityText,
      traceTaskMetadata: this.options.traceTaskMetadata,
    };
  }

  private buildWorkflowErrorSpanOutcome(error: unknown): WorkflowSpanOutcome {
    const interruptReason = this.abortRequested
      ? 'Workflow interrupted by user (SIGINT)'
      : this.options.abortSignal?.aborted === true
        ? 'Workflow interrupted by external AbortSignal'
        : undefined;
    const kind: WorkflowAbortKind = interruptReason === undefined ? 'runtime_error' : 'interrupt';
    const errorMessage = getErrorMessage(error);
    const reason = interruptReason ?? ERROR_MESSAGES.STEP_EXECUTION_FAILED(errorMessage);
    const failure = createRunFailure({
      kind,
      step: this.state.currentStep,
      reason,
      error: interruptReason ?? errorMessage,
    });
    return {
      status: 'error',
      abortKind: kind,
      abortReason: failure.reason,
      failure,
      iterations: this.state.iteration,
    };
  }

  private async runWithSystemCleanup<T>(
    execute: () => Promise<T>,
    shouldCleanup: (result: T | undefined, error: unknown | undefined) => boolean,
  ): Promise<T> {
    let result: T | undefined;
    let error: unknown | undefined;

    try {
      result = await execute();
      return result;
    } catch (caughtError) {
      error = caughtError;
      throw caughtError;
    } finally {
      if (shouldCleanup(result, error)) {
        this.finalizeSystemStepResources();
      }
    }
  }

  private async recordLiveInterventionTerminal(
    status: 'completed' | 'failed',
  ): Promise<void> {
    const liveIntervention = this.options.liveIntervention;
    if (liveIntervention === undefined) {
      return;
    }
    let unconsumedCount: number;
    try {
      unconsumedCount = await liveIntervention.recordTerminal(status);
    } catch (error) {
      log.warn('Failed to record live intervention terminal state', {
        error: getErrorMessage(error),
      });
      return;
    }
    if (unconsumedCount > 0) {
      try {
        this.options.onLiveInterventionWarning?.(unconsumedCount);
      } catch (error) {
        log.warn('Failed to report unconsumed live intervention warning', {
          error: getErrorMessage(error),
        });
      }
    }
  }

  async run(): Promise<WorkflowState & { returnValue?: string }> {
    let result: WorkflowRunResult;
    try {
      result = await getWorkflowRunExecutor(this)();
    } catch (error) {
      await this.recordLiveInterventionTerminal('failed');
      throw error;
    }
    await this.recordLiveInterventionTerminal(
      result.state.status === 'completed' ? 'completed' : 'failed',
    );
    return {
      ...snapshotWorkflowState(result.state),
      ...(result.returnValue !== undefined ? { returnValue: result.returnValue } : {}),
    };
  }

  async runSingleIteration(): Promise<{
    response: AgentResponse;
    nextStep: string;
    isComplete: boolean;
    returnValue?: string;
    loopDetected?: boolean;
    abort?: WorkflowAbortResult;
  }> {
    return this.runWithSystemCleanup(
      () => runWithWorkflowSpan(
        this.buildWorkflowSpanParams('single_iteration'),
        () => runSingleWorkflowIteration({
          state: this.state,
          options: this.options,
          getWorkflowName: () => this.config.name,
          getWorkflowSteps: () => this.config.steps,
          getTask: () => this.task,
          getCurrentWorkflowStack: () => this.activeResumePoint?.stack,
          getCwd: () => this.cwd,
          machineCheckAttempts: this.sharedRuntime.machineCheckAttempts,
          getMachineCheckRetryEntry: () => this.machineCheckRetryEntry,
          setMachineCheckRetryEntry: (entry) => { this.machineCheckRetryEntry = entry; },
          getMaxSteps: () => this.maxSteps,
          getReportDir: () => this.runPaths.reportsAbs,
          abortRequested: () => this.abortRequested,
          getStep: this.stepCoordinator.getStep.bind(this.stepCoordinator),
          beginStepDeadline: this.stepCoordinator.beginStepDeadline.bind(this.stepCoordinator),
          refreshStepDeadline: this.stepCoordinator.refreshStepDeadline.bind(this.stepCoordinator),
          disposeStepDeadline: this.stepCoordinator.disposeStepDeadline.bind(this.stepCoordinator),
          disposeAllStepDeadlines: this.stepCoordinator.disposeAllStepDeadlines.bind(this.stepCoordinator),
          stepAbortSignalContext: this.stepAbortSignalContext,
          applyRuntimeEnvironment: (stage) => applyRuntimeEnvironment(this.cwd, this.config, stage),
          loopDetectorCheck: (stepName) => {
            const loopResult = this.loopDetector.check(stepName);
            return {
              shouldWarn: loopResult.shouldWarn ?? false,
              shouldAbort: loopResult.shouldAbort ?? false,
              count: loopResult.count,
              isLoop: loopResult.isLoop,
            };
          },
          cycleDetectorRecordAndCheck: (stepName, nextStep) => this.cycleDetector.recordAndCheck(stepName, nextStep),
          resolveDoneTransition: this.stepCoordinator.resolveTransitionFromDone.bind(this.stepCoordinator),
          runLoopMonitorJudge: this.stepCoordinator.runLoopMonitorJudge.bind(this.stepCoordinator),
          runStep: this.stepCoordinator.runStep.bind(this.stepCoordinator),
          runQualityGates,
          persistPreviousResponseSnapshot: this.stepExecutor.persistPreviousResponseSnapshot.bind(this.stepExecutor),
          prepareInstruction: this.stepCoordinator.prepareInstruction.bind(this.stepCoordinator),
          buildPhase1Instruction: this.stepCoordinator.buildPhase1Instruction.bind(this.stepCoordinator),
          prepareNormalStepExecution: this.stepCoordinator.prepareNormalStepExecution.bind(this.stepCoordinator),
          resolveStepProviderModel: (step, runtime) => this.optionsBuilder.resolveStepProviderModel(step, runtime),
          resolveStepProviderModelBeforeAutoRouting: (step, runtime) => this.optionsBuilder.resolveStepProviderModelBeforeAutoRouting(step, runtime),
          buildWorkflowMeta: (step, runtime) => this.optionsBuilder.buildWorkflowMeta(step, runtime),
          resolveRuntimeForStep: this.stepCoordinator.resolveRuntimeForStep.bind(this.stepCoordinator),
          claimStepOccurrence: (step) => (
            this.claimRunLoopStepOccurrence(step)
          ),
          setActiveStep: this.activateStep.bind(this),
          cancelPendingStepActivation: () => this.workflowCallRunner.cancelPendingInvocation(),
          addUserInput: this.addUserInput.bind(this),
          emit: (event, ...args) => this.emitEvent(event, ...args),
          updateMaxSteps: () => {},
        }),
        (result) => ({
          status: result.isComplete ? this.state.status : 'running',
          abortKind: result.abort?.kind,
          abortReason: result.abort?.reason,
          failure: result.abort?.failure,
          nextStep: result.nextStep,
          iterations: this.state.iteration,
        }),
        (error) => this.buildWorkflowErrorSpanOutcome(error),
      ),
      (result, error) => error !== undefined || result?.isComplete === true || this.state.status !== 'running',
    );
  }
}

function restoreActiveResumePoint(
  sharedRuntime: WorkflowSharedRuntimeState,
  resumePoint: WorkflowResumePoint | undefined,
  initialIteration: number | undefined,
): void {
  if (resumePoint === undefined) {
    return;
  }

  const restored = cloneWorkflowResumePoint(resumePoint);
  const current = sharedRuntime.activeResumePoint === undefined
    ? undefined
    : cloneWorkflowResumePoint(sharedRuntime.activeResumePoint);
  restored.iteration = Math.max(
    restored.iteration,
    initialIteration ?? restored.iteration,
    current?.iteration ?? restored.iteration,
  );
  restored.elapsed_ms = Math.max(restored.elapsed_ms, current?.elapsed_ms ?? restored.elapsed_ms);

  if (current !== undefined) {
    restored.workflow_call_invocations = current.workflow_call_invocations;
    restored.workflow_step_participations = current.workflow_step_participations;
    restored.missing_report_generations = current.missing_report_generations;
    restored.report_input_recoveries = current.report_input_recoveries;
  }

  sharedRuntime.activeResumePoint = restored;
}
