import type { TaskFileData } from './schema.js';
import type { TaskFailure, TaskStatus } from './schema.js';
import type { RunResumeMode } from '../../core/workflow/run/run-meta.js';

export interface TaskInfo {
  workerName?: string;
  waitingReason?: string;
  filePath: string;
  name: string;
  slug?: string;
  runSlug?: string;
  reportCleanupRunSlugs?: string[];
  executionId?: string;
  sourceRunSlug?: string;
  resumeMode?: RunResumeMode;
  summary?: string;
  content: string;
  taskDir?: string;
  createdAt: string;
  status: TaskStatus;
  worktreePath?: string;
  prUrl?: string;
  data: TaskFileData | null;
}

export interface TaskResult {
  completion?: import('../goals/schema.js').GoalTaskResult;
  task: TaskInfo;
  success: boolean;
  response: string;
  executionLog: string[];
  failureStep?: string;
  failureLastMessage?: string;
  failureRetryable?: boolean;
  startedAt: string;
  completedAt: string;
  branch?: string;
  worktreePath?: string;
  prUrl?: string;
}

export interface WorktreeOptions {
  worktree: boolean | string;
  /** Optional central worktree root used by channel-neutral adapters. */
  worktreeBaseDirectory?: string;
  /** Optional state-owned directory for clone metadata. */
  cloneMetadataDirectory?: string;
  /** Do not copy framework state into a central execution worktree. */
  skipProjectLocalTaktSync?: boolean;
  branch?: string;
  baseBranch?: string;
  pullRequestBaseBranch?: string;
  taskSlug: string;
  issueNumber?: number;
}

export interface WorktreeResult {
  path: string;
  branch: string;
  pullRequestBaseRef?: string;
  pullRequestHeadRef?: string;
}

export interface BranchInfo {
  branch: string;
  commit: string;
  worktreePath?: string;
}

export interface BranchListItem {
  info: BranchInfo;
  filesChanged: number;
  taskSlug: string;
  originalInstruction: string;
}

export interface SummarizeOptions {
  cwd: string;
  model?: string;
  useLLM?: boolean;
}

export interface TaskListItem {
  remoteAssignment?: import('../../core/worker-pool/remoteProtocol.js').RemoteAssignment;
  executionId?: string;
  goalId?: string;
  kind: 'pending' | 'running' | 'completed' | 'failed' | 'exceeded' | 'pr_failed';
  name: string;
  createdAt: string;
  filePath: string;
  content: string;
  summary?: string;
  taskDir?: string;
  runSlug?: string;
  sourceRunSlug?: string;
  branch?: string;
  worktreePath?: string;
  prUrl?: string;
  data?: TaskFileData;
  failure?: TaskFailure;
  startedAt?: string;
  completedAt?: string;
  ownerPid?: number;
  ownerStartTime?: string;
  issueNumber?: number;
  exceededMaxSteps?: number;
  exceededCurrentIteration?: number;
  source?: 'pr_review' | 'issue' | 'manual';
  prNumber?: number;
}

/** Task metadata used by state readers that must not resolve task content. */
export interface TaskState {
  remoteArtifacts?: import('../../core/worker-pool/remoteExecutionProtocol.js').RemoteArtifacts;
  remoteAssignment?: import('../../core/worker-pool/remoteProtocol.js').RemoteAssignment;
  workerName?: string;
  waitingReason?: string;
  executionId?: string;
  goalId?: string;
  goalPurpose?: string;
  goalWorkKey?: string;
  completion?: import('../goals/schema.js').GoalTaskResult;
  kind: 'pending' | 'running' | 'completed' | 'failed' | 'exceeded' | 'pr_failed';
  status: 'pending' | 'running' | 'completed' | 'failed' | 'exceeded' | 'pr_failed';
  name: string;
  createdAt: string;
  filePath: string;
  summary?: string;
  taskDir?: string;
  runSlug?: string;
  sourceRunSlug?: string;
  resumeMode?: RunResumeMode;
  branch?: string;
  worktree?: boolean | string;
  worktreePath?: string;
  mergeTask?: boolean;
  workflow?: string;
  runtimeAssignment?: string;
  prUrl?: string;
  failure?: TaskFailure;
  startedAt?: string;
  completedAt?: string;
  ownerPid?: number;
  ownerStartTime?: string;
  issueNumber?: number;
  exceededMaxSteps?: number;
  exceededCurrentIteration?: number;
  source?: 'pr_review' | 'issue' | 'manual';
  prNumber?: number;
}
