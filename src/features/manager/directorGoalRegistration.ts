import { epicReason, goalContent, requireProposal, reconcileRegistration } from './directorGoalRegistrationRecovery.js';
import { randomUUID } from 'node:crypto';
import { DirectorRegistrationDecisionSchema, type ApprovedDirectorGoal, type DirectorRegistrationContext,
  type DirectorRegistrationDecision, type DirectorRegistrationProgress } from '../../core/daemon/goalRegistration.js';
import { FileEventStore } from '../../infra/daemon/eventStore.js';
import type { MeasureSaveWrite } from '../../infra/daemon/lock.js';
import { registerReservedGoal } from '../../infra/goals/service.js';
import { validateGoalBranchReferences } from '../../infra/goals/git.js';
import { createEpic, addEpicMember } from '../../infra/epics/service.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { withManagerLifecycleLocks } from '../../infra/conversations/managerLifecycleLock.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { resolveAssignedProjectRoot, resolveCurrentManagerAssignment, type ManagerAssignmentIdentity } from './assignment.js';
import type { ManagerAssignment } from './startupResolution.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { registerTrackingIssue } from './registrationIssue.js';

export function validateDirectorRegistrationDecision(proposal: ApprovedDirectorGoal, assignment: ManagerAssignment,
  decision: DirectorRegistrationDecision): void {
  if (conversationId(assignment) !== proposal.managerId || !assignment.repositoryDirectories.includes(proposal.repositoryDirectory)) {
    throw new Error('Approved proposal is outside the current manager assignment');
  }
  if (decision.kind !== 'epic') return;
  if (assignment.kind !== 'workspace') throw new Error('Epic registration requires a workspace manager');
  const repositories = new Set<string>();
  const covered = new Set<number>();
  for (const member of decision.members) {
    if (!assignment.repositoryDirectories.includes(member.repositoryDirectory) || repositories.has(member.repositoryDirectory)) {
      throw new Error('Epic members must use distinct assigned repositories');
    }
    repositories.add(member.repositoryDirectory);
    for (const index of member.acceptanceCriteriaIndices) {
      if (index >= proposal.summary.acceptanceCriteria.length) throw new Error('Unknown approved acceptance criterion');
      covered.add(index);
    }
  }
  if (covered.size !== proposal.summary.acceptanceCriteria.length) throw new Error('Every approved acceptance criterion must belong to a child goal');
}

