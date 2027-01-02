import { terminateManagedProcesses } from '../../shared/utils/spawn.js';
import { tellDirectorManager } from '../director/tellManager.js';
import { createHash, randomUUID } from 'node:crypto';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { resolveCurrentManagerAssignment } from '../manager/assignment.js';
import { retirePendingPatrols } from './retirePatrols.js';
import { conversationId } from '../../infra/conversations/identity.js';
import type { TurnStart } from '../../core/daemon/messages.js';
import type { TurnBusiness, TurnIo } from './processRuntime.js';
import { createDaemonConversationRuntime } from '../director/conversationRuntime.js';
import { createConversationTurnService } from '../manager/conversationService.js';
import { prepareSharedServerPoolForForcedShutdown } from '../../infra/opencode/server-pool.js';
import { withdrawDirectorManagerInquiry } from '../director/withdrawInquiry.js';
import { changeDirectorGoalQuestionRoute } from '../director/goalQuestions.js';
import { assertDirectorManagerHumanMessage } from '../../core/daemon/directorAuthorization.js';

export async function createTurnBusiness(configDirectory: string, assignment: ConversationAssignment): Promise<TurnBusiness> {
  if (assignment.kind !== 'daemon') {
    const currentAssignment = await resolveCurrentManagerAssignment(assignment, configDirectory);
    for (const directory of currentAssignment.repositoryDirectories) retirePendingPatrols(directory);
  }
  let current: { input: TurnStart; io: TurnIo } | undefined;
  const runtime = createDaemonConversationRuntime(configDirectory, {
    async setQuestionRoute(target, route, origin) {
      if (current === undefined || current.input.state.assignment.kind !== 'daemon') throw new Error('Director turn required');
      return changeDirectorGoalQuestionRoute(configDirectory, target, route, origin, current.input.event, current.io.signal);
    },
    authorizeAddManager() {
      if (current === undefined || current.input.state.assignment.kind !== 'daemon') throw new Error('Director turn required');
      assertDirectorManagerHumanMessage(current.input.event.event);
    },
    async addManager(repositoryDirectories, signal, assignmentLockTiming, githubAccount) {
      const turn = current;
      if (turn === undefined || turn.input.state.assignment.kind !== 'daemon') throw new Error('Director turn required');
      const reply = await turn.io.request({ kind: 'add_director_manager', repositoryDirectories: [...repositoryDirectories], assignmentLockTiming,
        ...(githubAccount === undefined ? {} : { githubAccount }) }, signal);
      if (reply.kind === 'error') throw new Error(reply.message);
      if (reply.kind !== 'director_manager_added') throw new Error('Manager was not prepared');
      return { managerId: reply.managerId };
    },
    async setManagerGithubAccount(managerId, githubAccount, signal) {
      const turn = current;
      if (turn === undefined || turn.input.state.assignment.kind !== 'daemon') throw new Error('Director turn required');
      const reply = await turn.io.request({ kind: 'set_manager_github_account', managerId, githubAccount }, signal);
      if (reply.kind === 'error') throw new Error(reply.message);
      if (reply.kind !== 'manager_github_account_set' || reply.managerId !== managerId) throw new Error('Manager account was not saved');
      return { managerId: reply.managerId, githubAccount: reply.githubAccount };
    },
    async fireManager(managerId, signal) {
      const turn = current;
      if (turn === undefined || turn.input.state.assignment.kind !== 'daemon') throw new Error('Director turn required');
      const reply = await turn.io.request({ kind: 'fire_director_manager', managerId }, signal);
      if (reply.kind === 'error') throw new Error(reply.message);
      if (reply.kind !== 'director_manager_fired' || reply.managerId !== managerId) throw new Error('Manager was not fired');
      return { managerId: reply.managerId };
    },
    async tellManager(managerId, text, origin, cwd, imageAttachmentIds) {
      const turn = current;
      if (turn === undefined || turn.input.state.assignment.kind !== 'daemon') throw new Error('Director turn required');
      const reply = await turn.io.request({ kind: 'get_delivery', conversationId: managerId });
      if (reply.kind !== 'delivery' || reply.conversationId !== managerId || reply.assignment.kind === 'daemon'
        || conversationId(reply.assignment) !== managerId) throw new Error('Unknown manager delivery');
      return tellDirectorManager({ turn: turn.input.turn,
        bus: { request: (_turn, request, _signal) => turn.io.request(request) } }, managerId, text, origin, turn.io.signal, cwd, imageAttachmentIds);
    },
    async withdrawManagerInquiry(input, signal, failIfAssignmentLocked) {
      const turn = current;
      if (turn === undefined || turn.input.state.assignment.kind !== 'daemon') throw new Error('Director turn required');
      return withdrawDirectorManagerInquiry(configDirectory, input, turn.input.event, signal, failIfAssignmentLocked);
    },
    async notifyHuman(message, subject) {
      if (current === undefined) throw new Error('Active turn required');
      const notificationId = randomUUID();
      const reply = await current.io.request({ kind: 'notify_director', notificationId, message,
        ...(subject === undefined ? {} : { subject: { ...subject, key: createHash('sha256').update(subject.key).digest('hex') } }) });
      if (reply.kind === 'error') throw new Error(reply.message);
      if (reply.kind !== 'notification_saved') throw new Error('Director notification was not saved');
      return { id: reply.notificationId, message, ...(reply.saved === undefined ? {} : { saved: reply.saved }) };
    },
  });
  const service = createConversationTurnService(configDirectory, runtime);
  return {
    async execute(input, io) {
      current = { input, io };
      try { return await service.execute(input, io); }
      finally { current = undefined; }
    },
    async close() {
      const results = await Promise.allSettled([terminateManagedProcesses(), runtime.close(), prepareSharedServerPoolForForcedShutdown()]);
      const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : []);
      if (errors.length > 0) throw new AggregateError(errors, 'Turn business cleanup failed');
    },
  };
}

