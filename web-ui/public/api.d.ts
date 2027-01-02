import type { SummaryPresentation } from './summary-media.js';
import type {
  AcceptanceResult, AgentLog, CommandReceipt, DashboardState, DirectorCommand, DirectorOperationResult, HistoryCursor, LogSubject, OperationReceipt, SavedGoalDetails, WorkerListing, WorkerWorkflow,
} from '../../src/features/web-ui/director-api.js';

import type { SettingsChatReply, SettingsChatRequest, SettingsFieldCatalogEntry, SettingsYamlEditorSnapshot, SettingsYamlFile, SettingsYamlSnapshot } from '../../src/core/models/settings-yaml.js';
import type { ResolvedWorkflowDraftStep, WorkflowCallPreview, WorkflowCallPreviewRequest } from '../../src/features/web-ui/workflow-draft-step.js';

export type { SettingsFieldCatalogEntry, SettingsYamlEditorSnapshot, SettingsYamlFile };

export function getSession(signal?: AbortSignal): Promise<unknown>;
export type WorkflowEditorScope = { scope: 'global' } | { scope: 'project'; project: string } | { scope: 'builtin' };
export type EditableWorkflow = ProjectYamlSnapshot & { readonly file: string };
export function listEditableWorkflows(scope: WorkflowEditorScope, signal: AbortSignal): Promise<{ files: readonly string[] }>;
export function openEditableWorkflow(scope: WorkflowEditorScope, file: string, draft: boolean, signal: AbortSignal): Promise<EditableWorkflow>;
export function saveEditableWorkflow(scope: WorkflowEditorScope, file: string, edit: ProjectYamlSnapshot): Promise<EditableWorkflow & { readonly warning?: string }>;
export function getWorkflowDraftSteps(scope: WorkflowEditorScope, file: string, content: string, signal: AbortSignal): Promise<{ steps: readonly ResolvedWorkflowDraftStep[] }>;
export function getWorkflowCallPreview(scope: WorkflowEditorScope, file: string, request: WorkflowCallPreviewRequest, signal: AbortSignal): Promise<WorkflowCallPreview>;
export interface WorkflowChatMessage { readonly role: 'user' | 'assistant'; readonly text: string }
export function requestWorkflowEdit(scope: WorkflowEditorScope, file: string, request: {
  content: string; message: string; history: readonly WorkflowChatMessage[]; step?: string;
}, signal: AbortSignal): Promise<{ message: string; content: string | null }>;

export function getDashboardSettingsProjects(signal: AbortSignal): Promise<{ projects: readonly SettingsProject[] }>;
export interface SettingsProject {
  readonly id: string;
  readonly name: string;
}
export function getDashboardConcurrency(project: string, signal: AbortSignal): Promise<{ concurrency: number | null; inputConcurrency: number }>;
export function getDashboardSettingsYaml(file: SettingsYamlFile, project: string | null, signal: AbortSignal): Promise<SettingsYamlEditorSnapshot>;
export function getDashboardSettingsFields(file: SettingsYamlFile, project: string | null, signal: AbortSignal): Promise<readonly SettingsFieldCatalogEntry[]>;
export function saveDashboardSettingsYaml(file: SettingsYamlFile, project: string | null, edit: SettingsYamlSnapshot): Promise<SettingsYamlEditorSnapshot>;
export function requestSettingsChat(file: SettingsYamlFile, project: string | null, request: SettingsChatRequest, signal: AbortSignal): Promise<SettingsChatReply>;
export function startSettingsChat(file: SettingsYamlFile, project: string | null): Promise<{ conversationId: string }>;
export function releaseSettingsChat(conversationId: string): Promise<{ released: true }>;
export function restartDashboardDaemon(): Promise<{ restarted: true }>;
export function getDirectorState(target: string | null, before: HistoryCursor | null, signal: AbortSignal, board?: boolean, goals?: boolean): Promise<DashboardState>;
export function getGoalSummary(goal: string, acceptanceCriteriaVersion: number | undefined, signal: AbortSignal): Promise<SummaryPresentation>;
export function getDirectorSavedGoalDetails(goal: string, signal: AbortSignal, acceptanceCriteriaVersion?: number): Promise<SavedGoalDetails>;
export function getDirectorWorkers(signal: AbortSignal): Promise<WorkerListing>;
export function getDirectorLog(subject: LogSubject, signal: AbortSignal): Promise<AgentLog>;
export function getDirectorWorkerWorkflow(task: string, signal: AbortSignal): Promise<WorkerWorkflow>;
export function getDirectorOperation(
  receipt: Omit<OperationReceipt, 'status'>,
  signal?: AbortSignal,
): Promise<DirectorOperationResult>;
export function getDirectorAcceptance(reference: { id: string; target?: string }, signal: AbortSignal): Promise<AcceptanceResult>;
export function sendDirectorCommand(command: DirectorCommand, images?: readonly string[]): Promise<CommandReceipt>;
export function getTasks(): Promise<unknown>;
export function getProjects(): Promise<unknown>;
export function getWorkflows(projectId: string): Promise<unknown>;
export function getRun(projectId: string, slug: string): Promise<unknown>;
export interface RunOccurrencePrompt {
  readonly timestamp?: string;
  readonly step?: string;
  readonly phase?: number;
  readonly phaseName?: string;
  readonly phaseExecutionId?: string;
  readonly iteration?: number;
  readonly workflow?: string;
  readonly systemPrompt?: string;
  readonly userInstruction?: string;
  readonly instruction?: string;
}

export interface RunOccurrenceArtifactReport {
  readonly filename: string;
  readonly content: string;
  readonly omitted: boolean;
}

export interface RunOccurrenceArtifactsResponse {
  readonly reports: readonly RunOccurrenceArtifactReport[];
  readonly prompts: readonly RunOccurrencePrompt[];
  readonly promptsTruncated: boolean;
  readonly omittedPromptCount: number;
  readonly outcome?: Readonly<Record<string, unknown>>;
}

export function getRunOccurrenceArtifacts(
  projectId: string,
  slug: string,
  occurrenceId: string,
  signal?: AbortSignal,
): Promise<RunOccurrenceArtifactsResponse>;
export function browseDirectories(path: string | null): Promise<unknown>;
export function pickNativeDirectory(): Promise<unknown>;
export function registerProject(projectDirectory: string): Promise<unknown>;
export function startTask(request: unknown): Promise<unknown>;
export function requeueTask(projectId: string, taskId: string): Promise<unknown>;
export function runTaskAction(
  projectId: string,
  taskId: string,
  action: string,
  input?: string,
  conversationId?: string,
  taskActionOptionId?: string,
): Promise<unknown>;
export function createChatSession(request: unknown): Promise<unknown>;
export function reconfigureChatSession(
  sessionId: string,
  request: unknown,
): Promise<unknown>;
export function restartChatSession(sessionId: string): Promise<unknown>;
export function continueTaskAction(sessionId: string): Promise<unknown>;
export function cancelTaskAction(sessionId: string): Promise<unknown>;
export function sendChatMessage(
  sessionId: string,
  text: string,
  onThinking: (content: string) => void,
  taskActionOptionId?: string,
): Promise<unknown>;
