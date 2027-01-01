import { isDeepStrictEqual } from 'node:util';
import type { ApprovedDirectorGoal, DirectorRegistrationProgress } from '../../core/daemon/goalRegistration.js';
import { FileEventStore } from '../../infra/daemon/eventStore.js';
import { ConversationStateStore } from '../../infra/daemon/conversationStateStore.js';
import { DaemonPersistedFiles } from '../../infra/daemon/persistedFiles.js';
import { DaemonEpicFiles } from '../../infra/daemon/epicFiles.js';
import { DaemonSettlementReadError, readForSettlement } from '../../infra/daemon/io.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';

type StoredProposal = Omit<ApprovedDirectorGoal, 'proposalId'> & { proposalId?: string };
interface StoredRegistrationContext { operationId: string; proposal: StoredProposal }
const proposalOrigin = (proposal: StoredProposal) => ({ conversationId: proposal.directorConversationId,
  ...(proposal.proposalId === undefined ? {} : { proposalId: proposal.proposalId }), revision: proposal.revision });
export const epicReason = (proposal: StoredProposal): string => JSON.stringify({
  directorRegistration: proposalOrigin(proposal), proposal,
});

export function goalContent(proposal: StoredProposal, indices: readonly number[]) {
  return { ...proposal.summary, acceptanceCriteria: indices.map((index) => proposal.summary.acceptanceCriteria[index]!) };
}

export async function requireProposal(events: FileEventStore, context: StoredRegistrationContext, signal: AbortSignal, scope?: 'settlement') {
  const saved = await events.readDirectorDelegationEvent(context.operationId, signal, scope);
  if (saved?.event.kind !== 'director_message' || saved.event.registration === undefined
    || saved.conversationId !== context.proposal.managerId || !isDeepStrictEqual(saved.event.registration, context.proposal)) {
    throw new Error('Current turn requires a durably approved director proposal');
  }
  return saved.event.registration;
}

export async function reconcileRegistration(configDirectory: string, context: StoredRegistrationContext,
  progress: DirectorRegistrationProgress, scope?: 'settlement'): Promise<DirectorRegistrationProgress> {
  const inspect = <T>(read: () => Promise<T>) => scope === 'settlement' ? readForSettlement(read) : read();
  const createdGoalIds = new Set(progress.createdGoalIds);
  const trackingIssue = progress.decision?.kind === 'goal' && progress.registrationIssue?.state === 'created'
    ? progress.registrationIssue.issue : undefined;
  const errors: string[] = [];
  for (const goal of progress.goals) {
    try {
      const saved = await inspect(() => new DaemonPersistedFiles(configDirectory).readGoal(goal.repositoryDirectory, goal.id));
      const expected = goalContent(context.proposal, goal.acceptanceCriteriaIndices);
      if (saved !== undefined && saved.creationOrigin === 'director' && saved.title === expected.title
        && isDeepStrictEqual(saved.directorProposal, proposalOrigin(context.proposal))
        && isDeepStrictEqual(saved.trackingIssue, trackingIssue)
        && Object.entries(expected).every(([key, value]) => isDeepStrictEqual(saved[key as keyof typeof saved], value))) createdGoalIds.add(goal.id);
    } catch (error) {
      if (error instanceof DaemonSettlementReadError) throw error;
      errors.push(`Cannot inspect reserved goal ${goal.id}: ${getErrorMessage(error)}`);
    }
  }
  let epicId = progress.epicId;
  try {
    const owner = (await inspect(() => new ConversationStateStore(configDirectory)
      .read(context.proposal.managerId)))?.state.assignment;
    if (epicId === undefined && progress.decision?.kind === 'epic' && owner?.kind === 'workspace') {
      const matches = await inspect(async () => {
        const matches: string[] = [];
        for await (const epic of new DaemonEpicFiles(configDirectory).list(owner.workspaceId)) {
          if (epic.changes.some((change) => {
            if (change.kind !== 'created') return false;
            let original: unknown;
            try { original = JSON.parse(change.reason); } catch { return false; }
            return isDeepStrictEqual(original, JSON.parse(epicReason(context.proposal)));
          })) matches.push(epic.id);
        }
        return matches;
      });
      if (matches.length === 1) epicId = matches[0]!;
    }
  } catch (error) {
    if (error instanceof DaemonSettlementReadError) throw error;
    errors.push(`Cannot inspect registration artifacts: ${getErrorMessage(error)}`);
  }
  return { ...progress, state: 'failed', createdGoalIds: [...createdGoalIds],
    ...(epicId === undefined ? {} : { epicId }), error: sanitizeSensitiveText([
      progress.error ?? 'Registration stopped before its result was confirmed; automatic retry is disabled', ...errors,
    ].join('\n')) };
}

export async function recoverDirectorRegistration(configDirectory: string, context: StoredRegistrationContext,
  reason: string, signal: AbortSignal): Promise<DirectorRegistrationProgress> {
  const events = new FileEventStore(configDirectory);
  return events.withDirectorRegistrationLock(context.operationId, signal, async (measureWrite) => {
    await requireProposal(events, context, signal, 'settlement');
    const previous = await events.readDirectorRegistration(context.operationId, signal, 'settlement');
    if (previous !== undefined && previous.state !== 'running') return previous;
    const progress = await reconcileRegistration(configDirectory, context,
      { ...(previous ?? { goals: [], createdGoalIds: [] }), state: 'failed', error: sanitizeSensitiveText(reason) }, 'settlement');
    await events.saveDirectorRegistration(context.operationId, progress, measureWrite);
    return progress;
  });
}
