import { literalConversationMessage } from '../../shared/conversations/message-attachment.js';
import { managerImageDirectory, resolveManagerImages } from './imageAttachments.js';
import { randomUUID } from 'node:crypto';
import type { MeasureSaveWrite } from '../../infra/daemon/lock.js';
import { realpath } from 'node:fs/promises';
import { FileEventStore } from '../../infra/daemon/eventStore.js';
import { DaemonNotifications } from '../../infra/daemon/notifications.js';
import { DaemonLogger } from '../../infra/daemon/logger.js';
import { reportDaemonError } from '../../infra/daemon/diagnostics.js';
import { DaemonEpicFiles } from '../../infra/daemon/epicFiles.js';
import { isDeepStrictEqual } from 'node:util';
import { buildManagerTurnPrompt } from './conversationPrompt.js';
import { eventGoalReference } from '../../core/daemon/events.js';
import type { TurnOutcome } from '../../core/daemon/messages.js';
import type { ConversationDisplayAssignment, OperationResult } from './conversationPort.js';
import type { ConversationAssignment, ConversationRecord, PendingSummary } from '../../infra/conversations/schema.js';
import type { TurnBusiness } from '../daemonTurn/processRuntime.js';
import { TurnConversationState } from '../daemonTurn/conversationState.js';
import { buildTurnBusinessContext } from '../daemonTurn/turnContext.js';
import type { ConversationRuntime } from './conversationRuntime.js';
import type { ManagerTurnInput } from './turnExecutor.js';
import type { IdentifiedToolActivityEvent } from '../../shared/tool-activity/types.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { withManagerLifecycleLock } from '../../infra/conversations/managerLifecycleLock.js';
import { resolveCurrentManagerAssignment, resolveAssignedProjectRoot, findAssignedGoalRepository } from './assignment.js';
import { validateManagerProposal, validateManagerSummary } from './turnResponse.js';
import { ConversationError, conversationErrorResult } from './conversationErrors.js';
import { answerConversationInquiry } from './conversationAnswers.js';
import { listDirectorManagers, resolveDirectorManager } from '../director/managers.js';
import { prepareGoalRevision } from '../director/goalRevision.js';
import { humanInquiryReminder } from '../director/humanInquiryReminder.js';
import { requireProposal, replaceProposal, proposalOperationError } from './conversationProposals.js';
import { CLEAR_COMMAND } from './conversationCommands.js';
import { GoalStore } from '../../infra/goals/store.js';
import type { Goal, ManagerGoalSummary } from '../../infra/goals/schema.js';
import { hasGoalRegistrationArtifacts, registerReservedGoal } from '../../infra/goals/service.js';
import { validateGoalBranchReferences } from '../../infra/goals/git.js';
import { setGoalExecutionStatus } from '../../infra/goals/execution.js';
import { deleteFinishedGoal } from '../../infra/goals/deletion.js';
import { deleteDirectorGoal, deleteManagerGoal, GoalDeletionConfirmationError } from '../director/deleteGoal.js';
import { TaskRunner } from '../../infra/task/runner.js';
import { ensureManagerRun } from './autoRun.js';
import { resolveConfigValue } from '../../infra/config/resolveConfigValue.js';
import { conversationDirectory } from './startupResolution.js';
import { notifyManagerTurnFailure } from './turnFailureNotification.js';
import { getLabel } from '../../shared/i18n/index.js';
import { resolveFormalSpecConfigurationWithoutPrompt } from '../interactive/taskInstructionFormat.js';
import { verifyQuintProposal } from './proposalFormalVerification.js';
import { reconcileLostRun } from '../daemonTurn/reconcileLostRun.js';
import { isGoalPatrolCandidate } from '../../infra/goals/activity.js';
import { readWatchTasks, type WatchTask } from '../daemon/watchers/state.js';
import { createLogger } from '../../shared/utils/debug.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { resolveManagerWorkspaceAccess, managerWorkspaceAccessNotice } from './workspaceAccess.js';
import { registerTrackingIssue } from './registrationIssue.js';
import { formatUnconfirmedIssue, IssueCreationUnconfirmedError } from './registrationIssueOutcome.js';

const log = createLogger('manager-conversation-service');

function nextRevision(revision: number): number {
  if (revision >= Number.MAX_SAFE_INTEGER) throw new ConversationError('operation_failed');
  return revision + 1;
}
async function resolveDirectorProposal(configDirectory: string, summary: ManagerGoalSummary & { managerId?: string; repositoryDirectory?: string },
  selected: PendingSummary | undefined): Promise<PendingSummary> {
  const { managerId, repositoryDirectory: requested, ...content } = summary;
  if (managerId === undefined || requested === undefined) throw new ConversationError('invalid_assignment');
  const manager = await resolveDirectorManager(configDirectory, managerId);
  const repositoryDirectory = await resolveAssignedProjectRoot(requested, manager);
  validateManagerProposal(content);
  validateGoalBranchReferences(repositoryDirectory, content.startBranch, content.integrationBranch);
  const { quint, alloy } = selected?.summary.specifications ?? {};
  const modelOverrides = { ...(quint === undefined ? {} : { quint }), ...(alloy === undefined ? {} : { alloy }) };
  return { proposalId: selected?.proposalId ?? randomUUID(), revision: selected === undefined ? 1 : nextRevision(selected.revision),
    repositoryDirectory, managerId, summary: quint === undefined && alloy === undefined ? content
      : { ...content, specifications: { ...content.specifications, ...modelOverrides } } };
}

function identityOf(assignment: Exclude<ConversationDisplayAssignment, { kind: 'daemon' }>): Exclude<ConversationAssignment, { kind: 'daemon' }>;
function identityOf(assignment: ConversationDisplayAssignment): ConversationAssignment;
function identityOf(assignment: ConversationDisplayAssignment): ConversationAssignment {
  if (assignment.kind === 'daemon') return { kind: 'daemon' };
  return assignment.kind === 'workspace' ? { kind: 'workspace', workspaceId: assignment.workspaceId }
    : { kind: 'repository', repositoryDirectory: assignment.repositoryDirectory };
}