export async function registerDirectorGoal(configDirectory: string, owner: ManagerAssignmentIdentity,
  context: DirectorRegistrationContext | undefined, rawDecision: DirectorRegistrationDecision, signal: AbortSignal): Promise<DirectorRegistrationProgress> {
  if (context === undefined) throw new Error('No approved director proposal in the current turn');
  const decision = DirectorRegistrationDecisionSchema.parse(rawDecision);
  const events = new FileEventStore(configDirectory);
  return events.withDirectorRegistrationLock(context.operationId, signal, async (measureRegistrationWrite) => {
    const proposal = await requireProposal(events, context, signal);
    if (conversationId(owner) !== proposal.managerId) throw new Error('Director proposal belongs to another manager');
    const repositoryDirectories = decision.kind === 'epic' ? decision.members.map((member) => member.repositoryDirectory)
      : [proposal.repositoryDirectory];
    const managers = [proposal.managerId, ...repositoryDirectories.map((repositoryDirectory) => conversationId({ kind: 'repository', repositoryDirectory }))];
    return withManagerLifecycleLocks(configDirectory, managers, signal, async (measureLifecycleWrite) => {
      const measureWrite: MeasureSaveWrite = (write) => measureRegistrationWrite(() => measureLifecycleWrite(write));
      const saveProgress = (progress: DirectorRegistrationProgress, measureProgressWrite = measureWrite) =>
        events.saveDirectorRegistration(context.operationId, progress, measureProgressWrite);
      const previous = await events.readDirectorRegistration(context.operationId, signal);
      if (previous !== undefined) {
        if (previous.state === 'running') {
          const recovered = await reconcileRegistration(configDirectory, context, previous);
          await saveProgress(recovered);
          return recovered;
        }
        return previous;
      }
      let progress: DirectorRegistrationProgress = { state: 'running', decision, goals: [], createdGoalIds: [] };
      try {
        if (await new DirectorManagerStateStore(configDirectory).isFired(proposal.managerId)) throw new Error('Assigned manager was removed');
        const assignment = await resolveCurrentManagerAssignment(owner, configDirectory);
        validateDirectorRegistrationDecision(proposal, assignment, decision);
        if (decision.kind === 'return') {
          progress = { ...progress, state: 'returned' };
          await saveProgress(progress);
          return progress;
        }
        const members = decision.kind === 'goal'
          ? [{ repositoryDirectory: proposal.repositoryDirectory, acceptanceCriteriaIndices: proposal.summary.acceptanceCriteria.map((_, index) => index) }]
          : decision.members;
        for (const member of members) {
          await resolveAssignedProjectRoot(member.repositoryDirectory, assignment);
          validateGoalBranchReferences(member.repositoryDirectory, proposal.summary.startBranch, proposal.summary.integrationBranch);
        }
        progress.goals = members.map((member) => ({ ...member, id: randomUUID() }));
        await saveProgress(progress);
        const trackingIssue = proposal.createIssue !== true ? undefined : await registerTrackingIssue({
          configDirectory, owner, repositoryDirectory: proposal.repositoryDirectory,
          registrationId: `${proposal.proposalId}@${proposal.revision}`, summary: proposal.summary, signal,
          registrationIssue: { state: 'pending' }, save: async (registrationIssue, measureAssignmentWrite) => {
            progress = { ...progress, registrationIssue };
            await saveProgress(progress, (write) => measureWrite(() => measureAssignmentWrite(write)));
          },
        });
        if (decision.kind === 'epic') {
          if (assignment.kind !== 'workspace') throw new Error('Workspace required');
          progress = { ...progress, operation: 'epic' };
          await saveProgress(progress);
          signal.throwIfAborted();
          const epic = await createEpic({ globalConfigDirectory: configDirectory, workspaceId: assignment.workspaceId,
            objective: proposal.summary.objective,
            acceptanceCriteria: proposal.summary.acceptanceCriteria.map((description, index) => ({ id: String(index + 1), description })),
            verificationProcedure: { version: 1, steps: proposal.summary.acceptanceCriteria }, reason: epicReason(proposal) }, trackingIssue, measureWrite);
          progress = { ...progress, epicId: epic.id };
          await saveProgress(progress);
        }
        for (const goal of progress.goals) {
          progress = { ...progress, operation: 'goal' };
          await saveProgress(progress);
          await registerReservedGoal({
            ...goalContent(proposal, goal.acceptanceCriteriaIndices), cwd: goal.repositoryDirectory, id: goal.id,
            creationOrigin: 'director', directorProposal: { conversationId: proposal.directorConversationId, proposalId: proposal.proposalId, revision: proposal.revision },
            ...(decision.kind === 'goal' && trackingIssue !== undefined ? { trackingIssue } : {}),
          }, signal, measureWrite);
          progress = { ...progress, createdGoalIds: [...progress.createdGoalIds, goal.id] };
          await saveProgress(progress);
          if (progress.epicId !== undefined && assignment.kind === 'workspace') {
            progress = { ...progress, operation: 'member' };
            await saveProgress(progress);
            signal.throwIfAborted();
            await addEpicMember({ globalConfigDirectory: configDirectory, workspaceId: assignment.workspaceId, epicId: progress.epicId,
              member: { repositoryDirectory: goal.repositoryDirectory, goalId: goal.id }, reason: epicReason(proposal) }, measureWrite);
          }
        }
        progress = { ...progress, state: 'completed' };
        await saveProgress(progress);
        return progress;
      } catch (error) {
        progress = await reconcileRegistration(configDirectory, context, { ...progress, error: sanitizeSensitiveText(getErrorMessage(error)) });
        await saveProgress(progress);
        throw error;
      }
    }, { daemonSave: true });
  });
}
