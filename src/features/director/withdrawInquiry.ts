import { isDirectorHumanInstruction } from '../../core/daemon/directorAuthorization.js';
import type { DirectorInquiryWithdrawal } from '../../core/daemon/directorInquiry.js';
import type { AcceptedEvent } from '../../core/daemon/events.js';
import { FileEventStore } from '../../infra/daemon/eventStore.js';
import type { FileLockOptions } from '../../infra/daemon/fileLocks.js';
import type { MeasureSaveWrite } from '../../infra/daemon/lock.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { withManagerLifecycleLock } from '../../infra/conversations/managerLifecycleLock.js';
import { withRepositoryAssignmentLocks } from '../../infra/conversations/assignmentLock.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { GoalStore } from '../../infra/goals/store.js';
import { withdrawGoalQuestion } from '../../infra/goals/questions.js';
import { StandaloneInquiryStore } from '../../infra/goals/standalone-inquiries.js';
import type { Goal, GoalQuestion } from '../../infra/goals/schema.js';
import { DaemonRouting } from '../daemon/routing.js';

function findGoalQuestion(goal: Goal, questionId: string): GoalQuestion {
  const question = goal.questions?.find(({ id }) => id === questionId);
  if (question === undefined) throw new Error('Question does not exist');
  return question;
}

export async function withdrawDirectorManagerInquiry(
  configDirectory: string, { operationId, target }: DirectorInquiryWithdrawal, turn: AcceptedEvent, signal: AbortSignal,
  failIfAssignmentLocked: boolean,
): Promise<{ status: 'answered' | 'withdrawn' }> {
  if (!isDirectorHumanInstruction(turn)) throw new Error('Withdrawing a manager inquiry requires a human message turn');

  const relay = await new FileEventStore(configDirectory).readDirectorDelegationEvent(operationId, signal);
  if (relay?.conversationId !== target.managerId || relay.event.directorConversationId !== turn.conversationId
    || relay.event.origin !== 'human' || relay.event.humanInstructionAt === undefined
    || ('cwd' in target && relay.event.repositoryDirectory !== target.cwd)) {
    throw new Error('An accepted human instruction for the target manager and repository is required');
  }
  const instructionAt = Date.parse(relay.event.humanInstructionAt);
  const validate = (question: GoalQuestion): void => {
    signal.throwIfAborted();
    if (question.recipient !== 'human') throw new Error('The question is outside the human inquiry queue');
    if (question.createdAt !== undefined && instructionAt < Date.parse(question.createdAt)) {
      throw new Error('The human instruction predates this inquiry');
    }
  };

  const reason = `Superseded by human instruction relayed in operation ${operationId}`;
  const routing = new DaemonRouting(configDirectory);
  const lockOptions: FileLockOptions = { daemonSave: true, ...(failIfAssignmentLocked ? { failIfLocked: true } : {}) };
  const question = await withManagerLifecycleLock(configDirectory, target.managerId, signal, async (measureLifecycleWrite) => {
    const assignment = (await routing.assignments()).find((item) => conversationId(item) === target.managerId);
    if (assignment === undefined || assignment.kind === 'daemon') throw new Error('Manager is outside the daemon assignment');
    const cwd = 'cwd' in target ? target.cwd : assignment.kind === 'repository' ? assignment.repositoryDirectory : undefined;
    const withdraw = async (measureWrite: MeasureSaveWrite): Promise<GoalQuestion> => {
      if (await new DirectorManagerStateStore(configDirectory).isFired(target.managerId)
        || !await routing.permits(assignment, target.managerId)) throw new Error('Manager is outside the daemon assignment');
      if (!('cwd' in target)) {
        return new StandaloneInquiryStore(configDirectory, assignment).withdraw(target.inquiryId, reason, validate, measureWrite);
      }
      const assigned = await routing.display(assignment);
      if (!assigned.repositoryDirectories.includes(target.cwd)
        || !await routing.permits({ kind: 'repository', repositoryDirectory: target.cwd }, target.managerId)) {
        throw new Error('Repository is outside manager assignment');
      }
      const goal = await new GoalStore(target.cwd).update(target.goalId, (current) => {
        validate(findGoalQuestion(current, target.questionId));
        return withdrawGoalQuestion(current, target.questionId, reason);
      }, undefined, measureWrite);
      return findGoalQuestion(goal, target.questionId);
    };
    return cwd === undefined ? withdraw(measureLifecycleWrite)
      : withRepositoryAssignmentLocks(configDirectory, [cwd], signal, (measureAssignmentWrite) =>
        withdraw((write) => measureLifecycleWrite(() => measureAssignmentWrite(write))), lockOptions);
  }, lockOptions);
  if (question.status === 'pending') throw new Error('The inquiry is still pending');
  return { status: question.status };
}
