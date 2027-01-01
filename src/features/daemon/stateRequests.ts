import { realpath, stat } from 'node:fs/promises';
import { handoffDirectorGoal } from '../director/goalRegistration.js';
import { approveGoalRevision } from '../director/goalRevision.js';
import { DaemonEpicFiles } from '../../infra/daemon/epicFiles.js';
import { publishEpicEvents } from './epicEvents.js';
import { WaitCommandInputSchema } from '../../core/daemon/waitCommand.js';
import { isAbsolute, relative, sep } from 'node:path';
import type { DaemonWaitCommands } from './waitCommands.js';
import type { DaemonIngress, DaemonStateOwner } from '../../core/daemon/ports.js';
import type { DaemonStateReply } from '../../core/daemon/processProtocol.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { managerResultNotificationId, ManagerResultNotificationConflictError } from '../../infra/daemon/notifications.js';
import { DaemonPersistedFiles } from '../../infra/daemon/persistedFiles.js';
import { DaemonConversations } from './conversationState.js';
import { inquiryAnswerEvent } from './inquiryAnswerEvent.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { addDirectorManager, fireDirectorManager } from '../director/managerLifecycle.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { ManagerImageAttachments, managerImageDirectory } from '../manager/imageAttachments.js';
import { FileEventStore } from '../../infra/daemon/eventStore.js';
import { saveManagerGithubAccount } from '../../infra/config/global/managerGithubAccounts.js';
import { withManagerLifecycleLock } from '../../infra/conversations/managerLifecycleLock.js';
import { withManagerGithubAccount } from './githubAccount.js';

