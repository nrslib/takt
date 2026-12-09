import { isDeepStrictEqual } from 'node:util';
import type { ApprovedDirectorGoal, DirectorRegistrationContext, DirectorRegistrationProgress } from '../../core/daemon/goalRegistration.js';
import { FileEventStore } from '../../infra/daemon/eventStore.js';
import { ConversationStateStore } from '../../infra/daemon/conversationStateStore.js';
import { DaemonPersistedFiles } from '../../infra/daemon/persistedFiles.js';
import { DaemonEpicFiles } from '../../infra/daemon/epicFiles.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';

export const epicReason = (proposal: ApprovedDirectorGoal): string => JSON.stringify({
  directorRegistration: { conversationId: proposal.directorConversationId, revision: proposal.revision }, proposal,
});

export function goalContent(proposal: ApprovedDirectorGoal, indices: readonly number[]) {
  return { ...proposal.summary, acceptanceCriteria: indices.map((index) => proposal.summary.acceptanceCriteria[index]!) };
}

export async function requireProposal(events: FileEventStore, context: DirectorRegistrationContext, signal: AbortSignal) {
  const saved = await events.readDirectorDelegationEvent(context.operationId, signal);
  if (saved?.event.kind !== 'director_message' || saved.event.registration === undefined
    || saved.conversationId !== context.proposal.managerId || !isDeepStrictEqual(saved.event.registration, context.proposal)) {
    throw new Error('Current turn requires a durably approved director proposal');
  }
  return saved.event.registration;
}

export async function reconcileRegistration(configDirectory: string, context: DirectorRegistrationContext,
  progress: DirectorRegistrationProgress): Promise<DirectorRegistrationProgress> {
  const createdGoalIds = new Set(progress.createdGoalIds);
  const errors: string[] = [];
  for (const goal of progress.goals) {
    try {
      const saved = await new DaemonPersistedFiles(configDirectory).readGoal(goal.repositoryDirectory, goal.id);
      const expected = goalContent(context.proposal, goal.acceptanceCriteriaIndices);
      if (saved !== undefined && saved.creationOrigin === 'director' && saved.title === expected.title
        && isDeepStrictEqual(saved.directorProposal, { conversationId: context.proposal.directorConversationId, revision: context.proposal.revision })
        && Object.entries(expected).every(([key, value]) => isDeepStrictEqual(saved[key as keyof typeof saved], value))) createdGoalIds.add(goal.id);
    } catch (error) {
      errors.push(`Cannot inspect reserved goal ${goal.id}: ${getErrorMessage(error)}`);
    }
  }
  let epicId = progress.epicId;
  try {
    const owner = (await new ConversationStateStore(configDirectory)
      .read(context.proposal.managerId))?.state.assignment;
    if (epicId === undefined && progress.decision?.kind === 'epic' && owner?.kind === 'workspace') {
      const matches: string[] = [];
      for await (const epic of new DaemonEpicFiles(configDirectory).list(owner.workspaceId)) {
        if (epic.changes.some((change) => {
          if (change.kind !== 'created') return false;
          let original: unknown;
          try { original = JSON.parse(change.reason); } catch { return false; }
          return isDeepStrictEqual(original, JSON.parse(epicReason(context.proposal)));
        })) matches.push(epic.id);
      }
      if (matches.length === 1) epicId = matches[0]!;
    }
  } catch (error) {
    errors.push(`Cannot inspect registration artifacts: ${getErrorMessage(error)}`);
  }
  return { ...progress, state: 'failed', createdGoalIds: [...createdGoalIds],
    ...(epicId === undefined ? {} : { epicId }), error: sanitizeSensitiveText([
      progress.error ?? 'Registration stopped before its result was confirmed; automatic retry is disabled', ...errors,
    ].join('\n')) };
}

export async function recoverDirectorRegistration(configDirectory: string, context: DirectorRegistrationContext,
  reason: string, signal: AbortSignal): Promise<DirectorRegistrationProgress> {
  const events = new FileEventStore(configDirectory);
  return events.withDirectorRegistrationLock(context.operationId, signal, async () => {
    await requireProposal(events, context, signal);
    const previous = await events.readDirectorRegistration(context.operationId, signal);
    if (previous !== undefined && previous.state !== 'running') return previous;
    const progress = await reconcileRegistration(configDirectory, context,
      { ...(previous ?? { goals: [], createdGoalIds: [] }), state: 'failed', error: sanitizeSensitiveText(reason) });
    await events.saveDirectorRegistration(context.operationId, progress);
    return progress;
  });
}
