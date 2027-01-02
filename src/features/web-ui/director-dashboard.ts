import { readSummaryPresentation } from '../../infra/pr-summary/media.js';
import { hasPublishedSummaryPage, readSummaryPage, summaryKey } from '../../infra/pr-summary/store.js';
import { summaryPrTarget } from '../../infra/pr-summary/target.js';
import { createHash } from 'node:crypto';
import { DIRECTOR_COMMAND_BYTE_LIMIT } from '../../shared/types/director-command-limits.js';
import { webOperationRequestId, type WebOperation } from '../../core/daemon/webOperation.js';
import { z } from 'zod/v4';
import { messageWithAttachment, plainConversationMessage } from '../../shared/conversations/message-attachment.js';
import { UNSUPPORTED_GOAL_PROPOSAL_REQUEST } from '../../shared/conversations/goal-proposal-error.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import { DaemonNotifications } from '../../infra/daemon/notifications.js';
import { conversationId } from '../../infra/conversations/identity.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { GoalStore } from '../../infra/goals/store.js';
import { StandaloneInquiryStore } from '../../infra/goals/standalone-inquiries.js';
import { isGoalFinished } from '../../infra/goals/activity.js';
import { GoalAnswerInputSchema, type GoalAnswerInput, type GoalQuestion } from '../../infra/goals/schema.js';
import { goalDeletionVersion } from '../director/deleteGoal.js';
import { makeGoalRequest, parseGoalProposalRequest } from '../manager/goalProposalRequest.js';
import type { GoalProposalRequest } from '../../shared/types/goal-proposal-request.js';
import { globalDaemonConfiguration } from '../daemon/configuration.js';
import { DaemonRouting, routeAssignment } from '../daemon/routing.js';
import { standaloneInquiries } from '../daemon/conversationProjection.js';
import type { ConversationClientSnapshot } from '../manager/conversationIpcClient.js';
import type { ConversationCommand, QuestionTarget } from '../manager/conversationPort.js';
import type { ManagerAssignment } from '../manager/startupResolution.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { ConversationStateStore } from '../../infra/daemon/conversationStateStore.js';
import { DaemonDisplayFiles } from '../../infra/daemon/displayFiles.js';
import { FileEventStore } from '../../infra/daemon/eventStore.js';
import { operationResultOf } from '../../core/daemon/messages.js';
import { ConversationHistoryCursorSchema } from '../../shared/conversations/history.js';
import { registrationIssueMessage } from '../manager/conversationTranscript.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { isPendingHumanQuestion } from '../manager/inquiryAnswer.js';
import { snapshotItemKey } from '../manager/snapshotChanges.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { DirectorConversations } from './director-conversations.js';
import { readDirectorReports } from './director-report-history.js';
import { responseProgress } from './director-response-activity.js';
import { decodeDirectorImages } from './director-images.js';
import type { PastedImage } from '../interactive/inlineImagePaste.js';
import { destination, directorCommand, directorImageCommand, directorImageRequest, DIRECTOR_ID, opaqueId, revision, type AcceptanceResult, type CommandReceipt, type DashboardState, type ManagerProposals, type DirectorOperationResult, type WorkerListing } from './director-api.js';
import { observeBoardGoals } from './director-board-activity.js';
import { ConversationModelReader } from './conversation-model-reader.js';
import { attachmentTitle, conversationLog, conversationPage, dashboardId, directorInventory, displayBoardProposals, displayInventory, displaySavedGoalDetails, goalMessage, proposalHeader, preparedNoticeDisplay, preparedNotices, interruptibleResponse } from './director-view-data.js';
import { displayWorkers, workerLog, workerWorkflow } from './director-workers.js';

const director = { kind: 'daemon' } as const;
const query = z.object({ target: destination.optional(), before: ConversationHistoryCursorSchema.optional(), board: z.literal('1').optional(), goals: z.literal('1').optional() });
const acceptanceQuery = z.object({ id: z.uuid(), target: destination.optional() });
const operationQuery = z.object({ target: destination, id: z.uuid(), eventId: z.uuid() });
const goalSpecificationsQuery = z.object({ goal: opaqueId,
  acceptanceCriteriaVersion: z.string().regex(/^[1-9]\d*$/u).transform(Number).pipe(revision).optional() });
const MAX_WORKER_WORKFLOW_READS = 2;
type WebMessage = Extract<z.output<typeof directorCommand>, { kind: 'message' }>;

interface ProposalAssignments {
  directory: string;
  assigned: ReadonlySet<string>;
  owners: ReadonlyMap<string, string>;
}

function assignedProposals<T extends { repositoryDirectory: string }>(proposals: readonly T[], target: string, assignments?: ProposalAssignments) {
  let incomplete = false;
  const current = proposals.filter(({ repositoryDirectory }) => {
    const owner = assignments?.owners.get(repositoryDirectory);
    if (owner === undefined) incomplete = true;
    return owner === target;
  });
  return { current, incomplete };
}

export class DirectorDashboardError extends Error {
  constructor(readonly status: number, message: string, readonly code?: typeof UNSUPPORTED_GOAL_PROPOSAL_REQUEST) { super(message); }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new DirectorDashboardError(400, '入力を確認してください。');
  return parsed.data;
}

