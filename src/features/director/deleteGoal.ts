import { conversationId } from '../../infra/conversations/identity.js';
import { withRepositoryAssignmentLocks } from '../../infra/conversations/assignmentLock.js';
import { withManagerLifecycleLock } from '../../infra/conversations/managerLifecycleLock.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { deleteFinishedGoal } from '../../infra/goals/deletion.js';
import { DaemonRouting, routeAssignment } from '../daemon/routing.js';
import { ConversationError } from '../manager/conversationErrors.js';
import type { ConversationCommand } from '../manager/conversationPort.js';

type GoalTarget = Extract<ConversationCommand, { kind: 'delete_director_goal' }>['target'];

async function assignedRoute(routing: DaemonRouting, { managerId, repositoryDirectory }: GoalTarget) {
  const route = (await routing.routes()).find((entry) => entry.repositoryDirectory === repositoryDirectory);
  if (route === undefined || conversationId(routeAssignment(route)) !== managerId) throw new ConversationError('invalid_assignment');
  return route;
}

export async function deleteDirectorGoal(configDirectory: string, target: GoalTarget, signal: AbortSignal): Promise<void> {
  const { managerId, repositoryDirectory, goalId } = target;
  const routing = new DaemonRouting(configDirectory);
  const route = await assignedRoute(routing, target);
  signal.throwIfAborted();
  await deleteFinishedGoal(repositoryDirectory, goalId, configDirectory, route.workspaceId ?? undefined, {
    signal,
    withAssignmentLock: (remove) => withManagerLifecycleLock(configDirectory, managerId, signal, () =>
      withRepositoryAssignmentLocks(configDirectory, [repositoryDirectory], signal, async () => {
        const assignment = routeAssignment(await assignedRoute(routing, target));
        if (await new DirectorManagerStateStore(configDirectory).isFired(managerId)
          || !(await routing.display(assignment)).repositoryDirectories.includes(repositoryDirectory)) {
          throw new ConversationError('invalid_assignment');
        }
        signal.throwIfAborted();
        await remove();
      })),
  });
}