export function createDaemonStateRequests(options: {
  conversations: DaemonConversations;
  waitCommands?: DaemonWaitCommands;
  ingress: Pick<DaemonIngress, 'accept'>;
  connectedPorts(id: string): readonly string[];
}): DaemonStateOwner {
  const { conversations } = options;
  let directorOperation = Promise.resolve();
  const ordered = <T>(action: () => Promise<T>): Promise<T> => {
    const result = directorOperation.then(action);
    directorOperation = result.then(() => {}, () => {});
    return result;
  };
  const forbidden = (): DaemonStateReply => ({ kind: 'error', code: 'forbidden', message: 'Conversation is outside the current assignment' });
  return { async handle(turn, request, signal, context) {
    signal.throwIfAborted();
    if (request.kind === 'save_conversation') return conversations.store.save(turn, request.change, signal);
    const source = await conversations.store.read(turn.conversationId);
    if (request.kind === 'publish_epic_events') {
      const owner = source?.state.assignment;
      if (owner?.kind !== 'workspace' || owner.workspaceId !== request.workspaceId || !await conversations.routing.permits(owner, turn.conversationId)) return forbidden();
      const epic = await new DaemonEpicFiles(conversations.routing.directory).get(owner.workspaceId, request.epicId);
      signal.throwIfAborted();
      await publishEpicEvents(epic, options.ingress, request.reason);
      return { kind: 'epic_events_published' };
    }
    if (request.kind === 'wait_command') {
      const owner = source?.state.assignment;
      if (owner === undefined || owner.kind === 'daemon' || turn.conversationId !== conversationId(owner)
        || !await conversations.routing.permits(owner, turn.conversationId)) return forbidden();
      if (options.waitCommands === undefined) throw new Error('Wait commands are unavailable');
      const input = WaitCommandInputSchema.parse({ command: request.command, description: request.description, cwd: request.cwd,
        timeoutSeconds: request.timeoutSeconds, ...(request.goalId === undefined ? {} : { goalId: request.goalId }) });
      const assignment = await conversations.routing.display(owner);
      if (assignment.kind === 'daemon') return forbidden();
      const cwd = await realpath(input.cwd);
      let repositoryDirectory: string | undefined;
      for (const directory of assignment.repositoryDirectories) {
        let root: string;
        try { root = await realpath(directory); }
        catch (error) { if (hasCode(error, 'ENOENT')) continue; throw error; }
        const path = relative(root, cwd);
        if (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)) {
          repositoryDirectory = directory;
          break;
        }
      }
      if (repositoryDirectory === undefined) return forbidden();
      if (!(await stat(cwd)).isDirectory()) throw new Error('cwd must be a directory');
      const id = await withManagerGithubAccount(conversations.routing.directory, turn.conversationId,
        () => options.waitCommands!.register(turn.conversationId, repositoryDirectory, { ...input, cwd }, signal), signal);
      return { kind: 'wait_command_registered', id };
    }
    if (request.kind === 'publish_workspace_inquiry_answer') {
      const owner = source?.state.assignment;
      if (owner?.kind !== 'workspace' || turn.conversationId !== conversationId(owner)
        || !await conversations.routing.permits(owner, turn.conversationId)) return forbidden();
      const question = await new DaemonPersistedFiles(conversations.routing.directory).readWorkspaceInquiry(owner.workspaceId, request.questionId);
      if (question.status !== 'answered' || question.answer === undefined) return forbidden();
      signal.throwIfAborted();
      const id = `workspace-answer-${owner.workspaceId}-${question.id}`;
      const admission = await options.ingress.accept({ eventId: id, requestId: id, conversationId: turn.conversationId,
        occurredAt: question.answer.answeredAt, source: 'director',
        event: inquiryAnswerEvent(question.id, question.answer, question.body) });
      return { kind: 'event_accepted', admission };
    }
    if (source?.state.assignment.kind !== 'daemon' || turn.conversationId !== conversationId({ kind: 'daemon' })) return forbidden();
    if (request.kind === 'approve_goal_revision') {
      if (context?.kind !== 'human_approval' || context.proposalId !== request.proposalId
        || context.revision !== request.revision || context.occurredAt === undefined) return forbidden();
      return { kind: 'goal_revised', ...await approveGoalRevision(conversations, options.ingress, turn,
        request.proposalId, request.revision, context.occurredAt, signal) };
    }
    if (request.kind === 'handoff_director_goal') {
      if (context?.kind !== 'human_approval' || context.proposalId !== request.proposalId || context.revision !== request.revision) return forbidden();
      return { kind: 'event_accepted', admission: await handoffDirectorGoal(conversations, options.ingress, turn, request.proposalId, request.revision, signal, context.createIssue) };
    }
    if (request.kind === 'notify_director') {
      const managerResult = context?.kind === 'manager_result' ? context : undefined;
      const notificationId = managerResult === undefined ? request.notificationId : managerResultNotificationId(managerResult.operationId);
      // Reprocessing a result turn can find a notice already saved by an earlier attempt.
      const subject = managerResult === undefined || request.subject === undefined ? request.subject
        : { ...request.subject, key: notificationId };
      try {
        const saved = await conversations.notification(turn.conversationId, { id: notificationId, message: request.message,
          subject, turnOperationId: turn.operationId }, signal, managerResult === undefined ? undefined : 'match_content');
        return { kind: 'notification_saved', notificationId, saved };
      } catch (error) {
        if (!(error instanceof ManagerResultNotificationConflictError)) throw error;
        return { kind: 'error', code: 'forbidden', message: error.message };
      }
    }
    return ordered(async (): Promise<DaemonStateReply> => {
      signal.throwIfAborted();
      if (request.kind === 'add_director_manager' || request.kind === 'fire_director_manager' || request.kind === 'set_manager_github_account') {
        try {
          if (request.kind === 'add_director_manager') {
            return { kind: 'director_manager_added', ...await addDirectorManager(conversations, request.repositoryDirectories, signal,
              request.assignmentLockTiming,
              ...(request.githubAccount === undefined ? [] : [request.githubAccount])) };
          }
          if (request.kind === 'set_manager_github_account') return await withManagerLifecycleLock(conversations.routing.directory, request.managerId, signal, async (measureLifecycleWrite) => {
            const assignment = (await conversations.routing.assignments()).find((item) => conversationId(item) === request.managerId);
            if (assignment === undefined || assignment.kind === 'daemon'
              || await new DirectorManagerStateStore(conversations.routing.directory).isFired(request.managerId)) return forbidden();
            await saveManagerGithubAccount(conversations.routing.directory, request.managerId, request.githubAccount, signal, measureLifecycleWrite);
            return { kind: 'manager_github_account_set', managerId: request.managerId, githubAccount: request.githubAccount };
          }, { daemonSave: true });
          return { kind: 'director_manager_fired', ...await fireDirectorManager(conversations.routing, request.managerId, signal) };
        } catch (error) {
          signal.throwIfAborted();
          return { kind: 'error', code: 'forbidden', message: sanitizeSensitiveText(getErrorMessage(error)) };
        }
      }
      const target = await conversations.store.read(request.conversationId);
      if (target === undefined || target.state.assignment.kind === 'daemon'
        || !await conversations.routing.permits(target.state.assignment, request.conversationId)) return forbidden();
      if (await new DirectorManagerStateStore(conversations.routing.directory).isFired(request.conversationId)) return forbidden();
      signal.throwIfAborted();
      if (request.kind === 'get_delivery') return { kind: 'delivery', conversationId: request.conversationId,
        assignment: target.state.assignment, connectedPorts: [...options.connectedPorts(request.conversationId)] };
      if (request.repositoryDirectory !== undefined) {
        const assignment = await conversations.routing.display(target.state.assignment);
        if (!assignment.repositoryDirectories.includes(request.repositoryDirectory)) return forbidden();
      }
      signal.throwIfAborted();
      const accept = (text: string, imageAttachmentIds?: string[]) => options.ingress.accept({ eventId: request.eventId, requestId: request.requestId, conversationId: request.conversationId,
        occurredAt: request.occurredAt, source: 'director', event: { kind: 'director_message', directorConversationId: turn.conversationId, text, origin: request.origin,
          ...(imageAttachmentIds === undefined ? {} : { imageAttachmentIds }),
          ...(context?.kind === 'human_instruction' ? { humanInstructionAt: context.occurredAt } : {}),
          ...(request.repositoryDirectory === undefined ? {} : { repositoryDirectory: request.repositoryDirectory }) } });
      const ids = request.imageAttachmentIds;
      const admission = ids === undefined || ids.length === 0 ? await accept(request.text)
        : await new ManagerImageAttachments(new FileEventStore(conversations.routing.directory)).acceptTransfer(
          { cwd: await managerImageDirectory({ kind: 'daemon' }, conversations.routing.directory), conversationId: turn.conversationId },
          { cwd: await managerImageDirectory(target.state.assignment, conversations.routing.directory), conversationId: request.conversationId },
          request.text, ids, signal, accept);
      return { kind: 'event_accepted', admission };
    });
  } };
}
