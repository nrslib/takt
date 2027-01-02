import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { getGlobalConfigDir } from '../../infra/config/paths.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { ConversationStateStore } from '../../infra/daemon/conversationStateStore.js';
import { resolveGitRepositoryDirectory } from '../../infra/task/repositoryDirectory.js';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import type { ManagerGoalSummary } from '../../infra/goals/schema.js';
import { resolveCurrentManagerAssignment, type ManagerAssignmentIdentity } from '../manager/assignment.js';
import { ConversationIpcClient } from '../manager/conversationIpcClient.js';
import type { ConversationCommand, OperationResult } from '../manager/conversationPort.js';
import { assertCwdAllowedByMcpRoot, errorResult, isPathAllowedByMcpRoot, jsonResult, type McpOperationDependencies } from './operations.js';
import { goalValuePage, selectGoalValue } from './goalResponse.js';
import { pagedResult } from './response.js';
import type {
  ApproveGoalProposalInput,
  CreateGoalProposalInput,
  GetGoalProposalInput,
  ListGoalProposalsInput,
  RejectGoalProposalInput,
} from './schemas.js';

const PROPOSAL_RESULT_WAIT_MS = 120_000;

interface ProposalOwner {
  readonly identity: ManagerAssignmentIdentity;
  readonly conversationId: string;
}

async function resolveProposalOwner(cwd: string): Promise<ProposalOwner> {
  const repositoryDirectory = await resolveGitRepositoryDirectory(cwd);
  const assignment = await resolveCurrentManagerAssignment(
    { kind: 'repository', repositoryDirectory }, getGlobalConfigDir());
  const identity: ManagerAssignmentIdentity = assignment.kind === 'workspace'
    ? { kind: 'workspace', workspaceId: assignment.workspaceId }
    : { kind: 'repository', repositoryDirectory: assignment.repositoryDirectory };
  return { identity, conversationId: conversationId(assignment) };
}

export async function listTaktGoalProposals(
  input: ListGoalProposalsInput, deps: McpOperationDependencies,
): Promise<CallToolResult> {
  try {
    assertCwdAllowedByMcpRoot(input.cwd, deps.allowedProjectRoot);
    const owner = await resolveProposalOwner(input.cwd);
    const pending = await readPendingProposals(owner);
    const allowed = pending.filter((proposal) => isProposalAllowed(proposal, deps.allowedProjectRoot));
    const firstPending = pending[0];
    if (allowed.length === 0 && firstPending !== undefined) throw outsideProposalRootError(firstPending);
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 50;
    const proposals = allowed.slice(offset, offset + limit)
      .map((proposal) => ({ ...proposalIdentity(owner, proposal), fields: proposalFields(proposal.summary) }));
    return pagedResult('proposals', proposals, allowed.length, offset, undefined, {
      retrieval: 'Continue with offset set to nextOffset unless a proposal is approved or rejected, in which case restart listing at offset 0 before continuing because pending entries shift. Read proposal text with takt_get_goal_proposal, conversationId, revision and a fields path, using textOffset/maxBytes for strings and offset/limit for lists.',
    });
  } catch (error) { return errorResult('Goal proposal list failed', error); }
}

export async function getTaktGoalProposal(
  input: GetGoalProposalInput, deps: McpOperationDependencies,
): Promise<CallToolResult> {
  try {
    const owner = await resolveOwnedProposal(input, deps);
    const pending = await readAllowedPendingProposal(owner, deps.allowedProjectRoot, input.revision);
    if (pending === null) throw new Error(`No goal proposal is pending for ${input.cwd}`);
    const identity = proposalIdentity(owner, pending);
    if (input.path === undefined) return jsonResult({ proposal: { ...identity, summary: pending.summary } });
    const value = selectGoalValue(pending, input.path);
    if (Array.isArray(value)) {
      const offset = input.offset ?? 0;
      return pagedResult('items', value.slice(offset, offset + (input.limit ?? 50)), value.length, offset, undefined, { ...identity, path: input.path });
    }
    return jsonResult({ ...identity, path: input.path, ...goalValuePage(value, input) });
  } catch (error) { return errorResult('Goal proposal read failed', error); }
}

