import { createHash } from 'node:crypto';
import { ApprovedDirectorGoalSchema } from '../../core/daemon/goalRegistration.js';
import type { DaemonIngress } from '../../core/daemon/ports.js';
import type { TurnIdentity } from '../../core/daemon/messages.js';
import type { DaemonConversations } from '../daemon/conversationState.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { resolveGitRepositoryDirectory } from '../../infra/task/repositoryDirectory.js';

export async function handoffDirectorGoal(conversations: DaemonConversations, ingress: Pick<DaemonIngress, 'accept'>,
  turn: TurnIdentity, proposalId: string, revision: number, signal: AbortSignal, createIssue?: true) {
  const current = await conversations.store.read(turn.conversationId);
  const pending = current?.state.proposals.find((value) => value.proposalId === proposalId);
  if (current?.state.assignment.kind !== 'daemon' || pending?.revision !== revision
    || pending.managerId === undefined || current.state.approvals.some((value) => value.state === 'reserved')) throw new Error('Stale or unresolved director proposal');
  const repositoryDirectory = await resolveGitRepositoryDirectory(pending.repositoryDirectory);
  const identity = await conversations.routing.resolve({ kind: 'repository', repositoryDirectory });
  if (conversationId(identity) !== pending.managerId
    || await new DirectorManagerStateStore(conversations.routing.directory).isFired(pending.managerId)) {
    throw new Error('Proposal repository is outside the active manager assignment');
  }
  await conversations.ensure(identity);
  const proposal = ApprovedDirectorGoalSchema.parse({ directorConversationId: turn.conversationId, ...pending,
    ...(createIssue === true ? { createIssue } : {}) });
  const key = 'director-goal-' + createHash('sha256').update(JSON.stringify([turn.conversationId, proposalId, revision])).digest('hex');
  signal.throwIfAborted();
  return ingress.accept({ eventId: key, requestId: key, conversationId: proposal.managerId,
    source: 'director', occurredAt: new Date().toISOString(), event: {
      kind: 'director_message', directorConversationId: turn.conversationId, origin: 'human',
      text: 'Register the human-approved director proposal without changing the agreement. Use takt_register_director_goal with decision.kind: goal, epic, or return. For return, put the required explanation in decision.reason to return the approved proposal to the director. Returning ends this handoff without creating artifacts or a human inquiry.',
      repositoryDirectory: proposal.repositoryDirectory, registration: proposal,
    } });
}