async function registerManagerReservation(configDirectory: string, state: TurnConversationState, signal: AbortSignal,
  approval?: Extract<ConversationRecord['approvals'][number], { state: 'reserved' | 'registered' }>): Promise<TurnOutcome> {
  const recovery = state.current.registrationRecovery;
  const pending = approval === undefined ? recovery : state.current.proposals.find((value) => value.proposalId === approval.proposalId);
  const reservation = approval ?? recovery;
  if (pending === undefined || reservation === undefined) throw new ConversationError('registration_recovery');
  validateManagerSummary(pending.summary);
  nextRevision(state.current.revision);
  let currentApproval = approval;
  let reservationSaved = approval === undefined || state.current.approvals.some((value) => value.proposalId === approval.proposalId && value.state === 'reserved');
  try {
    if (new GoalStore(reservation.repositoryDirectory).find(reservation.goalId) === undefined) {
      validateGoalBranchReferences(reservation.repositoryDirectory, pending.summary.startBranch, pending.summary.integrationBranch);
    }
    if (approval === undefined) {
      // 旧形式から読んだ予約も、Git やゴールを変更する前に新形式で保存する。
      await state.save({ registrationRecovery: recovery });
    } else if (!reservationSaved) {
      await state.save({ approvals: [...state.current.approvals.filter((value) => value.proposalId !== approval.proposalId), approval] });
      reservationSaved = true;
    }
    signal.throwIfAborted();
    const repositoryDirectory = await realpath(reservation.repositoryDirectory);
    const repositoryManagerId = conversationId({ kind: 'repository', repositoryDirectory });
    const owner = state.current.assignment;
    if (owner.kind === 'daemon') throw new ConversationError('invalid_assignment');
    const register = async (measureWrite: MeasureSaveWrite) => {
      const trackingIssue = approval?.registrationIssue === undefined ? undefined : await registerTrackingIssue({
        configDirectory, owner, repositoryDirectory,
        registrationId: `${approval.proposalId}@${approval.revision}`,
        summary: pending.summary, signal, registrationIssue: approval.registrationIssue,
        save: async (registrationIssue) => {
          currentApproval = { ...approval, registrationIssue };
          await state.save({ approvals: [...state.current.approvals.filter((value) => value.proposalId !== approval.proposalId), currentApproval] });
        },
      });
      return registerReservedGoal({ ...pending.summary, creationOrigin: 'manager', cwd: repositoryDirectory, id: reservation.goalId,
        ...(trackingIssue === undefined ? {} : { trackingIssue }) }, signal, measureWrite);
    };
    const goal = await withManagerLifecycleLock(configDirectory, repositoryManagerId, signal, register, { daemonSave: true });
    const skippedTrackingIssue = currentApproval?.registrationIssue?.state === 'skipped' ? currentApproval.registrationIssue : undefined;
    return { kind: 'completed', result: { kind: 'goal_registered', goal,
      ...(skippedTrackingIssue === undefined ? {} : { skippedTrackingIssue: { targetUrl: skippedTrackingIssue.targetUrl, marker: skippedTrackingIssue.marker } }) }, change: state.change({
      ...(currentApproval === undefined ? { registrationRecovery: null }
        : { approvals: [...state.current.approvals.filter((value) => value.proposalId !== currentApproval?.proposalId), { ...currentApproval, state: 'registered' as const }] }),
      proposal: { revision: nextRevision(state.current.revision),
        proposals: state.current.proposals.filter(({ proposalId }) => proposalId !== approval?.proposalId) },
    }) };
  } catch (error) {
    if (reservationSaved && (currentApproval?.registrationIssue === undefined || currentApproval.registrationIssue.state === 'pending')) {
      try {
        if (!await hasGoalRegistrationArtifacts(reservation.repositoryDirectory, reservation.goalId)) {
          await state.save(approval === undefined ? { registrationRecovery: null }
            : { approvals: state.current.approvals.filter((value) => value.proposalId !== approval.proposalId) });
        }
      } catch (reconciliationError) {
        throw new Error(`Goal registration failed: ${String(error)}; reservation reconciliation failed: ${String(reconciliationError)}`, { cause: error });
      }
    }
    throw error;
  }
}