function managerIdentity(manager: ManagerAssignment) {
  return manager.kind === 'workspace' ? { kind: 'workspace' as const, workspaceId: manager.workspaceId }
    : { kind: 'repository' as const, repositoryDirectory: manager.repositoryDirectory };
}

export class DirectorDashboard {
  private readonly conversations: DirectorConversations;
  private readonly boardFiles = new DaemonDisplayFiles();
  private workerWorkflowReads = 0;
  private readonly models = new ConversationModelReader();

  constructor(private readonly configDirectory: string) {
    this.conversations = new DirectorConversations(configDirectory);
  }

  close(): void { this.conversations.close(); this.models.close(); }

  async read(params: URLSearchParams): Promise<DashboardState> {
    const sequence = params.get('beforeSequence');
    const role = params.get('beforeRole');
    const parsed = parse(query, {
      target: params.get('target') ?? undefined,
      board: params.get('board') ?? undefined,
      goals: params.get('goals') ?? undefined,
      before: sequence === null && role === null ? undefined : {
        sequence: sequence !== null && /^\d+$/u.test(sequence) ? Number(sequence) : sequence,
        reply: role === 'assistant' ? true : role === 'user' ? false : role,
      },
    });
    if (parsed.target === undefined && parsed.before !== undefined) {
      throw new DirectorDashboardError(400, '会話を指定してください。');
    }
    const directorChat = parsed.target === DIRECTOR_ID && parsed.before === undefined;
    const snapshot = directorChat ? await this.conversations.readChat(director, undefined) : await this.conversations.read(director);
    const inventory = await this.inventoryWithStandalone(snapshot);
    const managerTarget = parsed.target !== undefined && parsed.target !== DIRECTOR_ID;
    const assignments = (parsed.goals !== undefined || managerTarget) && inventory.managers.length > 0
      ? await this.proposalAssignments(inventory) : undefined;
    const notices = snapshot.items.find((item) => item.kind === 'web_history')?.notificationStatus === undefined
      ? preparedNotices(snapshot) : undefined;
    let conversation: DashboardState['conversation'];
    if (parsed.target !== undefined) {
      const assignment = parsed.target === DIRECTOR_ID ? director : this.assignment(inventory, parsed.target);
      const { directory } = await this.verifyAssignment(assignment, assignments);
      const current = directorChat ? snapshot : await this.conversations.readChat(assignment, parsed.before);
      const reports = assignment === director && !current.webHistoryPages
        ? await readDirectorReports(current, new DaemonNotifications(directory)) : undefined;
      const proposals = managerTarget ? assignedProposals(current.state?.proposals ?? [], parsed.target, assignments) : undefined;
      const visible = proposals === undefined || current.state === null ? current
        : { ...current, state: { ...current.state, proposals: proposals.current } };
      const display = current.items.find((item) => item.kind === 'assignment');
      const conversationModel = display?.modelOverrides === undefined ? undefined : await this.models.read({
        configDirectory: directory, assignment: display.assignment, overrides: display.modelOverrides,
      });
      conversation = { conversationModel, ...conversationPage(visible, parsed.before, inventory.goals, assignment === director && parsed.board === undefined ? notices : undefined, reports),
        ...(proposals?.incomplete ? { proposalListIncomplete: true } : {}),
        ...(parsed.before === undefined ? { responseProgress: responseProgress(current) } : {}),
        ...(current.quintProposalVerification ? { quintProposalVerification: true } : {}),
        ...(current.proposalIssueChoice ? { proposalIssueChoice: true } : {}),
        ...(current.proposalDiscussion ? { proposalDiscussion: true } : {}) };
    }
    const board = parsed.board === undefined ? undefined
      : await observeBoardGoals(inventory, this.configDirectory, snapshot.readStatus === 'complete', this.boardFiles);
    return {
      ...(snapshot.webOperationIds ? { webOperationIds: true } : {}),
      ...(snapshot.state?.legacyProposalProtocol ? { goalExecutionUnavailable: true } : {}),
      ...(snapshot.directorGoalDeletion && snapshot.webOperationIds ? { directorGoalDeletion: true } : {}),
      inventory: displayInventory(inventory, board),
      boardProposals: displayBoardProposals(snapshot, inventory),
      ...(parsed.goals === undefined ? {} : { managerProposals: await this.managerProposals(inventory, assignments) }),
      conversation,
      ...(notices === undefined ? {} : { preparedNotices: notices }),
    };
  }

  async send(value: unknown) {
    return this.sendCommand(parse(directorCommand, value));
  }

  async sendImageMessage(value: unknown) {
    const { command, images } = parse(directorImageRequest, value);
    const input = parse(directorImageCommand, command);
    if (Buffer.byteLength(JSON.stringify(command)) > DIRECTOR_COMMAND_BYTE_LIMIT) {
      throw new DirectorDashboardError(413, '送信に使えるサイズを超えています。文章を短くしてください。');
    }
    let decoded: PastedImage[];
    try { decoded = decodeDirectorImages(images); }
    catch (error) {
      throw new DirectorDashboardError(400, error instanceof Error ? error.message : '画像データを読み取れません。');
    }
    return this.sendCommand(input, decoded);
  }