function proposalIdentity(owner: ProposalOwner, pending: PendingSummary) {
  return { revision: pending.revision, conversationId: owner.conversationId, repositoryDirectory: pending.repositoryDirectory };
}

function proposalFields(summary: ManagerGoalSummary) {
  const text = (path: string, value: string) => ({ path, totalBytes: Buffer.byteLength(value) });
  const list = (path: string, values: readonly string[]) => ({
    path, totalCount: values.length, totalBytes: values.reduce((total, value) => total + Buffer.byteLength(value), 0),
  });
  const optional = (path: string, value: string | undefined) => (value === undefined ? [] : [text(path, value)]);
  const specifications = summary.specifications ?? {};
  return [
    ...optional('summary.title', summary.title),
    text('summary.objective', summary.objective),
    list('summary.outOfScope', summary.outOfScope),
    list('summary.acceptanceCriteria', summary.acceptanceCriteria),
    ...optional('summary.compatibility', summary.compatibility),
    list('summary.constraints', summary.constraints),
    ...optional('summary.specifications.gherkin', specifications.gherkin),
    ...optional('summary.specifications.quint', specifications.quint),
    ...optional('summary.specifications.alloy', specifications.alloy),
    ...optional('summary.startBranch', summary.startBranch),
    ...optional('summary.integrationBranch', summary.integrationBranch),
  ];
}

// ワークスペースの会話は許可ルート外のリポジトリを含みうるため、cwd とは別に登録先を検証する。
async function readPendingProposals(owner: ProposalOwner): Promise<PendingSummary[]> {
  const store = new ConversationStateStore(await resolveDaemonConfigDirectory(getGlobalConfigDir()));
  return (await store.read(owner.conversationId))?.record.proposals ?? [];
}

function isProposalAllowed(proposal: PendingSummary, allowedProjectRoot: string | undefined): boolean {
  return isPathAllowedByMcpRoot(proposal.repositoryDirectory, allowedProjectRoot);
}

function outsideProposalRootError(proposal: PendingSummary): Error {
  return new Error(`The pending goal proposal targets a repository outside the allowed project root: ${proposal.repositoryDirectory}`);
}

async function readAllowedPendingProposal(owner: ProposalOwner, allowedProjectRoot: string | undefined, revision: number | undefined) {
  const pending = await readPendingProposals(owner);
  if (revision !== undefined) {
    const selected = pending.find((proposal) => proposal.revision === revision);
    if (selected === undefined) return null;
    if (!isProposalAllowed(selected, allowedProjectRoot)) throw outsideProposalRootError(selected);
    return selected;
  }

  const selected = pending.find((proposal) => isProposalAllowed(proposal, allowedProjectRoot));
  const firstPending = pending[0];
  if (selected === undefined && firstPending !== undefined) throw outsideProposalRootError(firstPending);
  return selected ?? null;
}

async function resolveOwnedProposal(
  input: { cwd: string; conversationId: string }, deps: McpOperationDependencies,
): Promise<ProposalOwner> {
  assertCwdAllowedByMcpRoot(input.cwd, deps.allowedProjectRoot);
  const owner = await resolveProposalOwner(input.cwd);
  if (owner.conversationId !== input.conversationId) {
    throw new Error(`The conversationId ${input.conversationId} does not own the pending goal proposal of ${input.cwd}`);
  }
  return owner;
}

