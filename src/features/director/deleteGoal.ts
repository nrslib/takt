import { createHash } from 'node:crypto';
import { conversationId } from '../../infra/conversations/identity.js';
import { withRepositoryAssignmentLocks } from '../../infra/conversations/assignmentLock.js';
import { withManagerLifecycleLock } from '../../infra/conversations/managerLifecycleLock.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { deleteFinishedGoal } from '../../infra/goals/deletion.js';
import type { Goal } from '../../infra/goals/schema.js';
import { DaemonRouting, routeAssignment } from '../daemon/routing.js';
import { ConversationError } from '../manager/conversationErrors.js';
import type { ConversationCommand } from '../manager/conversationPort.js';

type GoalTarget = Extract<ConversationCommand, { kind: 'delete_director_goal' }>['target'];
type GoalDeletionOrigin = { kind: 'manager' } | { kind: 'director'; confirmation: string | undefined };

export class GoalDeletionConfirmationError extends Error {}

export function goalDeletionVersion(managerId: string, repositoryDirectory: string,
  goal: Pick<Goal, 'id' | 'status' | 'executionStatus' | 'title' | 'objective'>): string {
  const record = [managerId, repositoryDirectory, goal.id, goal.status, goal.executionStatus, goal.title, goal.objective];
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

async function assignedRoute(routing: DaemonRouting, { managerId, repositoryDirectory }: GoalTarget) {
  const route = (await routing.routes()).find((entry) => entry.repositoryDirectory === repositoryDirectory);
  if (route === undefined || conversationId(routeAssignment(route)) !== managerId) throw new ConversationError('invalid_assignment');
  return route;
}

export function deleteManagerGoal(configDirectory: string, target: GoalTarget, signal: AbortSignal): Promise<void> {
  return deleteAssignedGoal(configDirectory, target, signal, { kind: 'manager' });
}

export function deleteDirectorGoal(configDirectory: string, target: GoalTarget, signal: AbortSignal, confirmation?: string): Promise<void> {
  return deleteAssignedGoal(configDirectory, target, signal, { kind: 'director', confirmation });
}

async function deleteAssignedGoal(configDirectory: string, target: GoalTarget, signal: AbortSignal, origin: GoalDeletionOrigin): Promise<void> {
  const { managerId, repositoryDirectory, goalId } = target;
  const routing = new DaemonRouting(configDirectory);
  const route = await assignedRoute(routing, target);
  signal.throwIfAborted();
  const confirmation = origin.kind === 'director' ? origin.confirmation : undefined;
  await deleteFinishedGoal(repositoryDirectory, goalId, configDirectory, route.workspaceId ?? undefined, {
    signal,
    validateGoal: confirmation === undefined ? undefined : (goal) => {
      if (goalDeletionVersion(managerId, repositoryDirectory, goal) !== confirmation) throw new GoalDeletionConfirmationError();
    },
    withAssignmentLock: (remove) => withManagerLifecycleLock(configDirectory, managerId, signal, (measureLifecycleWrite) =>
      withRepositoryAssignmentLocks(configDirectory, [repositoryDirectory], signal, async (measureAssignmentWrite) => {
        const assignment = routeAssignment(await assignedRoute(routing, target));
        if ((origin.kind === 'director' && await new DirectorManagerStateStore(configDirectory).isFired(managerId))
          || !(await routing.display(assignment)).repositoryDirectories.includes(repositoryDirectory)) {
          throw new ConversationError('invalid_assignment');
        }
        signal.throwIfAborted();
        await remove((write) => measureLifecycleWrite(() => measureAssignmentWrite(write)));
      }, { daemonSave: true }), { daemonSave: true }),
  });
}