  private async sendCommand(input: z.output<typeof directorCommand>, images?: readonly PastedImage[]) {
    const requestedTarget = input.kind === 'delete-goal' ? DIRECTOR_ID : input.kind === 'create-proposal'
      ? input.target ?? DIRECTOR_ID : 'target' in input ? input.target : undefined;
    let webOperation: WebOperation | undefined;
    if ('clientOperationId' in input && input.clientOperationId !== undefined) {
      const { clientOperationId: id, ...command } = input;
      const fingerprint = createHash('sha256').update(JSON.stringify(command));
      if (images !== undefined) {
        fingerprint.update(JSON.stringify(images.map(({ data }) => createHash('sha256').update(data).digest('hex'))));
      }
      webOperation = { id, fingerprint: fingerprint.digest('hex') };
      const previous = await this.lookupAcceptance(id, requestedTarget, webOperation);
      if (previous !== undefined) return previous;
    }
    try {
      return await this.submitCommand(input, webOperation, images);
    } catch (error) {
      if (webOperation !== undefined && error instanceof DirectorDashboardError && [404, 409].includes(error.status)) {
        // The original command may have changed the state while this request validated it.
        const previous = await this.lookupAcceptance(webOperation.id, requestedTarget, webOperation);
        if (previous !== undefined) return previous;
      }
      throw error;
    }
  }

  private async submitCommand(input: z.output<typeof directorCommand>, webOperation: WebOperation | undefined,
    images?: readonly PastedImage[]): Promise<CommandReceipt> {
    if (input.kind === 'create-proposal' && input.goal === undefined && input.proposalReference === undefined) {
      const { mode, comment, target = DIRECTOR_ID } = input;
      return this.submitGoalProposal(target, { mode, ...(comment === undefined ? {} : { comment }) }, webOperation);
    }
    const request = input.kind === 'message' ? parseGoalProposalRequest(input.text, 'web') : undefined;
    if (input.kind === 'message' && input.goal === undefined && input.preparedNotice === undefined) {
      if (request !== undefined && (request.mode === 'batch' || input.proposalReference === undefined)) {
        return this.submitGoalProposal(input.target, request, webOperation,
          input.target === DIRECTOR_ID ? input.text : undefined, images);
      }
    }
    if (input.kind === 'message' && input.target === DIRECTOR_ID && input.goal === undefined) {
      const command = await this.messageCommand(input, request);
      const text = input.preparedNotice === undefined ? command.text : await this.noticeMessage(input.preparedNotice, command.text);
      return this.accept(director, { ...command, text }, webOperation, images);
    }
    const snapshot = await this.conversations.read(director, input.kind === 'delete-goal' ? 'fresh' : 'shared');
    const inventory = input.kind === 'inquiry' ? await this.inventoryWithStandalone(snapshot) : directorInventory(snapshot);
    const assignment = 'target' in input && input.target !== undefined && input.target !== DIRECTOR_ID
      ? this.assignment(inventory, input.target) : director;
    const proposalReference = input.kind === 'message' || input.kind === 'create-proposal' ? input.proposalReference
      : input.kind === 'proposal' || input.kind === 'verify-proposal-quint' ? input : undefined;
    const managerProposal = assignment.kind !== 'daemon' && proposalReference !== undefined;
    const assignments = managerProposal ? await this.proposalAssignments(inventory) : undefined;
    const { directory } = await this.verifyAssignment(assignment, assignments);
    if (managerProposal) {
      const target = conversationId(assignment);
      const saved = await new ConversationStateStore(directory).read(target);
      const { current } = assignedProposals(saved?.record.proposals ?? [], target, assignments);
      if (!current.some(({ proposalId, revision }) => proposalId === proposalReference.proposalId && revision === proposalReference.revision)) {
        throw new DirectorDashboardError(409, '担当 Manager の登録案を確認できません。');
      }
    }
    if (input.kind === 'create-proposal') {
      const { mode, comment, goal, target = DIRECTOR_ID } = input;
      const command = await this.proposalCommand(target, { mode, ...(comment === undefined ? {} : { comment }) });
      if (goal === undefined) return this.accept(assignment, { ...command, proposalReference: input.proposalReference }, webOperation);
      const selected = await this.attachedGoal(inventory, target, goal);
      const attached = { ...command, text: goalMessage(selected, command.text) };
      if (assignment.kind !== 'daemon') return this.accept(assignment, attached, webOperation);
      const goalRevisionTarget = { goalId: selected.goal.id, repositoryDirectory: selected.goal.repositoryDirectory, managerId: selected.managerId };
      return this.accept(assignment, { ...attached, goalRevisionTarget }, webOperation);
    }
    if (input.kind === 'delete-goal') {
      if (!snapshot.directorGoalDeletion || !snapshot.webOperationIds) {
        throw new DirectorDashboardError(409, '接続中の daemon では Web からゴールを削除できません。');
      }
      if (webOperation === undefined) throw new DirectorDashboardError(400, '削除操作の識別子が必要です。');
      if (snapshot.readStatus !== 'complete') throw new DirectorDashboardError(409, 'ゴール一覧を確認できません。');
      const selected = inventory.goals.find((item) => dashboardId(snapshotItemKey(item)) === input.goal);
      if (selected === undefined) throw new DirectorDashboardError(404, 'ゴールを確認できません。');
      const { managerId, goal: { repositoryDirectory, id: goalId } } = selected;
      const goal = await this.verifyGoal(this.assignment(inventory, managerId), repositoryDirectory, goalId);
      if (goalDeletionVersion(managerId, repositoryDirectory, goal) !== input.confirmation) {
        throw new DirectorDashboardError(409, 'ゴールの情報が変わりました。内容を確認し直してください。');
      }
      return this.accept(director, { kind: 'delete_director_goal', target: { managerId, repositoryDirectory, goalId },
        confirmation: input.confirmation }, webOperation);
    }
    if (input.kind === 'goal-execution') {
      const selected = inventory.goals.find((item) => dashboardId(snapshotItemKey(item)) === input.goal);
      if (selected === undefined) throw new DirectorDashboardError(404, 'ゴールを確認できません。');
      const manager = this.assignment(inventory, selected.managerId);
      const { repositoryDirectory, id } = selected.goal;
      const goal = await this.verifyGoal(manager, repositoryDirectory, id);
      if (isGoalFinished(goal) || goal.executionStatus !== (input.action === 'pause' ? 'active' : 'paused')) {
        throw new DirectorDashboardError(409, 'ゴールの状態が変更されました。');
      }
      return this.accept(manager, { kind: input.action === 'pause' ? 'pause_goal' : 'resume_goal', goalId: id, repositoryDirectory }, webOperation);
    }
    if (input.kind === 'interrupt-response') {
      const response = interruptibleResponse(await this.conversations.read(assignment));
      if (response?.operationId !== input.operationId || response.generation !== input.generation) {
        throw new DirectorDashboardError(409, '中断対象の応答は現在実行されていません。');
      }
      return this.accept(assignment, { kind: 'abort_turn', operationId: input.operationId, generation: input.generation });
    }
    if (input.kind === 'message') {
      const attachedGoal = input.goal === undefined ? undefined : await this.attachedGoal(inventory, input.target, input.goal);
      const command = await this.messageCommand(input, request);
      const text = attachedGoal === undefined ? command.text : goalMessage(attachedGoal, command.text);
      return this.accept(assignment, { ...command, text }, webOperation, images);
    }
    if (input.kind === 'proposal' || input.kind === 'verify-proposal-quint') {
      const { proposalId, revision } = input;
      const reference = { conversationId: conversationId(assignment), proposalId, revision };
      if (input.kind === 'verify-proposal-quint') return this.accept(assignment, { kind: 'verify_summary_quint', ...reference }, webOperation);
      if (!input.approve) return this.accept(assignment, { kind: 'dismiss_summary', ...reference }, webOperation);
      return this.accept(assignment, { kind: 'approve_summary', ...reference, requirePending: true, createIssue: input.createIssue }, webOperation);
    }
    const matchesInquiry = (item: (typeof inventory.inquiries)[number]) => dashboardId(snapshotItemKey(item)) === input.inquiry;
    let inquiryInventory = inventory;
    let selected = inquiryInventory.inquiries.find(matchesInquiry);
    if (selected === undefined) {
      inquiryInventory = await this.inventoryWithStandalone(await this.conversations.read(director, 'fresh'));
      selected = inquiryInventory.inquiries.find(matchesInquiry);
    }
    if (selected === undefined) throw new DirectorDashboardError(409, 'この問い合わせは現在回答できません。');
    const { target, question } = selected.inquiry;
    const current = target.goalId === null
      ? await this.readStandalone(inquiryInventory, target.owner, question.id)
      : await this.readGoalInquiry(inquiryInventory, target.repositoryDirectory, target.goalId, question.id);
    if (current === undefined || !isPendingHumanQuestion(current)) {
      throw new DirectorDashboardError(409, 'この問い合わせは現在回答できません。');
    }
    if (current.kind === 'operation_request' ? input.report === undefined : input.report !== undefined || input.text === undefined) {
      throw new DirectorDashboardError(400, '問い合わせに対応する回答を入力してください。');
    }
    return this.accept(target.goalId === null ? target.owner : director, {
      kind: 'answer_question', target, questionId: question.id,
      answer: { text: input.text, report: input.report },
    }, webOperation);
  }