export function createConversationTurnService(configDirectory: string, runtime: ConversationRuntime): Pick<TurnBusiness, 'execute'> {
  const events = new FileEventStore(configDirectory);
  const notifications = new DaemonNotifications(configDirectory);
  return {
    async execute(input, io): Promise<TurnOutcome> {
      const state = new TurnConversationState(input.state, io);
      const storedEvent = input.event.event;
      const event = storedEvent.kind === 'human_command' && storedEvent.command.kind === 'message'
        ? { ...storedEvent, command: { ...storedEvent.command, text: literalConversationMessage(storedEvent.command.text) } } : storedEvent;
      const identity = input.state.assignment;
      const assignment: ConversationDisplayAssignment = identity.kind === 'daemon' ? { kind: 'daemon', repositoryDirectories: [] }
        : await resolveCurrentManagerAssignment(identity, configDirectory);
      if (conversationId(identityOf(assignment)) !== input.turn.conversationId) throw new ConversationError('invalid_assignment');
      const cwd = conversationDirectory(assignment, configDirectory);
      let language = resolveConfigValue(cwd, 'language');
      const priorPending = state.current.proposals[0] ?? null;
      const directorMessage = event.kind === 'director_message';
      const managerResult = event.kind === 'manager_result';
      const human = event.kind === 'human_command';
      const directorEventTurn = !human && assignment.kind === 'daemon';
      const patrol = event.kind === 'patrol';
      const command = human || event.kind === 'inquiry_answer' ? event.command
        : { kind: 'message' as const, text: directorMessage ? event.text : '' };
      const proposalBatch = command.kind === 'message' && command.requestProposalBatch === true;
      const directorProposalBatch = proposalBatch && assignment.kind === 'daemon';
      const managerProposalBatch = proposalBatch && assignment.kind !== 'daemon';
      const verify = human && command.kind === 'message' && command.text.trim() === '/verify' && assignment.kind !== 'daemon';
      const clear = human && command.kind === 'message' && command.text.trim() === CLEAR_COMMAND;
      const managerMessage = assignment.kind !== 'daemon' && command.kind === 'message' && !clear;
      const managerHumanInput = human && assignment.kind !== 'daemon' && event.speaker.namespace !== 'agent';
      const managerTuiHumanInput = managerHumanInput && input.event.source === 'tui';
      const managerProposalActions = managerHumanInput && command.kind === 'message' && !verify
        && (managerTuiHumanInput || command.goalProposalRequest !== undefined || command.proposalReference !== undefined);
      let result: OperationResult;
      let reference: ReturnType<typeof eventGoalReference>;
      let interruptedMessageDelivered = false;
      let verificationMessage: string | undefined;
      let promptEvent = event;
      try {
        io.signal.throwIfAborted();
        if (event.kind === 'director_inquiry_reminder') {
          if (assignment.kind !== 'daemon' || input.event.source !== 'watcher') throw new ConversationError('invalid_assignment');
          const message = await humanInquiryReminder(configDirectory, event, notifications, language, io.signal).catch((error: unknown) => {
            if (!io.signal.aborted) reportDaemonError(new Error('Cannot read the Director inquiry reminder: ' + getErrorMessage(error)));
            return undefined;
          });
          io.signal.throwIfAborted();
          return { kind: 'completed', result: message === undefined ? { kind: 'notice', message: '' } : { kind: 'reply', message } };
        }
        if (command.kind === 'message' && (command.requestProposal === true || proposalBatch || command.goalProposalRequest !== undefined)
          && (!human || event.speaker.namespace === 'agent' || command.requestProposal !== true
            || proposalBatch && command.proposalReference !== undefined
            || managerProposalBatch && command.goalProposalRequest?.mode !== 'batch')) throw new ConversationError('invalid_input');
        if (command.kind === 'delete_director_goal') {
          if (assignment.kind !== 'daemon' || event.kind !== 'human_command' || input.event.source !== 'tui'
            || event.speaker.namespace === 'agent') throw new ConversationError('invalid_input');
          await deleteDirectorGoal(configDirectory, command.target, io.signal, command.confirmation);
          return { kind: 'completed', result: { kind: 'notice',
            message: getLabel('manager.goalDeleted', language, { goalId: command.target.goalId }) } };
        }
        if (managerResult && assignment.kind !== 'daemon') throw new ConversationError('invalid_assignment');
        if ((command.kind === 'approve_summary' || command.kind === 'dismiss_summary' || command.kind === 'propose_summary'
          || command.kind === 'verify_summary_quint')
          && command.conversationId !== input.turn.conversationId) throw new ConversationError('invalid_assignment');
        if (event.kind === 'epic_verification_result' || event.kind === 'epic_completed') {
          if (assignment.kind !== 'workspace' || assignment.workspaceId !== event.workspaceId) throw new ConversationError('invalid_assignment');
          return { kind: 'completed', result: { kind: 'notice', message: '' } };
        }
        const candidate = eventGoalReference(event);
        if (candidate !== undefined && !assignment.repositoryDirectories.includes(candidate.repositoryDirectory)) throw new ConversationError('invalid_assignment');
        reference = candidate;
        if (patrol) {
          if (event.workspaceId !== undefined && (assignment.kind !== 'workspace' || assignment.workspaceId !== event.workspaceId)) throw new ConversationError('invalid_assignment');
          const reads = await Promise.allSettled(event.goalIds.map(async (id) => {
            if (event.repositoryDirectory === undefined) throw new ConversationError('invalid_assignment');
            return new GoalStore(event.repositoryDirectory).find(id);
          }));
          // 仕上げタスクを確認できない場合は、従来どおり人のマージ待ちとして扱う。
          let tasks: readonly WatchTask[] = [];
          try { if (event.repositoryDirectory !== undefined) tasks = await readWatchTasks(event.repositoryDirectory); }
          catch {
            io.signal.throwIfAborted();
            // 読取失敗は見回り対象の選定側が知らせるため、ターン内では通知しない。
          }
          io.signal.throwIfAborted();
          // 見回りを受け付けた後に人が消したゴールは、読めないゴールとしても扱わずに外す。
          const goals = reads.flatMap((read) => read.status === 'fulfilled' && read.value !== undefined ? [read.value] : []);
          const unreadableGoalIds = event.goalIds.filter((_id, index) => reads[index]!.status === 'rejected');
          const patrolEvent = { ...event,
            goalIds: goals.filter((goal) => isGoalPatrolCandidate(goal, tasks)).map((goal) => goal.id),
            ...(unreadableGoalIds.length === 0 ? {} : { unreadableGoalIds }) };
          const epicIds: string[] = [];
          if (event.workspaceId !== undefined) {
            for await (const epic of new DaemonEpicFiles(configDirectory).list(event.workspaceId)) {
              if (epic.status === 'active' && event.epicIds?.includes(epic.id)) epicIds.push(epic.id);
            }
          }
          if (patrolEvent.goalIds.length === 0 && unreadableGoalIds.length === 0 && epicIds.length === 0) return { kind: 'completed', result: { kind: 'notice', message: '' } };
          if (event.epicIds !== undefined) patrolEvent.epicIds = epicIds;
          promptEvent = patrolEvent;
        }
        if (event.kind === 'watch_observation' && event.observation.kind === 'run_process_lost') {
          reconcileLostRun(event.observation, io.signal);
          return { kind: 'completed', result: { kind: 'notice', message: '' } };
        }
        if (event.kind === 'wait_command_completed' && event.goalId !== undefined
          && new GoalStore(event.repositoryDirectory).find(event.goalId) === undefined) {
          // 消したゴールの待ちは cancelled で止まる。その完了を AI のターンに渡さない。
          log.info('Discarded a wait command completion for a deleted goal', { goalId: event.goalId });
          return { kind: 'completed', result: { kind: 'notice', message: '' } };
        }
        let eventGoal: { repositoryDirectory: string; goal: Goal } | undefined;
        if (reference?.goalId !== undefined && reference.goalId !== null) {
          const goal = new GoalStore(reference.repositoryDirectory).find(reference.goalId);
          if (goal === undefined) {
            // 削除前に受け付けたイベントが、人が消したゴールを指して後から届く。
            log.info('Discarded an event for a deleted goal', { kind: event.kind, goalId: reference.goalId });
            return { kind: 'completed', result: { kind: 'notice', message: '' } };
          }
          eventGoal = { repositoryDirectory: reference.repositoryDirectory, goal };
        }
        if (eventGoal?.goal.executionStatus === 'paused' && (event.kind === 'task_completed' || event.kind === 'task_failed')) {
          return { kind: 'deferred' };
        }
        if ((eventGoal?.goal.executionStatus === 'paused' || eventGoal?.goal.executionStatus === 'aborted') && event.kind !== 'goal_revised') {
          return { kind: 'completed', result: { kind: 'notice', message: getLabel(eventGoal.goal.executionStatus === 'paused'
            ? 'manager.goalPaused' : 'manager.goalAborted', language, { goalId: eventGoal.goal.id }) } };
        }
        if (identity.kind === 'daemon' && !['message', 'answer_question', 'approve_summary', 'dismiss_summary', 'verify_summary_quint'].includes(command.kind)) throw new ConversationError('invalid_input');
        const recoveryGoal = event.kind === 'goal_registered' || event.kind === 'task_completed' || event.kind === 'task_failed'
          ? candidate : undefined;
        const decisionProposalId = assignment.kind !== 'daemon' && (command.kind === 'approve_summary' || command.kind === 'dismiss_summary')
          ? command.proposalId : undefined;
        const reserved = state.current.approvals.find((value) => {
          if (value.state !== 'reserved') return false;
          if (recoveryGoal !== undefined) {
            return value.repositoryDirectory === recoveryGoal.repositoryDirectory && value.goalId === recoveryGoal.goalId;
          }
          return decisionProposalId === undefined || value.proposalId === decisionProposalId;
        });
        if (state.current.registrationRecovery !== undefined) {
          if (clear || !human || event.speaker.namespace === 'agent' || command.kind !== 'message') throw new ConversationError('registration_recovery');
          if (!assignment.repositoryDirectories.includes(state.current.registrationRecovery.repositoryDirectory)) throw new ConversationError('invalid_assignment');
          return await registerManagerReservation(configDirectory, state, io.signal);
        }
        if (!managerResult && reserved?.state === 'reserved'
          && (command.kind !== 'approve_summary' || command.proposalId !== reserved.proposalId || command.revision !== reserved.revision)) {
          if (reserved.registrationIssue?.state === 'started') throw new IssueCreationUnconfirmedError(reserved.registrationIssue);
          throw new ConversationError('registration_recovery');
        }
        const proposalReference = human && command.kind === 'message' ? command.proposalReference : undefined;
        const goalRevisionTarget = command.kind === 'message' ? command.goalRevisionTarget : undefined;
        if (goalRevisionTarget !== undefined && (!human || assignment.kind !== 'daemon' || input.event.source !== 'tui'
          || event.speaker.namespace === 'agent')) throw new ConversationError('invalid_input');
        if (proposalReference !== undefined && (input.event.source !== 'tui' || !human || event.speaker.namespace === 'agent')) {
          throw new ConversationError('invalid_input');
        }
        const attachedProposal = proposalReference === undefined ? undefined
          : requireProposal(state.current, proposalReference.proposalId, proposalReference.revision);
        if (attachedProposal !== undefined && assignment.kind !== 'daemon'
          && (!assignment.repositoryDirectories.includes(attachedProposal.repositoryDirectory)
            || attachedProposal.managerId !== undefined && attachedProposal.managerId !== input.turn.conversationId)) throw new ConversationError('invalid_assignment');
        if (clear) {
          return { kind: 'completed', result: { kind: 'notice', message: getLabel('manager.conversation.cleared', language) },
            change: state.change({ session: { ...state.current.session, sessionId: null,
              imageAttachmentIds: [] }, interruptedMessage: null,
              ...(state.current.interruptedImageAttachmentIds === undefined ? {} : { interruptedImageAttachmentIds: [] }) }) };
        }
        const agentOverrides = human && !('inheritAgentOverrides' in command && command.inheritAgentOverrides === true)
          ? event.agentOverrides : state.current.session.agentOverrides;
        if (human && command.kind === 'verify_summary_quint') {
          if (event.speaker.namespace === 'agent') throw new ConversationError('invalid_input');
          const selected = requireProposal(state.current, command.proposalId, command.revision);
          let target = assignment;
          if (assignment.kind === 'daemon') {
            if (selected.managerId === undefined) throw new ConversationError('invalid_assignment');
            target = await resolveDirectorManager(configDirectory, selected.managerId);
          }
          if (target.kind === 'daemon') throw new ConversationError('invalid_assignment');
          const repository = await resolveAssignedProjectRoot(selected.repositoryDirectory, target);
          if (repository !== selected.repositoryDirectory) throw new ConversationError('invalid_assignment');
          const verificationResult = await verifyQuintProposal(selected, {
            cwd, language, signal: io.signal, overrides: agentOverrides, repair: input.event.source === 'tui',
          });
          io.signal.throwIfAborted();
          const { kind, message } = verificationResult;
          if (kind === 'reported') return { kind: 'completed', result: { kind: 'reply', message } };
          if (kind !== 'passed') {
            return { kind: 'completed', result: { kind: 'error', code: `quint_${kind}`,
              message: [getLabel(`manager.verifyProposalQuintOutcome.${kind}`, language), message].join('\n\n') } };
          }
          const { verified } = verificationResult;
          const revision = nextRevision(state.current.revision);
          const proposal = { ...selected, revision: assignment.kind === 'daemon' ? nextRevision(selected.revision) : revision,
            summary: { ...selected.summary, specifications: { ...selected.summary.specifications, ...verified } } };
          return { kind: 'completed', result: { kind: 'reply', message: [
            message, getLabel('manager.verifyProposalQuintAdded', language, { revision: String(proposal.revision) }),
          ].join('\n\n') }, change: state.change({ proposal: { revision, proposals: replaceProposal(state.current, proposal, false) } }),
          ...(assignment.kind === 'daemon' ? { proposalEvent: { proposals: [proposal], message: getLabel('director.proposalUpdated', language,
            { id: proposal.proposalId, revision: String(proposal.revision), objective: proposal.summary.objective }) } } : {}) };
        }
        let verification: ManagerTurnInput['verify'];
        let verificationProposal: PendingSummary | null = null;
        if (verify) {
          const proposals = state.current.proposals;
          const repositories = new Set(proposals.length === 0 ? assignment.repositoryDirectories : proposals.map(({ repositoryDirectory }) => repositoryDirectory));
          const verificationRepository = attachedProposal?.repositoryDirectory
            ?? (repositories.size === 1 ? repositories.values().next().value : undefined);
          if (verificationRepository === undefined) {
            const guidance = proposals.length === 0 ? 'manager.verifyRepositoryRequired' : 'manager.verifyProposalSelectionRequired';
            return { kind: 'completed', result: { kind: 'reply', message: getLabel(guidance, language) } };
          }
          if (!assignment.repositoryDirectories.includes(verificationRepository)) throw new ConversationError('invalid_assignment');
          verificationProposal = attachedProposal ?? (proposals.length === 1 ? priorPending : null);
          verification = { repositoryDirectory: verificationRepository,
            ...resolveFormalSpecConfigurationWithoutPrompt(verificationRepository) };
          if (!verification.mode) return { kind: 'completed', result: {
            kind: 'reply', message: getLabel('interactive.ui.verifyUnavailable', language),
          } };
        }
        if (human && command.kind === 'dismiss_summary') {
          const selected = requireProposal(state.current, command.proposalId, command.revision);
          const message = getLabel('manager.conversation.dismissed', language);
          return { kind: 'completed', result: { kind: 'notice', message },
            ...(assignment.kind === 'daemon' ? { proposalEvent: { proposals: [], message } } : {}),
            change: state.change({ proposal: { revision: nextRevision(state.current.revision),
              proposals: state.current.proposals.filter((value) => value.proposalId !== selected.proposalId) },
              approvals: [...state.current.approvals, { state: 'dismissed', proposalId: selected.proposalId,
                revision: selected.revision, repositoryDirectory: selected.repositoryDirectory,
                ...(selected.managerId === undefined ? {} : { managerId: selected.managerId }) }] }) };
        }
        if (human && !managerTuiHumanInput && !managerProposalActions && assignment.kind !== 'daemon' && command.kind === 'message'
          && !verify && attachedProposal === undefined && (priorPending === null || command.requestProposal === true)) {
          await state.save({ proposal: { revision: nextRevision(state.current.revision), proposals: [] } });
        }
        if (assignment.kind !== 'daemon' && command.kind === 'propose_summary') {
          if (priorPending !== null) throw new ConversationError('proposal_pending');
          const requested = command.repositoryDirectory
            ?? (assignment.kind === 'repository' ? assignment.repositoryDirectory : undefined);
          if (requested === undefined) throw new ConversationError('invalid_assignment');
          const repositoryDirectory = await resolveAssignedProjectRoot(requested, assignment);
          if (!assignment.repositoryDirectories.includes(repositoryDirectory)) throw new ConversationError('invalid_assignment');
          validateManagerProposal(command.summary);
          validateGoalBranchReferences(repositoryDirectory, command.summary.startBranch, command.summary.integrationBranch);
          const revision = nextRevision(state.current.revision);
          await state.save({ proposal: { revision,
            proposals: [{ proposalId: randomUUID(), revision, repositoryDirectory, summary: command.summary }] } });
          return { kind: 'completed', result: { kind: 'proposal_created', proposal: { revision, repositoryDirectory },
            message: getLabel('manager.conversation.proposed', language) } };
        }
        if (human && command.kind === 'approve_summary') {
          const existing = state.current.approvals.find((value) => value.proposalId === command.proposalId);
          if (assignment.kind === 'daemon') {
            if (existing?.state === 'revised') return { kind: 'completed', result: { kind: 'notice', message: getLabel('director.goalRevised', language) } };
            const selected = requireProposal(state.current, command.proposalId, command.revision);
            const revision = nextRevision(state.current.revision);
            if (selected.goalRevision !== undefined) {
              if (selected.managerId === undefined) throw new ConversationError('invalid_assignment');
              const reply = await io.request({ kind: 'approve_goal_revision', proposalId: command.proposalId, revision: command.revision });
              if (reply.kind !== 'goal_revised') throw new Error(reply.kind === 'error' ? reply.message : 'Goal revision failed');
              const message = getLabel(reply.notificationPending ? 'director.goalRevisionPending' : 'director.goalRevised', language);
              return { kind: 'completed', result: { kind: 'notice', message }, proposalEvent: { proposals: [], message },
                change: state.change({ approvals: [...state.current.approvals, { state: 'revised', proposalId: selected.proposalId,
                  revision: selected.revision, managerId: selected.managerId, goalId: reply.goalId, repositoryDirectory: selected.repositoryDirectory }],
                  proposal: { revision, proposals: state.current.proposals.filter((value) => value.proposalId !== selected.proposalId) } }) };
            }
            const reply = await io.request({ kind: 'handoff_director_goal', proposalId: command.proposalId, revision: command.revision });
            if (reply.kind !== 'event_accepted' || reply.admission.kind !== 'accepted') throw new Error('Director proposal handoff failed');
            if (selected.managerId === undefined) throw new ConversationError('invalid_assignment');
            const message = getLabel('director.goalHandedOff', language, { id: reply.admission.operationId });
            return { kind: 'completed', result: { kind: 'goal_handed_off', revision: command.revision,
              managerId: selected.managerId, operationId: reply.admission.operationId, message },
              proposalEvent: { proposals: [], message },
              change: state.change({ approvals: [...state.current.approvals, { state: 'handed_off', proposalId: selected.proposalId,
                revision: command.revision, managerId: selected.managerId, operationId: reply.admission.operationId,
                repositoryDirectory: selected.repositoryDirectory }],
                proposal: { revision, proposals: state.current.proposals.filter((value) => value.proposalId !== selected.proposalId) } }) };
          }
          if (existing?.state === 'handed_off' || existing?.state === 'dismissed' || existing?.state === 'revised') throw new ConversationError('invalid_assignment');
          const issue = existing?.registrationIssue;
          const explicitSkip = command.createIssue === false;
          if (issue?.state === 'started' && !explicitSkip) throw new IssueCreationUnconfirmedError(issue);
          if (existing !== undefined && (issue !== undefined) !== (command.createIssue === true)
            && !(explicitSkip && issue !== undefined && issue.state !== 'created')) {
            throw new ConversationError('registration_recovery');
          }
          if (command.requirePending) requireProposal(state.current, command.proposalId, command.revision);
          if (existing?.revision === command.revision && existing.state === 'registered') {
            if (!assignment.repositoryDirectories.includes(existing.repositoryDirectory)) throw new ConversationError('invalid_assignment');
            result = { kind: 'goal_registered', goal: await new GoalStore(existing.repositoryDirectory).get(existing.goalId) };
          } else {
            const selected = requireProposal(state.current, command.proposalId, command.revision);
            if (!assignment.repositoryDirectories.includes(selected.repositoryDirectory)
              || selected.managerId !== undefined && selected.managerId !== input.turn.conversationId) throw new ConversationError('invalid_assignment');
            let reservation = existing?.revision === command.revision ? existing
              : { state: 'reserved' as const, proposalId: command.proposalId, revision: command.revision, goalId: randomUUID(), repositoryDirectory: selected.repositoryDirectory,
                ...(command.createIssue === true ? { registrationIssue: { state: 'pending' as const } } : {}),
                ...(selected.managerId === undefined ? {} : { managerId: selected.managerId }) };
            if (explicitSkip && (issue?.state === 'started' || issue?.state === 'pending')) {
              reservation = { ...reservation, registrationIssue: issue.state === 'started' ? { ...issue, state: 'skipped' } : undefined };
              await state.save({ approvals: [...state.current.approvals.filter((value) => value.proposalId !== reservation.proposalId), reservation] });
            }
            return await registerManagerReservation(configDirectory, state, io.signal, reservation);
          }
        } else if (command.kind === 'message') {
          const resolved = await runtime.resolve(assignment, io.signal, agentOverrides);
          try {
            if (!patrol) {
              const changed = state.current.session.provider !== resolved.provider || state.current.session.model !== resolved.model
                || state.current.session.contextKey !== undefined && state.current.session.contextKey !== resolved.contextKey
                || resolved.provider === 'codex' && state.current.session.contextKey === undefined && state.current.session.sessionId !== null;
              // Codex の旧状態は固定 developer 契約を持たないため、fingerprint がなければ再開しない。
              if (changed || state.current.session.contextKey === undefined || !isDeepStrictEqual(state.current.session.agentOverrides, agentOverrides)) {
                await state.save({ session: { provider: resolved.provider, model: resolved.model,
                  sessionId: changed ? null : state.current.session.sessionId,
                  ...(changed ? { imageAttachmentIds: [] }
                    : state.current.session.imageAttachmentIds === undefined ? {} : { imageAttachmentIds: state.current.session.imageAttachmentIds }),
                  contextKey: resolved.contextKey,
                  ...(agentOverrides === undefined ? {} : { agentOverrides }) } });
              }
            }
            language = resolved.language;
            const workspaceAccess = resolved.provider === 'opencode' && assignment.kind !== 'daemon'
              ? resolveManagerWorkspaceAccess(input.turn.conversationId, assignment.repositoryDirectories) : undefined;
            const businessContext = assignment.kind === 'daemon' ? '' : await buildTurnBusinessContext(
              assignment, verify ? verificationProposal : priorPending, configDirectory);
            const interruptedMessage = patrol || managerResult ? null : state.current.interruptedMessage;
            const question = event.kind === 'inquiry_answered'
              ? eventGoal?.goal.questions?.find(({ id }) => id === event.questionId)?.body : undefined;
            const imageIds = [...new Set([
              ...(human && command.kind === 'message' ? command.imageAttachmentIds ?? [] : []),
              ...(directorMessage ? event.imageAttachmentIds ?? [] : []),
              ...(patrol || verify || managerResult ? [] : state.current.interruptedImageAttachmentIds ?? []),
            ])];
            const imageAttachments = imageIds.length === 0 ? [] : await resolveManagerImages(
              await managerImageDirectory(identity, configDirectory), input.turn.conversationId, imageIds);
            if (!patrol && imageIds.length > 0 && (assignment.kind === 'daemon' || state.current.session.imageAttachmentIds !== undefined)) {
              await state.save({ session: { ...state.current.session,
                imageAttachmentIds: [...new Set([...(state.current.session.imageAttachmentIds ?? []), ...imageIds])] } });
            }
            const managerResultContext = input.managerResultCandidates === undefined ? {}
              : await events.readPendingDirectorResults(input.managerResultCandidates, io.signal).then(
                (availableManagerResults) => ({ availableManagerResults }),
                async (error: unknown) => {
                  io.signal.throwIfAborted();
                  const message = sanitizeSensitiveText(`Cannot read saved manager results: ${getErrorMessage(error)}`);
                  await new DaemonLogger(configDirectory).write('error', message).catch(reportDaemonError);
                  io.signal.throwIfAborted();
                  return { managerResultLookupFailed: true as const };
                },
              );
            const prompt = buildManagerTurnPrompt({
              ...managerResultContext, attachedProposal,
              ...(human && assignment.kind === 'daemon' ? { directorProposals: state.current.proposals } : {}),
              ...(managerProposalActions ? { managerProposals: state.current.proposals } : {}),
              ...(imageAttachments.length === 0 ? {} : { imageAttachments }), lang: language, event: promptEvent, question,
              interruptedMessage: verify ? null : interruptedMessage });
            const output = await resolved.executor.execute({
              prompt,
              ...(event.kind === 'director_message' && event.registration !== undefined
                ? { directorRegistration: { operationId: input.turn.operationId, proposal: event.registration } } : {}),
              ...(directorEventTurn ? { eventTurn: true } : {}),
              ...(directorProposalBatch ? { directorProposalBatch: true } : {}),
              ...(managerProposalBatch ? { managerProposalBatch: true } : {}),
              ...(managerProposalActions ? { proposalActions: true } : {}),
              ...(workspaceAccess === undefined ? {} : { openCodeWorkspaceAccess: workspaceAccess.access }),
              ...(imageAttachments.length === 0 ? {} : { imageAttachments }),
              requestDaemon: io.request,
              operationId: input.turn.operationId,
              ...(verification === undefined ? {} : { verify: verification }),
              sessionId: patrol ? undefined : state.current.session.sessionId ?? undefined,
              assignment: assignment.kind === 'daemon' ? undefined : identityOf(assignment),
              abortSignal: io.signal,
              onActivity: (activity) => io.progress(activity),
              ...(directorEventTurn ? {} : { onText: (message: string) => io.progress({ kind: 'turn_text', message }) }),
              onToolEvent: (event) => {
                if (event.toolActivity === undefined || event.data.id === undefined || event.data.id === '') throw new Error('Missing tool call identity');
                return io.progress({ kind: 'tool_event', eventId: randomUUID(), ...(managerResult ? { transcriptSummaryOnly: true } : {}), event: {
                  ...event, toolActivity: { ...event.toolActivity, operationId: input.turn.operationId, generation: input.turn.generation },
                } as IdentifiedToolActivityEvent });
              },
              patrol,
              recovery: { context: businessContext, invalidateSession: () => state.save({ session: { ...state.current.session, sessionId: null,
                imageAttachmentIds: [] } }) },
            });
            if (verify) verificationMessage = output.message;
            interruptedMessageDelivered = interruptedMessage != null && !verify;
            io.signal.throwIfAborted();
            const latest = assignment.kind === 'daemon' ? assignment
              : await resolveCurrentManagerAssignment(identityOf(assignment), configDirectory);
            const sameAssignment = conversationId(identityOf(latest)) === input.turn.conversationId;
            if (!sameAssignment) {
              io.progress(getLabel('manager.conversation.assignment_changed', language));
              if (managerProposalBatch) throw new ConversationError('invalid_assignment');
            }
            let pending: PendingSummary | null = null;
            let proposals = state.current.proposals;
            let proposalRevision = state.current.revision;
            let proposalEvent: Extract<TurnOutcome, { kind: 'completed' }>['proposalEvent'];
            const action = output.proposalAction;
            if (!human && (output.summary !== null || action != null)) throw new Error('Event turns cannot propose a registration');
            if (managerProposalActions && (action?.kind === 'create_revision'
              || output.summary !== null && action == null)) throw new ConversationError('invalid_input');
            if (action?.kind === 'create_batch') {
              if (!proposalBatch || output.summary !== null || action.summaries.length === 0) throw new ConversationError('invalid_input');
              const created: PendingSummary[] = [];
              for (const summary of action.summaries) {
                io.signal.throwIfAborted();
                let proposal: PendingSummary;
                if (assignment.kind === 'daemon') {
                  proposal = await resolveDirectorProposal(configDirectory, summary, undefined);
                } else {
                  const { managerId, repositoryDirectory: requested, ...content } = summary;
                  if (managerId !== undefined && managerId !== input.turn.conversationId) throw new ConversationError('invalid_assignment');
                  const target = requested ?? (assignment.kind === 'repository' ? assignment.repositoryDirectory : undefined);
                  if (target === undefined) throw new ConversationError('invalid_assignment');
                  const repositoryDirectory = await resolveAssignedProjectRoot(target, assignment);
                  if (!latest.repositoryDirectories.includes(repositoryDirectory)) throw new ConversationError('invalid_assignment');
                  validateManagerProposal(content);
                  validateGoalBranchReferences(repositoryDirectory, content.startBranch, content.integrationBranch);
                  proposalRevision = nextRevision(proposalRevision);
                  proposal = { proposalId: randomUUID(), revision: proposalRevision, repositoryDirectory,
                    managerId: input.turn.conversationId, summary: content };
                }
                proposals = replaceProposal({ proposals, approvals: state.current.approvals }, proposal, true);
                created.push(proposal);
              }
              io.signal.throwIfAborted();
              proposalEvent = { proposals: created, message: created.map((proposal) => getLabel('director.proposalCreated', language,
                { id: proposal.proposalId, revision: String(proposal.revision), objective: proposal.summary.objective })).join('\n') };
            } else if (proposalBatch && (output.summary !== null || action != null)) {
              throw new ConversationError('invalid_input');
            } else if (human && (assignment.kind === 'daemon' || managerProposalActions) && action != null) {
              if (action.kind === 'redisplay') {
                if (output.summary !== null) throw new ConversationError('invalid_input');
                const [first] = proposals;
                let reopen: PendingSummary | undefined;
                if (managerTuiHumanInput) reopen = attachedProposal ?? first;
                else if (sameAssignment && input.event.source === 'slack' && command.goalProposalRequest?.mode === 'single'
                  && proposals.length === 1 && first !== undefined && latest.repositoryDirectories.includes(first.repositoryDirectory)
                  && (first.managerId === undefined || first.managerId === input.turn.conversationId)) reopen = first;
                proposalEvent = { proposals, message: proposals.length === 0 ? output.message
                  : proposals.map((value) => `${value.proposalId} (v${value.revision}): ${value.summary.objective}`).join('\n'),
                ...(reopen === undefined ? {} : { reopenProposal: { proposalId: reopen.proposalId, revision: reopen.revision } }) };
              } else {
                if (output.summary === null || action.kind !== 'revise' && !command.requestProposal) throw new ConversationError('invalid_input');
                if (goalRevisionTarget !== undefined
                  && (action.kind !== 'create_revision' || action.goalId !== goalRevisionTarget.goalId)) {
                  throw new ConversationError('invalid_input');
                }
                const selected = action.kind === 'revise' ? requireProposal(state.current, action.proposalId, action.revision) : undefined;
                if (assignment.kind !== 'daemon' && selected === undefined && proposals.length !== 0 && command.goalProposalRequest === undefined) throw new ConversationError('proposal_pending');
                if (attachedProposal !== undefined && selected?.proposalId !== attachedProposal.proposalId) {
                  throw new ConversationError('invalid_input');
                }
                const { managerId: requestedManager, repositoryDirectory: requested, ...content } = output.summary;
                if (assignment.kind === 'daemon' && requested === undefined) throw new ConversationError('invalid_assignment');
                const managerId = assignment.kind === 'daemon' ? requestedManager : input.turn.conversationId;
                if (managerId === undefined || assignment.kind !== 'daemon' && requestedManager !== undefined && requestedManager !== managerId) {
                  throw new ConversationError('invalid_assignment');
                }
                const manager = assignment.kind === 'daemon' ? await resolveDirectorManager(configDirectory, managerId) : assignment;
                const target = requested ?? (manager.kind === 'repository' ? manager.repositoryDirectory : undefined);
                if (target === undefined) throw new ConversationError('invalid_assignment');
                const repositoryDirectory = await resolveAssignedProjectRoot(target, manager);
                if (goalRevisionTarget !== undefined && (managerId !== goalRevisionTarget.managerId
                  || repositoryDirectory !== goalRevisionTarget.repositoryDirectory)) throw new ConversationError('invalid_assignment');
                if (assignment.kind !== 'daemon' && (!latest.repositoryDirectories.includes(repositoryDirectory)
                  || attachedProposal !== undefined && repositoryDirectory !== attachedProposal.repositoryDirectory)) throw new ConversationError('invalid_assignment');
                validateManagerProposal(content);
                let goalRevision = selected?.goalRevision;
                if (action.kind === 'create_revision') {
                  goalRevision = await prepareGoalRevision(configDirectory, manager, repositoryDirectory, action.goalId, action.reason);
                } else if (goalRevision !== undefined) {
                  if (managerId !== selected!.managerId || repositoryDirectory !== selected!.repositoryDirectory) throw new Error('Cannot change the target of a goal revision proposal');
                  await prepareGoalRevision(configDirectory, manager, repositoryDirectory, goalRevision.goalId, goalRevision.reason);
                }
                if (goalRevision === undefined) validateGoalBranchReferences(repositoryDirectory, content.startBranch, content.integrationBranch);
                else if (content.startBranch !== undefined || content.integrationBranch !== undefined) throw new Error('Goal revisions cannot change branches');
                const { quint, alloy } = goalRevision === undefined ? selected?.summary.specifications ?? {} : {};
                if (quint !== undefined || alloy !== undefined) {
                  content.specifications = { ...content.specifications,
                    ...(quint === undefined ? {} : { quint }), ...(alloy === undefined ? {} : { alloy }) };
                }
                validateManagerSummary(content);
                pending = { proposalId: selected === undefined ? randomUUID() : selected.proposalId,
                  revision: assignment.kind === 'daemon' ? selected === undefined ? 1 : nextRevision(selected.revision)
                    : nextRevision(state.current.revision), repositoryDirectory, managerId, summary: content,
                  ...(goalRevision === undefined ? {} : { goalRevision }) };
                proposals = replaceProposal(state.current, pending, action.kind !== 'revise');
                proposalEvent = { proposals: [pending], message: getLabel(
                  selected === undefined ? 'director.proposalCreated' : 'director.proposalUpdated', language,
                  { id: pending.proposalId, revision: String(pending.revision), objective: pending.summary.objective }) };
              }
            }
            if (!managerProposalActions && output.summary !== null && human && command.requestProposal === true && !verify && assignment.kind !== 'daemon') {
              const { repositoryDirectory: requested, ...summary } = output.summary;
              const target = requested ?? (assignment.kind === 'repository' ? assignment.repositoryDirectory : undefined);
              if (target === undefined) throw new ConversationError('invalid_assignment');
              const repositoryDirectory = await resolveAssignedProjectRoot(target, assignment);
              if (!latest.repositoryDirectories.includes(repositoryDirectory)) throw new ConversationError('invalid_assignment');
              validateManagerProposal(summary);
              validateGoalBranchReferences(repositoryDirectory, summary.startBranch, summary.integrationBranch);
              if (attachedProposal !== undefined && repositoryDirectory !== attachedProposal.repositoryDirectory) {
                throw new ConversationError('invalid_assignment');
              }
              pending = { proposalId: attachedProposal?.proposalId ?? randomUUID(),
                revision: attachedProposal === undefined ? state.current.revision : nextRevision(state.current.revision), repositoryDirectory, summary };
              proposals = [pending];
            }
            const accessNotice = workspaceAccess === undefined ? '' : managerWorkspaceAccessNotice(
              assignment.repositoryDirectories, latest.repositoryDirectories, workspaceAccess.missingDirectories, language);
            return { kind: 'completed', ...(proposalEvent === undefined ? {} : { proposalEvent }), result: managerResult ? { kind: 'notice', message: '' }
              : { kind: 'reply', message: [output.message, accessNotice].filter(Boolean).join('\n\n') }, ...(patrol ? {} : { change: state.change({
              session: { ...state.current.session, sessionId: output.sessionId ?? null,
                ...(assignment.kind !== 'daemon' && state.current.session.imageAttachmentIds === undefined && state.current.session.sessionId !== null ? {}
                  : { imageAttachmentIds: output.sessionId === undefined ? []
                    : [...new Set([...(state.current.session.imageAttachmentIds ?? []), ...imageIds])] }) },
              ...(interruptedMessageDelivered ? { interruptedMessage: null,
                ...(state.current.interruptedImageAttachmentIds === undefined ? {} : { interruptedImageAttachmentIds: [] }) } : {}),
              ...(human && !verify && ((!managerProposalActions && assignment.kind !== 'daemon') || pending !== null || action?.kind === 'create_batch')
                ? { proposal: { revision: assignment.kind === 'daemon' ? nextRevision(state.current.revision) : pending?.revision ?? proposalRevision, proposals } } : {}),
            }) }) };
          } finally { await resolved.release?.(); }
        } else if (assignment.kind === 'daemon' && command.kind === 'answer_question') {
          const target = command.target;
          if (target.goalId === null) throw new ConversationError('invalid_assignment');
          const manager = (await listDirectorManagers(configDirectory)).managers.find((entry) => entry.repositoryDirectories.includes(target.repositoryDirectory));
          if (manager === undefined) throw new ConversationError('invalid_assignment');
          result = await answerConversationInquiry(command, manager, configDirectory, io, language);
        } else if (assignment.kind !== 'daemon') switch (command.kind) {
          case 'answer_question': result = await answerConversationInquiry(command, assignment, configDirectory, io, language); break;
          case 'pause_goal': case 'resume_goal': case 'abort_goal': {
            const repository = command.kind !== 'abort_goal' && command.repositoryDirectory !== undefined
              ? await resolveAssignedProjectRoot(command.repositoryDirectory, assignment)
              : await findAssignedGoalRepository(command.goalId, assignment);
            const status = command.kind === 'pause_goal' ? 'paused' : command.kind === 'resume_goal' ? 'active' : 'aborted';
            await setGoalExecutionStatus(repository, command.goalId, status, io.signal, 'human');
            if (status === 'aborted') new TaskRunner(repository).invalidatePendingGoalTasks(command.goalId);
            if (status === 'active') await ensureManagerRun(repository);
            result = { kind: 'notice', message: getLabel(status === 'paused' ? 'manager.goalPaused' : status === 'active' ? 'manager.goalResumed' : 'manager.goalAborted', language, { goalId: command.goalId }) };
            break;
          }
          case 'delete_goal': {
            if (command.repositoryDirectory !== undefined) {
              if (event.kind !== 'human_command' || input.event.source !== 'tui' || event.speaker.namespace === 'agent') {
                throw new ConversationError('invalid_input');
              }
              const repository = await findAssignedGoalRepository(command.goalId, assignment);
              if (repository !== command.repositoryDirectory) throw new ConversationError('invalid_assignment');
              await deleteManagerGoal(configDirectory, { managerId: input.turn.conversationId,
                repositoryDirectory: command.repositoryDirectory, goalId: command.goalId }, io.signal);
            } else {
              await deleteFinishedGoal(await findAssignedGoalRepository(command.goalId, assignment), command.goalId, configDirectory,
                assignment.kind === 'workspace' ? assignment.workspaceId : undefined);
            }
            result = { kind: 'notice', message: getLabel('manager.goalDeleted', language, { goalId: command.goalId }) };
            break;
          }
          default: throw new ConversationError('invalid_input');
        } else throw new ConversationError('invalid_input');
        io.signal.throwIfAborted();
        return { kind: 'completed', result };
      } catch (error) {
        if (io.signal.aborted) {
          // 保存の応答が届かなかった場合も、保存済みの session を巻き戻さない。
          return { kind: 'interrupted', ...(verificationMessage === undefined ? {} : { message: verificationMessage }),
            ...(human && command.kind === 'message' && !verify && !clear && command.proposalReference === undefined
            ? { change: state.change({ interruptedMessage: interruptedMessageDelivered || state.current.interruptedMessage == null
              ? command.text : `${state.current.interruptedMessage}\n\n${command.text}`,
              ...(command.imageAttachmentIds === undefined && state.current.interruptedImageAttachmentIds === undefined ? {} : {
                interruptedImageAttachmentIds: [...new Set([...(interruptedMessageDelivered ? [] : state.current.interruptedImageAttachmentIds ?? []),
                  ...command.imageAttachmentIds ?? []])],
              }) }) } : {}) };
        }
        if (managerMessage) {
          const notice = await notifyManagerTurnFailure(reference?.repositoryDirectory ?? cwd, reference?.goalId ?? undefined, error, input.turn.operationId);
          if (notice !== undefined) io.progress(notice);
        }
        const proposalReference = command.kind === 'message' ? command.proposalReference
          : command.kind === 'approve_summary' || command.kind === 'dismiss_summary' || command.kind === 'verify_summary_quint' ? command : undefined;
        return { kind: 'completed', result: error instanceof ConversationError && error.code === 'stale_summary' && proposalReference !== undefined
          ? { kind: 'error', code: error.code, message: proposalOperationError(state.current, proposalReference.proposalId, proposalReference.revision, language) }
          : error instanceof GoalDeletionConfirmationError ? { kind: 'error', code: 'invalid_input',
            message: getLabel('director.inventory.deleteStale', language) }
          : error instanceof IssueCreationUnconfirmedError ? { kind: 'error', code: 'registration_recovery',
            message: `${formatUnconfirmedIssue(error.attempt, language)}\n${getLabel('manager.issueRecoveryHint', language)}` }
            : conversationErrorResult(error, language),
          ...(interruptedMessageDelivered ? { change: state.change({ interruptedMessage: null,
            ...(state.current.interruptedImageAttachmentIds === undefined ? {} : { interruptedImageAttachmentIds: [] }) }) } : {}) };
      } finally {
        if (managerMessage) {
          for (const directory of assignment.repositoryDirectories) await ensureManagerRun(directory);
        }
      }
    },
  };
}
