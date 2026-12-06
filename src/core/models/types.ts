/**
 * Core type definitions for TAKT orchestration system
 *
 * This file re-exports all types from categorized sub-modules.
 * Consumers import from './types.js' — no path changes needed.
 */

// Status and classification types
export type {
  AgentType,
  Status,
  RuleMatchMethod,
  PermissionMode,
} from './status.js';

// Agent response
export type {
  AgentErrorKind,
  AgentResponse,
  ProviderUsageSnapshot,
  RateLimitInfo,
} from './response.js';

// Session state (authoritative definition with createSessionState)
export type {
  SessionState,
} from './session.js';

// Part decomposition
export type {
  PartDefinition,
  PartResult,
  TeamLeaderConfig,
} from './part.js';

export type {
  MachineCheckStatus,
  MachineCheckEnforcement,
  MachineCheckOnExhausted,
  MachineCheckReference,
  MachineCheckExecutor,
  MachineCheckApplicability,
  MachineCheckDefinition,
  ResolvedMachineCheck,
  MachineCheckFinding,
  MachineCheckEvidence,
} from './machine-check-types.js';
export {
  MACHINE_CHECK_STATUSES,
  DEFAULT_MACHINE_CHECK_MAX_ATTEMPTS,
  DEFAULT_MACHINE_CHECK_ON_EXHAUSTED,
} from './machine-check-types.js';

// Workflow configuration and runtime state
export type {
  WorkflowRule,
  WorkflowWideRule,
  WorkflowMaxSteps,
  WorkflowStructuredOutput,
  WorkflowPrListWhere,
  WorkflowSystemInput,
  WorkflowEffect,
  WorkflowEnqueueBaseBranchConfig,
  WorkflowEnqueueIssueConfig,
  WorkflowEnqueueWorktreeConfig,
  WorkflowTemplateReference,
  WorkflowEffectScalarReference,
  OutputContractItem,
  OutputContractEntry,
  CommandQualityGate,
  QualityGate,
  McpServerConfig,
  CodexProviderOptions,
  CodexPermissionControl,
  RuntimePreparePreset,
  RuntimePrepareEntry,
  WorkflowRuntimeConfig,
  WorkflowStepKind,
  WorkflowResumeFrameKind,
  WorkflowSessionMode,
  WorkflowPromotionEntry,
  WorkflowParamType,
  WorkflowParamFacetKind,
  WorkflowCallArgValue,
  WorkflowCallVariableValue,
  WorkflowSubworkflowParamConfig,
  WorkflowSubworkflowConfig,
  WorkflowResumePointEntry,
  WorkflowRestartPointEntry,
  WorkflowRestartPoint,
  WorkflowResumePoint,
  WorkflowCallInvocationRecord,
  WorkflowStepParticipationRecord,
  StepProviderOptions,
  OpenCodeGuardOptions,
  OpenCodeGuardProfile,
  AgentWorkflowStep,
  NormalAgentWorkflowStep,
  NormalOrTeamLeaderWorkflowStep,
  ParallelWorkflowStep,
  DynamicParallelFixedSubStep,
  DynamicParallelPoolSubStep,
  DynamicParallelSubSteps,
  DynamicParallelSelectionMode,
  DynamicParallelSelectionSnapshot,
  ParallelSubSteps,
  ArpeggioWorkflowStep,
  TeamLeaderWorkflowStep,
  SystemWorkflowStep,
  WorkflowCallStep,
  WorkflowStep,
  ArpeggioStepConfig,
  ArpeggioMergeStepConfig,
  LoopDetectionConfig,
  LoopMonitorConfig,
  LoopMonitorJudge,
  LoopMonitorRule,
  RateLimitFallbackConfig,
  RateLimitFallbackProvider,
  FallbackContext,
  FallbackOperationStage,
  FallbackOperationOrigin,
  RateLimitFallbackState,
  WorkflowConfig,
  WorkflowState,
  ResolvedFacetPool,
  ResolvedFacetPoolCandidate,
  ResolvedFacetContent,
  DynamicFacetsConfig,
  SelectorGuidance,
  DynamicFacetSelectionSnapshot,
  CompletionRetryConfig,
} from './workflow-types.js';

export {
  MAX_COMPLETION_RETRY,
} from './workflow-types.js';

export type {
  CompanionSelection,
  CompanionReviewMode,
  CompanionFixPolicy,
  ResolvedCompanionDefinition,
  CompanionFindingSeverity,
  CompanionFinding,
  CompanionWorkflowState,
} from './companion-types.js';

export {
  WORKFLOW_SESSION_MODES,
  OPENCODE_GUARD_PROFILES,
  getAllParallelSubSteps,
  isDynamicParallelSubSteps,
  isNormalAgentWorkflowStep,
  isNormalOrTeamLeaderWorkflowStep,
} from './workflow-types.js';


// Provider permission profiles
export type {
  ProviderProfileName,
  ProviderPermissionProfile,
  ProviderPermissionProfiles,
} from './provider-profiles.js';

// Configuration types (global and project)
export type {
  PersonaProviderEntry,
  RoutingTier,
  AutoRoutingStrategy,
  AutoRoutingCandidate,
  AutoRoutingConfig,
  ProviderRoutingConfig,
  ProviderRoutingEntry,
  CustomAgentConfig,
  LoggingConfig,
  TelemetryConfig,
  ObservabilityConfig,
  ResolvedObservabilityConfig,
  Language,
  PipelineConfig,
  FormalSpecMode,
  FormalSpecConfig,
  FormalSpecSetting,
  AssistantConfig,
  GlobalAssistantConfig,
  ProjectConfig,
} from './config-types.js';