async function submitProposalCommand(
  command: Extract<ConversationCommand, { kind: 'approve_summary' | 'dismiss_summary' | 'propose_summary' }>,
  identity: ManagerAssignmentIdentity, signal: AbortSignal,
): Promise<OperationResult> {
  signal.throwIfAborted();
  const client = new ConversationIpcClient(identity);
  try {
    await client.connect();
    signal.throwIfAborted();
    let wait: Promise<OperationResult> | undefined;
    const submission = await client.submit(command, (operationId) => {
      wait = new Promise<OperationResult>((resolve, reject) => {
        signal.throwIfAborted();
        const unsubscribe = client.onOutput((output) => {
          if (output.kind !== 'result' || output.operationId !== operationId) return;
          stopWaiting();
          resolve(output.result);
        });
        const onAbort = (): void => { stopWaiting(); reject(signal.reason); };
        const timer = setTimeout(() => {
          stopWaiting();
          reject(new Error(`The ${command.kind} command was accepted but its result was not observed within ${PROPOSAL_RESULT_WAIT_MS} ms`));
        }, PROPOSAL_RESULT_WAIT_MS);
        const stopWaiting = (): void => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          unsubscribe();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    });
    if (submission.kind === 'error') throw new Error(`${submission.code}: ${submission.message}`);
    return await wait!;
  } finally { client.close(); }
}

async function submitOwnedProposalCommand(
  input: ApproveGoalProposalInput | RejectGoalProposalInput, deps: McpOperationDependencies,
  signal: AbortSignal,
  buildCommand: (owner: ProposalOwner, proposalId: string) => Extract<ConversationCommand, { kind: 'approve_summary' | 'dismiss_summary' }>,
): Promise<OperationResult> {
  const owner = await resolveOwnedProposal(input, deps);
  const pending = await readAllowedPendingProposal(owner, deps.allowedProjectRoot, input.revision);
  if (pending === null) return { kind: 'error', code: 'stale_summary', message: 'The displayed proposal has changed' };
  return submitProposalCommand(buildCommand(owner, pending.proposalId), owner.identity, signal);
}

export async function approveTaktGoalProposal(
  input: ApproveGoalProposalInput, deps: McpOperationDependencies, signal: AbortSignal,
): Promise<CallToolResult> {
  try {
    const result = await submitOwnedProposalCommand(input, deps, signal,
      (owner, proposalId) => ({ kind: 'approve_summary', proposalId, revision: input.revision, conversationId: owner.conversationId, requirePending: true }));
    if (result.kind === 'error') throw new Error(`${result.code}: ${result.message}`);
    if (result.kind !== 'goal_registered') throw new Error(`Unexpected goal registration result: ${result.kind}`);
    return jsonResult({ revision: input.revision, goal: result.goal });
  } catch (error) { return errorResult('Goal proposal approval failed', error); }
}

export async function rejectTaktGoalProposal(
  input: RejectGoalProposalInput, deps: McpOperationDependencies, signal: AbortSignal,
): Promise<CallToolResult> {
  try {
    const result = await submitOwnedProposalCommand(input, deps, signal,
      (owner, proposalId) => ({ kind: 'dismiss_summary', proposalId, revision: input.revision, conversationId: owner.conversationId }));
    if (result.kind === 'error') throw new Error(`${result.code}: ${result.message}`);
    if (result.kind !== 'notice') throw new Error(`Unexpected goal registration dismissal result: ${result.kind}`);
    return jsonResult({ revision: input.revision, notice: result.message });
  } catch (error) { return errorResult('Goal proposal rejection failed', error); }
}

export async function createTaktGoalProposal(
  input: CreateGoalProposalInput, deps: McpOperationDependencies, signal: AbortSignal,
): Promise<CallToolResult> {
  try {
    assertCwdAllowedByMcpRoot(input.cwd, deps.allowedProjectRoot);
    const owner = await resolveProposalOwner(input.cwd);
    const repositoryDirectory = await resolveGitRepositoryDirectory(input.cwd);
    if (!isPathAllowedByMcpRoot(repositoryDirectory, deps.allowedProjectRoot)) {
      throw new Error(`The goal proposal targets a repository outside the allowed project root: ${repositoryDirectory}`);
    }
    const result = await submitProposalCommand(
      { kind: 'propose_summary', conversationId: owner.conversationId, repositoryDirectory, summary: input.summary },
      owner.identity, signal);
    if (result.kind === 'error') throw new Error(`${result.code}: ${result.message}`);
    if (result.kind !== 'proposal_created') throw new Error(`Unexpected goal proposal creation result: ${result.kind}`);
    return jsonResult({ proposal: { revision: result.proposal.revision, conversationId: owner.conversationId,
      repositoryDirectory: result.proposal.repositoryDirectory, fields: proposalFields(input.summary) } });
  } catch (error) { return errorResult('Goal proposal creation failed', error); }
}