  private async attachedGoal(inventory: ReturnType<typeof directorInventory>, target: string, id: string) {
    const selected = inventory.goals.find((item) => dashboardId(snapshotItemKey(item)) === id);
    if (selected === undefined || target !== DIRECTOR_ID && target !== selected.managerId) {
      throw new DirectorDashboardError(409, 'ゴールと会話相手の組み合わせを確認してください。');
    }
    const manager = this.assignment(inventory, selected.managerId);
    const goal = await this.verifyGoal(manager, selected.goal.repositoryDirectory, selected.goal.id);
    return { ...selected, goal: { ...selected.goal, title: goal.title, objective: goal.objective } };
  }

  private async messageCommand(input: WebMessage, request: GoalProposalRequest | undefined): Promise<Extract<ConversationCommand, { kind: 'message' }>> {
    const { target, text, proposalReference, goal, preparedNotice } = input;
    const hasAttachment = proposalReference !== undefined || goal !== undefined || preparedNotice !== undefined;
    const command = request === undefined ? { kind: 'message' as const, text: hasAttachment ? text : plainConversationMessage(text) }
      : await this.proposalCommand(target, request, target === DIRECTOR_ID ? text : undefined);
    return { ...command, ...(proposalReference === undefined ? {} : { proposalReference }) };
  }

