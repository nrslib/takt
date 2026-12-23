import { createHash } from 'node:crypto';
import type { DaemonIngress } from '../../core/daemon/ports.js';
import type { TurnIdentity } from '../../core/daemon/messages.js';
import type { DaemonConversations } from '../daemon/conversationState.js';
import type { ConversationAssignment, PendingSummary } from '../../infra/conversations/schema.js';
import { assertGoalRevisionAllowed, goalAgreement, goalAgreementChanges } from '../../infra/goals/revision.js';
import type { Goal, GoalDefinitionRevision } from '../../infra/goals/schema.js';
import { DaemonPersistedFiles } from '../../infra/daemon/persistedFiles.js';
import { DaemonEpicFiles } from '../../infra/daemon/epicFiles.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { DaemonRouting } from '../daemon/routing.js';
import { withWorkspaceEpicLock } from '../../infra/epics/lock.js';
import type { MeasureSaveWrite } from '../../infra/daemon/lock.js';
import { withRepositoryAssignmentLocks } from '../../infra/conversations/assignmentLock.js';
import type { ManagerAssignment } from '../manager/startupResolution.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { resolveGitRepositoryDirectory } from '../../infra/task/repositoryDirectory.js';
import { reportDaemonError } from '../../infra/daemon/diagnostics.js';

async function assertStandaloneGoal(configDirectory: string, manager: ConversationAssignment, repositoryDirectory: string, goalId: string) {
  if (manager.kind === 'workspace') {
    for await (const epic of new DaemonEpicFiles(configDirectory).list(manager.workspaceId)) {
      if (epic.members.some((member) => member.repositoryDirectory === repositoryDirectory && member.goalId === goalId)) {
        throw new Error('Epic member goals cannot be revised independently');
      }
    }
  }
}

export async function prepareGoalRevision(configDirectory: string, manager: ManagerAssignment, repositoryDirectory: string,
  goalId: string, reason: string): Promise<NonNullable<PendingSummary['goalRevision']>> {
  await assertStandaloneGoal(configDirectory, manager, repositoryDirectory, goalId);
  const goal = await new DaemonPersistedFiles(configDirectory).readGoal(repositoryDirectory, goalId);
  if (goal === undefined) throw new Error(`Goal does not exist: ${goalId}`);
  assertGoalRevisionAllowed(goal);
  return { goalId, baseVersion: goal.acceptanceCriteriaVersion, previous: goalAgreement(goal), reason };
}

function revisionEventId(goalId: string, recipientId: string, entry: GoalDefinitionRevision): string {
  return 'goal-revision-' + createHash('sha256').update(JSON.stringify([
    entry.directorConversationId, entry.proposalId, entry.proposalRevision, goalId, recipientId,
  ])).digest('hex');
}

export async function publishGoalRevisions(configDirectory: string, repositoryDirectory: string, goal: Goal,
  ingress: Pick<DaemonIngress, 'accept'>): Promise<Goal> {
  const files = new DaemonPersistedFiles(configDirectory);
  let saved = goal;
  for (const [index, entry] of (goal.definitionHistory ?? []).entries()) {
    if (entry.notificationPending !== true) continue;
    const recipient = await new DaemonRouting(configDirectory).resolve({ kind: 'repository', repositoryDirectory });
    const id = revisionEventId(goal.id, conversationId(recipient), entry);
    const admission = await ingress.accept({ eventId: id, requestId: id, conversationId: conversationId(recipient),
      source: 'director', occurredAt: entry.approvedAt, event: {
        kind: 'goal_revised', repositoryDirectory, goalId: goal.id,
        previousVersion: entry.previousVersion, version: entry.version,
        changes: goalAgreementChanges(entry.previous, entry.agreement), historyPath: `definitionHistory.${index}`,
        reason: entry.reason, approvedAt: entry.approvedAt,
      } });
    if (admission.kind !== 'accepted') throw new Error(`Goal revision saved; manager notification pending: ${admission.reason}`);
    saved = await files.markGoalRevisionPublished(repositoryDirectory, goal.id, entry.version);
  }
  return saved;
}

export async function approveGoalRevision(conversations: DaemonConversations, ingress: Pick<DaemonIngress, 'accept'>,
  turn: TurnIdentity, proposalId: string, revision: number, approvedAt: string, signal: AbortSignal) {
  const source = await conversations.store.read(turn.conversationId);
  const pending = source?.state.proposals.find((value) => value.proposalId === proposalId);
  if (source?.state.assignment.kind !== 'daemon' || pending?.revision !== revision
    || pending.goalRevision === undefined || pending.managerId === undefined) throw new Error('Stale goal revision proposal');
  const goalRevision = pending.goalRevision;
  const managerConversationId = pending.managerId;
  const repositoryDirectory = await resolveGitRepositoryDirectory(pending.repositoryDirectory);
  const initialIdentity = await conversations.routing.resolve({ kind: 'repository', repositoryDirectory });
  if (conversationId(initialIdentity) !== managerConversationId) {
    throw new Error('Revision target is outside the active manager assignment');
  }
  const files = new DaemonPersistedFiles(conversations.routing.directory);
  // 更新に使う内容は保存済みの案だけから取得する。
  const { objective, outOfScope, acceptanceCriteria, constraints, specifications } = pending.summary;
  const reviseUnderAssignmentLock = (measureEpicWrite: MeasureSaveWrite = (write) => write()) =>
    withRepositoryAssignmentLocks(conversations.routing.directory, [repositoryDirectory], signal, async (measureAssignmentWrite) => {
      const identity = await conversations.routing.resolve({ kind: 'repository', repositoryDirectory });
      if (conversationId(identity) !== managerConversationId
        || await new DirectorManagerStateStore(conversations.routing.directory).isFired(managerConversationId)) {
        throw new Error('Revision target is outside the active manager assignment');
      }
      await conversations.ensure(identity);
      signal.throwIfAborted();
      await assertStandaloneGoal(conversations.routing.directory, identity, repositoryDirectory, goalRevision.goalId);
      signal.throwIfAborted();
      return files.reviseGoal(repositoryDirectory, {
        proposalId, proposalRevision: revision, directorConversationId: turn.conversationId, managerId: managerConversationId,
        goalRevision, agreement: { objective, outOfScope, acceptanceCriteria, constraints,
          ...(specifications === undefined ? {} : { specifications }) }, approvedAt,
      }, signal, (write) => measureEpicWrite(() => measureAssignmentWrite(write)));
    }, { daemonSave: true });
  // Workspace Epic locks precede repository assignment locks in workspace removal.
  let goal = initialIdentity.kind === 'workspace'
    ? await withWorkspaceEpicLock(conversations.routing.directory, initialIdentity.workspaceId, reviseUnderAssignmentLock)
    : await reviseUnderAssignmentLock();
  try { goal = await publishGoalRevisions(conversations.routing.directory, repositoryDirectory, goal, ingress); }
  catch (error) { reportDaemonError(error); }
  return { goalId: goal.id, version: goal.acceptanceCriteriaVersion,
    notificationPending: goal.definitionHistory?.some((entry) => entry.notificationPending === true) === true };
}