  private async noticeMessage(id: string, text: string): Promise<string> {
    const directory = await resolveDaemonConfigDirectory(this.configDirectory);
    const notice = await new DaemonNotifications(directory).read(id);
    if (notice === undefined || (notice.conversationId ?? conversationId(director)) !== conversationId(director)) {
      throw new DirectorDashboardError(404, '仕上げ通知を確認できません。');
    }
    const { heading, recordedAt, detail, pullRequest } = preparedNoticeDisplay(notice);
    if (pullRequest === undefined) throw new DirectorDashboardError(409, '通知の対象PRを確認できません。');
    return messageWithAttachment(text, { kind: 'notice', id, title: attachmentTitle(heading, '仕上げ通知') }, {
      instruction: '保存済みの仕上げ通知を参照して回答してください。',
      recordedAt,
      pullRequest: pullRequest.url,
      notice: truncateUtf8(detail, 8 * 1024).value,
    });
  }

  private async proposalCommand(target: string, request: GoalProposalRequest, sourceText?: string) {
    const directory = await resolveDaemonConfigDirectory(this.configDirectory);
    const { language = 'en' } = await globalDaemonConfiguration(directory);
    return makeGoalRequest(language, target === DIRECTOR_ID ? 'director' : 'manager', request, sourceText);
  }

  private async submitGoalProposal(target: string, request: GoalProposalRequest, webOperation: WebOperation | undefined, sourceText?: string,
    images?: readonly PastedImage[]) {
    const command = await this.proposalCommand(target, request, sourceText);
    const assignment = target === DIRECTOR_ID ? director
      : this.assignment(directorInventory(await this.conversations.read(director)), target);
    await this.verifyAssignment(assignment);
    return this.accept(assignment, command, webOperation, images);
  }

  async acceptance(params: URLSearchParams): Promise<AcceptanceResult> {
    const { id, target } = parse(acceptanceQuery, { id: params.get('id'), target: params.get('target') ?? undefined });
    const receipt = await this.lookupAcceptance(id, target);
    return receipt === undefined ? { status: 'unconfirmed' } : { status: 'accepted', receipt };
  }

  private async lookupAcceptance(id: string, target: string | undefined, expected?: WebOperation): Promise<CommandReceipt | undefined> {
    const directory = await resolveDaemonConfigDirectory(this.configDirectory);
    const accepted = await new FileEventStore(directory).readWebAcceptance(id);
    if (accepted === undefined) return undefined;
    const acceptedTarget = accepted.conversationId === conversationId(director) ? DIRECTOR_ID : accepted.conversationId;
    if (target !== undefined && target !== acceptedTarget || expected !== undefined && webOperationRequestId(expected) !== accepted.requestId) {
      if (expected === undefined) return undefined;
      throw new DirectorDashboardError(409, '送信識別子は別の操作に使用されています。');
    }
    const { owner, routing } = await this.operationOwner(directory, acceptedTarget);
    const { event } = accepted;
    if (event.kind === 'human_command') {
      const { command } = event;
      if (command.kind === 'message') return { operationId: accepted.operationId };
      if ((command.kind === 'pause_goal' || command.kind === 'resume_goal') && command.repositoryDirectory !== undefined) {
        await this.verifyGoal(owner, command.repositoryDirectory, command.goalId);
      } else if (command.kind === 'delete_director_goal') {
        if (acceptedTarget !== DIRECTOR_ID || accepted.source !== 'tui' || event.speaker.namespace === 'agent') return undefined;
      } else if (command.kind !== 'approve_summary' && command.kind !== 'dismiss_summary' && command.kind !== 'verify_summary_quint') return undefined;
    } else if (event.kind === 'inquiry_answer') {
      const inquiry = event.command.target;
      if (inquiry.goalId === null) {
        if (conversationId(inquiry.owner) !== conversationId(owner)) return undefined;
      } else {
        const manager = await routing.resolve({ kind: 'repository', repositoryDirectory: inquiry.repositoryDirectory });
        if (manager.kind === 'daemon') return undefined;
        await this.verifyGoal(manager, inquiry.repositoryDirectory, inquiry.goalId);
      }
    } else return undefined;
    return { target: acceptedTarget, operationId: accepted.operationId, eventId: accepted.eventId, status: 'pending' };
  }

  async operation(params: URLSearchParams): Promise<DirectorOperationResult> {
    const { target, id, eventId } = parse(operationQuery, { target: params.get('target'), id: params.get('id'), eventId: params.get('eventId') });
    const directory = await resolveDaemonConfigDirectory(this.configDirectory);
    const { owner, routing } = await this.operationOwner(directory, target);
    const operation = await new FileEventStore(routing.directory).readDashboardOperationResult(conversationId(owner), id, eventId);
    if (operation === undefined) throw new DirectorDashboardError(404, '処理結果を確認できません。');
    if (operation.goalExecution !== undefined) {
      await this.verifyGoal(owner, operation.goalExecution.repositoryDirectory, operation.goalExecution.goalId);
    }
    if (operation.outcome === undefined || operation.outcome.kind === 'deferred') return { status: 'pending' };
    const result = operationResultOf(operation.outcome);
    if (operation.inquiry !== undefined && !('answerSaved' in result && result.answerSaved === true)) {
      const state = await this.inquiryAnswerState(routing, owner, operation.inquiry);
      if (state === 'saved') return { status: 'saved', message: '回答は保存されています。' };
      if (state === 'unconfirmed') return { status: 'unconfirmed', message: '回答の保存を確認できませんでした。' };
      return { status: 'failed', message: result.kind === 'error' ? sanitizeSensitiveText(result.message) : '回答を保存できませんでした。' };
    }
    const failed = result.kind === 'error' && result.answerSaved !== true || result.kind === 'answer_saved' && !result.answerSaved;
    const message = result.kind === 'goal_registered' ? registrationIssueMessage(result) : result.message;
    return { status: failed ? 'failed' : 'completed', message: message === undefined ? undefined : sanitizeSensitiveText(message) };
  }

  private async operationOwner(directory: string, target: string) {
    const owner = target === DIRECTOR_ID ? director : (await new ConversationStateStore(directory).read(target))?.state.assignment;
    if (owner === undefined || target !== DIRECTOR_ID && (owner.kind === 'daemon' || conversationId(owner) !== target)) {
      throw new DirectorDashboardError(404, '処理結果を確認できません。');
    }
    return { owner, routing: await this.verifyAssignment(owner) };
  }

  private async inquiryAnswerState(routing: DaemonRouting, owner: ConversationAssignment,
    { target, questionId, answer }: { target: QuestionTarget; questionId: string; answer: GoalAnswerInput }): Promise<'saved' | 'pending' | 'unconfirmed'> {
    try {
      let question: GoalQuestion | undefined;
      let canRetry = true;
      if (target.goalId === null) {
        if (conversationId(target.owner) !== conversationId(owner)) return 'unconfirmed';
        question = await new StandaloneInquiryStore(routing.directory, target.owner).get(questionId);
      } else {
        const manager = await routing.resolve({ kind: 'repository', repositoryDirectory: target.repositoryDirectory });
        const managerId = conversationId(manager);
        if (manager.kind === 'daemon' || owner.kind !== 'daemon' && managerId !== conversationId(owner)
          || await new DirectorManagerStateStore(routing.directory).isFired(managerId)) return 'unconfirmed';
        const goal = new GoalStore(target.repositoryDirectory).find(target.goalId);
        question = goal?.questions?.find(({ id }) => id === questionId);
        canRetry = goal !== undefined && !isGoalFinished(goal);
      }
      if (question?.answer !== undefined) {
        const expected = GoalAnswerInputSchema.parse(answer);
        return question.answer.text === expected.text && question.answer.report === expected.report ? 'saved' : 'unconfirmed';
      }
      if (canRetry && question !== undefined && isPendingHumanQuestion(question)) return 'pending';
    } catch {
      // A missing or unreadable record does not establish that the answer was unsaved.
    }
    return 'unconfirmed';
  }

  private async verifiedGoalDetails(params: URLSearchParams) {
    const { goal: key, acceptanceCriteriaVersion } = parse(goalSpecificationsQuery, {
      goal: params.get('goal'), acceptanceCriteriaVersion: params.get('acceptanceCriteriaVersion') ?? undefined,
    });
    const snapshot = await this.conversations.read(director);
    if (snapshot.readStatus !== 'complete') throw new DirectorDashboardError(503, 'ゴールの一覧を読み込めませんでした。');
    const inventory = directorInventory(snapshot);
    const item = inventory.goals.find((candidate) => dashboardId(snapshotItemKey(candidate)) === key);
    if (item === undefined) throw new DirectorDashboardError(404, 'ゴールを確認できません。');
    const assignment = this.assignment(inventory, item.managerId);
    const record = await this.verifyGoal(assignment, item.goal.repositoryDirectory, item.goal.id);
    if (acceptanceCriteriaVersion !== undefined && acceptanceCriteriaVersion !== record.acceptanceCriteriaVersion) {
      throw new DirectorDashboardError(412, 'ゴールの合意が更新されました。');
    }
    return { record, cwd: item.goal.repositoryDirectory };
  }

  async goalSpecifications(params: URLSearchParams) {
    const { record, cwd } = await this.verifiedGoalDetails(params);
    const details = displaySavedGoalDetails(record);
    const key = this.goalSummaryKey(details.pullRequest?.url);
    if (key === undefined) return details;
    // Let the summary endpoint report read errors while keeping the link and goal details available.
    const hasSummary = await hasPublishedSummaryPage(cwd, key).catch(() => true);
    return hasSummary ? { ...details, hasSummary: true } : details;
  }

  private goalSummaryKey(url: string | undefined): string | undefined {
    if (url === undefined) return undefined;
    try {
      return summaryKey('pr', summaryPrTarget(url).key);
    } catch {
      return undefined;
    }
  }

  async goalSummary(params: URLSearchParams) {
    const { record, cwd } = await this.verifiedGoalDetails(params);
    const key = this.goalSummaryKey(displaySavedGoalDetails(record).pullRequest?.url);
    if (key === undefined) throw new DirectorDashboardError(404, '成果のまとめがありません。');
    const page = await readSummaryPage(cwd, key);
    if (page === undefined) throw new DirectorDashboardError(404, '成果のまとめがありません。');
    return readSummaryPresentation(page);
  }

  async workers(): Promise<WorkerListing> {
    const snapshot = await this.conversations.read(director);
    const inventory = directorInventory(snapshot);
    const inspection = await this.conversations.workers();
    return inspection === undefined ? { workers: [], availability: 'unsupported' }
      : { workers: await displayWorkers(inspection, inventory.managers, await this.verifyAssignment(director), snapshot.readStatus === 'complete') };
  }

  async log(params: URLSearchParams) {
    const task = params.get('task');
    const agent = params.get('agent');
    if ((task === null) === (agent === null)) throw new DirectorDashboardError(400, 'ログの対象を一つ選んでください。');
    if (agent === DIRECTOR_ID) return conversationLog(await this.conversations.readLog(director));
    const snapshot = await this.conversations.read(director);
    const inventory = directorInventory(snapshot);
    if (agent !== null) {
      const assignment = this.assignment(inventory, parse(destination, agent));
      await this.verifyAssignment(assignment);
      return conversationLog(await this.conversations.readLog(assignment));
    }
    const taskId = parse(opaqueId, task);
    const inspection = await this.conversations.workers();
    return inspection === undefined ? { status: 'unavailable' as const }
      : workerLog(inspection, inventory.managers, await this.verifyAssignment(director), snapshot.readStatus === 'complete', taskId);
  }

  async workflowForWorkerRun(params: URLSearchParams, signal: AbortSignal) {
    const taskId = parse(opaqueId, params.get('task'));
    signal.throwIfAborted();
    if (this.workerWorkflowReads >= MAX_WORKER_WORKFLOW_READS) {
      throw new DirectorDashboardError(503, 'Workflowを読み取り中です。少し待ってからフローを開き直してください。');
    }
    this.workerWorkflowReads += 1;
    try {
      const snapshot = await this.conversations.read(director);
      const inventory = directorInventory(snapshot);
      const inspection = await this.conversations.workers();
      const workflow = inspection === undefined ? undefined : await workerWorkflow(inspection, inventory.managers,
        await this.verifyAssignment(director), snapshot.readStatus === 'complete', taskId, signal);
      signal.throwIfAborted();
      if (workflow === undefined) throw new DirectorDashboardError(404, 'このrunのWorkflow定義を取得できません。');
      return workflow;
    } finally {
      this.workerWorkflowReads -= 1;
    }
  }

  private async proposalAssignments(inventory: ReturnType<typeof directorInventory>): Promise<ProposalAssignments | undefined> {
    const directory = await resolveDaemonConfigDirectory(this.configDirectory);
    const routing = new DaemonRouting(directory);
    try {
      const routes = await routing.routes();
      const owners = new Map(routes.map((route) => [route.repositoryDirectory, conversationId(routeAssignment(route))]));
      const assigned = new Set(owners.values());
      // 空の workspace も会話先になる。ルートに現れなかったものだけ個別に確認する。
      for (const manager of inventory.managers) {
        if (manager.kind !== 'workspace') continue;
        const target = conversationId(manager);
        if (assigned.has(target)) continue;
        try { await routing.workspace(manager.workspaceId); }
        catch { continue; }
        assigned.add(target);
      }
      return { directory, assigned, owners };
    } catch {
      return undefined;
    }
  }

  private async managerProposals(inventory: ReturnType<typeof directorInventory>, assignments?: ProposalAssignments): Promise<ManagerProposals> {
    const proposals: ManagerProposals['proposals'][number][] = [];
    let incomplete = inventory.incomplete;
    if (inventory.managers.length === 0) return { proposals, incomplete };
    if (assignments === undefined) return { proposals, incomplete: true };
    const { directory, assigned } = assignments;
    const store = new ConversationStateStore(directory);
    const managers = new DirectorManagerStateStore(directory);
    for (const manager of inventory.managers) {
      const target = conversationId(manager);
      try {
        if (!assigned.has(target) || await managers.isFired(target)) {
          incomplete = true;
          continue;
        }
        const saved = await store.read(target);
        if (saved === undefined) continue;
        const listed = assignedProposals(saved.record.proposals, target, assignments);
        if (listed.incomplete) incomplete = true;
        for (const proposal of listed.current) {
          proposals.push({ target, ...proposalHeader(proposal), revision: proposal.revision });
        }
      } catch {
        incomplete = true;
      }
    }
    return { proposals, incomplete };
  }

  private async inventoryWithStandalone(snapshot: ConversationClientSnapshot) {
    const inventory = directorInventory(snapshot);
    // An incomplete IPC snapshot can retain managers from the previous read.
    if (snapshot.readStatus !== 'complete' || inventory.managers.length === 0) return inventory;
    const directory = await resolveDaemonConfigDirectory(this.configDirectory);
    for (const manager of inventory.managers) {
      try {
        for await (const item of standaloneInquiries(directory, managerIdentity(manager))) {
          if (isPendingHumanQuestion(item.inquiry.question)) inventory.inquiries.push(item);
        }
      } catch { inventory.incomplete = true; }
    }
    return inventory;
  }

  private async acceptImageMessage(assignment: ConversationAssignment, request: Extract<Parameters<DirectorConversations['submit']>[1], { kind: 'message' }>,
    webOperation: WebOperation | undefined, images: readonly PastedImage[]) {
    if (webOperation === undefined) return this.conversations.submit(assignment, request, undefined, { kind: 'prepare', images });
    const directory = await resolveDaemonConfigDirectory(this.configDirectory);
    const events = new FileEventStore(directory);
    const queuedCommand = async () => {
      const queued = await events.readQueuedWebOperation(webOperation.id);
      if (queued === undefined) return undefined;
      if (queued.requestId !== webOperationRequestId(webOperation) || queued.conversationId !== conversationId(assignment)
        || queued.event.kind !== 'human_command' || queued.event.command.kind !== 'message'
        || !queued.event.command.imageAttachmentIds?.length) {
        throw new DirectorDashboardError(409, '送信識別子は別の操作に使用されています。');
      }
      return queued.event.command;
    };

    const queued = await queuedCommand();
    if (queued !== undefined) return this.conversations.submit(assignment, request, webOperation, { kind: 'replay', command: queued });
    const created = await this.conversations.submit(assignment, request, webOperation, { kind: 'prepare', images });
    if (created.kind !== 'error' || created.code !== 'request_conflict') return created;
    // A concurrent POST may have queued this exact upload while this request prepared its copies.
    const concurrent = await queuedCommand();
    return concurrent === undefined ? created
      : this.conversations.submit(assignment, request, webOperation, { kind: 'replay', command: concurrent });
  }

  private async accept(assignment: ConversationAssignment, request: Parameters<DirectorConversations['submit']>[1], webOperation?: WebOperation,
    images?: readonly PastedImage[]): Promise<CommandReceipt> {
    const submitted = request.kind === 'message' && images !== undefined
      ? this.acceptImageMessage(assignment, request, webOperation, images)
      : this.conversations.submit(assignment, request, webOperation);
    const submission = await submitted.catch((error: unknown) => {
      if (request.kind === 'verify_summary_quint' && error instanceof Error && error.cause === 'verification_pending') {
        throw new DirectorDashboardError(409, 'この版のQuint検証はすでに受け付けています。');
      }
      throw error;
    });
    if (submission.kind === 'error' && submission.code === 'storage_error' && webOperation !== undefined) {
      throw new DirectorDashboardError(503, '処理の受付を確認できません。');
    }
    if (submission.kind === 'error') {
      const message = submission.code === 'request_conflict' ? '送信識別子は別の操作に使用されています。' : sanitizeSensitiveText(submission.message);
      const code = submission.code === UNSUPPORTED_GOAL_PROPOSAL_REQUEST ? submission.code : undefined;
      throw new DirectorDashboardError(409, message, code);
    }
    if (request.kind === 'message' || request.kind === 'abort_turn') return { operationId: submission.operationId };
    if (submission.eventId === undefined) throw new DirectorDashboardError(503, '処理の受付を確認できません。');
    return { operationId: submission.operationId, eventId: submission.eventId, status: 'pending',
      target: assignment.kind === 'daemon' ? DIRECTOR_ID : conversationId(assignment),
    };
  }

  private assignment(inventory: ReturnType<typeof directorInventory>, id: string) {
    const manager = inventory.managers.find((candidate) => conversationId(candidate) === id);
    if (manager === undefined) throw new DirectorDashboardError(404, '担当 Manager を確認できません。');
    return managerIdentity(manager);
  }

  private async verifyAssignment(assignment: ConversationAssignment, assignments?: ProposalAssignments): Promise<DaemonRouting> {
    const directory = assignments?.directory ?? await resolveDaemonConfigDirectory(this.configDirectory);
    const routing = new DaemonRouting(directory);
    if (assignment.kind === 'daemon') return routing;
    const id = conversationId(assignment);
    const permitted = assignments?.assigned.has(id) ?? await routing.permits(assignment, id);
    if (!permitted || await new DirectorManagerStateStore(directory).isFired(id)) {
      throw new DirectorDashboardError(409, '担当 Manager が変更されました。');
    }
    return routing;
  }

  private async verifyGoal(assignment: ConversationAssignment, directory: string, goalId: string) {
    const routing = await this.verifyAssignment(assignment);
    const project = { kind: 'repository', repositoryDirectory: directory } as const;
    if (!await routing.permits(project, conversationId(assignment))) {
      throw new DirectorDashboardError(409, 'ゴールの担当が変更されました。');
    }
    const record = new GoalStore(directory).find(goalId);
    if (record === undefined) throw new DirectorDashboardError(404, 'ゴールを確認できません。');
    return record;
  }

  private async readStandalone(inventory: ReturnType<typeof directorInventory>, owner: Exclude<ConversationAssignment, { kind: 'daemon' }>, questionId: string) {
    const assignment = this.assignment(inventory, conversationId(owner));
    const routing = await this.verifyAssignment(assignment);
    return new StandaloneInquiryStore(routing.directory, owner).get(questionId);
  }

  private async readGoalInquiry(inventory: ReturnType<typeof directorInventory>, directory: string, goalId: string, questionId: string) {
    const goal = inventory.goals.find(({ goal }) => goal.id === goalId && goal.repositoryDirectory === directory);
    if (goal === undefined) throw new DirectorDashboardError(404, 'ゴールを確認できません。');
    const record = await this.verifyGoal(this.assignment(inventory, goal.managerId), directory, goalId);
    if (isGoalFinished(record)) return undefined;
    return record.questions?.find(({ id }) => id === questionId);
  }
}
