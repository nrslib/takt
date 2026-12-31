import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { conversationId } from '../../infra/conversations/identity.js';
import { hasFailedGoalWork, isGoalAwaitingHumanMerge, isGoalFinished } from '../../infra/goals/activity.js';
import type { Goal as SavedGoal, GoalSpecifications } from '../../infra/goals/schema.js';
import { compareInquiries } from '../../infra/goals/inquiry-order.js';
import type { WatchTask } from '../../infra/task/taskStateReader.js';
import type { ConversationClientSnapshot } from '../manager/conversationIpcClient.js';
import { CLEAR_COMMAND } from '../manager/conversationCommands.js';
import type { OperationResult } from '../manager/conversationPort.js';
import { formatGoalRevision } from '../manager/summaryDisplay.js';
import { formatUnconfirmedIssue } from '../manager/registrationIssueOutcome.js';
import { getLabel } from '../../shared/i18n/index.js';
import { parseGitHubPullRequestTarget } from '../../infra/github/pull-request-target.js';
import { goalDeletionVersion } from '../director/deleteGoal.js';
import { isPreparedGoalPrNotice } from '../daemon/preparedGoalPrNotice.js';
import { isPendingHumanQuestion } from '../manager/inquiryAnswer.js';
import { snapshotItemKey, type SnapshotDisplayItem } from '../manager/snapshotChanges.js';
import { deriveGoalTitle } from '../../shared/utils/goal-title.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { displayedConversationMessage, GOAL_DISCUSSION, messageWithAttachment, type MessageAttachment } from '../../shared/conversations/message-attachment.js';
import { stripAnsi } from '../../shared/utils/text.js';
import type { DirectorReport } from './director-report-history.js';
import type { AgentLog, AgentLogEvent, BoardActivity, BoardProposal, ConversationPage, DisplaySpecifications, Goal, GoalAttention, HistoryCursor, HistoryEntry, Inventory, PreparedNotice, Proposal, SavedGoalDetails } from './director-api.js';

export const HISTORY_PAGE_SIZE = 10;
export type DirectorGoal = Extract<SnapshotDisplayItem, { kind: 'director_goal' }>;
export type DirectorInquiry = Extract<SnapshotDisplayItem, { kind: 'inquiry' }>;
type BoardGoalState = Pick<Goal, 'lane' | 'attentionReasons' | 'preparedPrNumber'>;
export type BoardGoalObservation = BoardGoalState & Pick<Goal, 'title' | 'executionStatus' | 'objective' | 'deletionVersion' | 'acceptanceCriteriaVersion'> & { activity?: BoardActivity; inquiries: readonly DirectorInquiry[] };

export function dashboardId(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function directorInventory(snapshot: ConversationClientSnapshot) {
  const managers = snapshot.items.flatMap((item) => item.kind === 'director_manager' ? [item.manager] : []);
  const goals = snapshot.items.filter((item): item is DirectorGoal => item.kind === 'director_goal');
  const inquiries = snapshot.items.filter((item): item is DirectorInquiry =>
    item.kind === 'inquiry' && isPendingHumanQuestion(item.inquiry.question));
  return { managers, goals, inquiries, running: snapshot.state?.running != null, incomplete: snapshot.readStatus === 'incomplete' };
}

function sameGoal(inquiry: DirectorInquiry['inquiry']['target'], goal: DirectorGoal['goal']): boolean {
  return inquiry.goalId === goal.id && inquiry.repositoryDirectory === goal.repositoryDirectory;
}

type DirectorInventory = ReturnType<typeof directorInventory>;

function managerName(manager: DirectorInventory['managers'][number]): string {
  return manager.kind === 'workspace' ? manager.name : basename(manager.repositoryDirectory);
}

function inquirySource(target: DirectorInquiry['inquiry']['target'], managers: DirectorInventory['managers'],
  goal: DirectorGoal | undefined): string | undefined {
  const owner = target.goalId === null ? conversationId(target.owner) : goal?.managerId;
  if (owner === undefined) return undefined;
  const manager = managers.find((candidate) => conversationId(candidate) === owner);
  if (manager === undefined) return undefined;
  if (target.goalId !== null && !manager.repositoryDirectories.includes(target.repositoryDirectory)) return undefined;
  const labels = ['Manager', managerName(manager)];
  if (target.goalId !== null && manager.kind === 'workspace') labels.push(basename(target.repositoryDirectory));
  return sanitizeSensitiveText(stripAnsi(labels.join(' · ')));
}

export function goalBoardState(item: DirectorGoal, inquiries: readonly DirectorInquiry[],
  preparedPrNumber: number | undefined, tasks?: readonly WatchTask[]): BoardGoalState {
  const { goal } = item;
  if (isGoalFinished(goal)) return { lane: 'done' };
  const ready = preparedPrNumber !== undefined && goal.executionStatus === 'active'
    && (tasks === undefined ? goal.awaitingHumanMerge : isGoalAwaitingHumanMerge(goal, tasks));
  const attentionReasons: GoalAttention[] = [];
  if (inquiries.some(({ inquiry }) => sameGoal(inquiry.target, goal))) attentionReasons.push('answer');
  if (goal.executionStatus === 'paused') attentionReasons.push('paused');
  if (tasks === undefined ? item.needsAttention === true : hasFailedGoalWork(goal, tasks)) attentionReasons.push('failed');
  const state: BoardGoalState = ready ? { lane: 'merge', preparedPrNumber } : { lane: 'work' };
  return attentionReasons.length === 0 ? state : { ...state, attentionReasons };
}

function displayTitle(title: string | undefined): string | undefined {
  return title === undefined ? undefined : sanitizeSensitiveText(stripAnsi(title));
}

type SavedProposal = NonNullable<ConversationClientSnapshot['state']>['proposals'][number];

export function displaySpecifications(saved: GoalSpecifications | undefined): DisplaySpecifications | undefined {
  if (saved === undefined) return undefined;
  const specifications: DisplaySpecifications = {};
  for (const notation of ['gherkin', 'quint', 'alloy'] as const) {
    const text = saved[notation];
    if (text !== undefined) specifications[notation] = sanitizeSensitiveText(stripAnsi(text));
  }
  return Object.keys(specifications).length > 0 ? specifications : undefined;
}

export function displaySavedGoalDetails(goal: Pick<SavedGoal, 'specifications' | 'pullRequest' | 'trackingIssue'>): SavedGoalDetails {
  return {
    specifications: displaySpecifications(goal.specifications),
    pullRequest: displayGoalReference(goal.pullRequest),
    trackingIssue: displayGoalReference(goal.trackingIssue),
  };
}

function displayGoalReference(reference: SavedGoalDetails['pullRequest']): SavedGoalDetails['pullRequest'] {
  if (reference === undefined || !/^https?:\/\//iu.test(reference.url)) return undefined;
  const url = URL.parse(reference.url);
  if (url === null || url.username !== '' || url.password !== '' || sanitizeSensitiveText(url.href) !== url.href) return undefined;
  return { number: reference.number, url: url.href };
}

export function proposalHeader({ proposalId, repositoryDirectory, summary }: SavedProposal): Pick<Proposal, 'proposalId' | 'title' | 'repository'> {
  return {
    proposalId, repository: sanitizeSensitiveText(stripAnsi(basename(repositoryDirectory))),
    title: displayTitle(summary.title) ?? deriveGoalTitle(sanitizeSensitiveText(stripAnsi(summary.objective))),
  };
}

export function displayBoardProposals(snapshot: ConversationClientSnapshot, inventory: DirectorInventory): BoardProposal[] {
  const owners = new Map<string, string | undefined>();
  if (!inventory.incomplete) {
    for (const manager of inventory.managers) {
      const managerId = conversationId(manager);
      for (const directory of manager.repositoryDirectories) {
        owners.set(directory, owners.has(directory) && owners.get(directory) !== managerId ? undefined : managerId);
      }
    }
  }
  return snapshot.state?.proposals.map((proposal) => {
    const owner = owners.get(proposal.repositoryDirectory);
    return {
      ...proposalHeader(proposal), revision: proposal.revision,
      repositoryId: dashboardId(proposal.repositoryDirectory),
      managerId: owner === proposal.managerId ? owner : undefined,
    };
  }) ?? [];
}

export function attachmentTitle(text: string, fallback: string): string {
  const heading = sanitizeSensitiveText(stripAnsi(text)).split(/\r?\n/u, 1)[0]?.trim();
  return heading ? Array.from(heading).slice(0, 80).join('') : fallback;
}

function titleOfGoal(goal: DirectorGoal['goal']): string {
  return attachmentTitle(goal.title ?? deriveGoalTitle(goal.objective), 'ゴール');
}

export function goalMessage(item: DirectorGoal, text: string): string {
  const { id, repositoryDirectory } = item.goal;
  const reference = { goalId: id, repositoryDirectory, managerId: item.managerId };
  return messageWithAttachment(text, { kind: 'goal', id: dashboardId(snapshotItemKey(item)), title: titleOfGoal(item.goal) },
    { instruction: GOAL_DISCUSSION, ...reference });
}

function boardInquiries(inquiries: readonly DirectorInquiry[], board: ReadonlyMap<DirectorGoal, BoardGoalObservation> | undefined) {
  if (board === undefined || board.size === 0) return inquiries;
  const refreshed = new Map<string, Set<string>>();
  const fresh: DirectorInquiry[] = [];
  for (const [{ goal }, observation] of board) {
    const ids = refreshed.get(goal.repositoryDirectory) ?? new Set<string>();
    ids.add(goal.id);
    refreshed.set(goal.repositoryDirectory, ids);
    fresh.push(...observation.inquiries);
  }
  return [...inquiries.filter(({ inquiry: { target } }) =>
    target.goalId === null || !refreshed.get(target.repositoryDirectory)?.has(target.goalId)), ...fresh];
}

export function displayInventory(inventory: DirectorInventory,
  board?: ReadonlyMap<DirectorGoal, BoardGoalObservation>): Inventory {
  const { managers, goals, inquiries, running, incomplete } = inventory;
  return {
    running,
    incomplete,
    managers: managers.map((manager) => ({
      id: conversationId(manager),
      name: managerName(manager),
      repositories: manager.repositoryDirectories.map((directory) => ({ id: dashboardId(directory), name: basename(directory) })),
    })),
    goals: goals.map((item) => {
      const observed = board?.get(item);
      const { lane, attentionReasons, preparedPrNumber } = observed ?? goalBoardState(item, inquiries,
        board === undefined && !incomplete ? item.preparedPr?.number : undefined);
      const unavailable = board !== undefined && observed === undefined && item.goal.executionStatus === 'active' && lane !== 'done';
      const deletionVersion = observed === undefined
        ? goalDeletionVersion(item.managerId, item.goal.repositoryDirectory, item.goal)
        : observed.deletionVersion;
      return {
        id: dashboardId(snapshotItemKey(item)),
        goalId: item.goal.id,
        managerId: item.managerId,
        repository: basename(item.goal.repositoryDirectory),
        repositoryId: dashboardId(item.goal.repositoryDirectory),
        title: displayTitle(observed === undefined ? item.goal.title : observed.title),
        objective: observed?.objective ?? item.goal.objective,
        acceptanceCriteriaVersion: observed?.acceptanceCriteriaVersion ?? item.goal.acceptanceCriteriaVersion,
        lane, attentionReasons,
        executionStatus: observed?.executionStatus ?? item.goal.executionStatus,
        ...(!incomplete && deletionVersion !== undefined ? { deletionVersion } : {}),
        preparedPrNumber,
        activity: unavailable ? { status: 'unavailable' as const } : observed?.activity,
      };
    }),
    inquiries: [...boardInquiries(inquiries, board)].sort(({ inquiry: left }, { inquiry: right }) =>
      compareInquiries({ ...left.target, question: left.question }, { ...right.target, question: right.question }),
    ).map((item) => {
      const { question, objective, target } = item.inquiry;
      const goal = incomplete || target.goalId === null ? undefined : goals.find((candidate) => sameGoal(target, candidate.goal));
      const source = incomplete ? undefined : inquirySource(target, managers, goal);
      return {
        id: dashboardId(snapshotItemKey(item)),
        kind: question.kind === 'operation_request' ? 'operation' as const : 'question' as const,
        body: question.body,
        goal: goal !== undefined && source !== undefined ? dashboardId(snapshotItemKey(goal)) : undefined,
        source,
        objective,
        options: question.options,
        recommendation: question.recommendation,
        operation: question.operation === undefined ? undefined : {
          toolName: question.operation.toolName,
          args: sanitizeSensitiveText(question.operation.args),
        },
      };
    }),
  };
}

export function registrationIssueMessage(result: Extract<OperationResult, { kind: 'goal_registered' }>): string | undefined {
  if (result.goal.trackingIssue !== undefined) {
    return getLabel('manager.trackingIssue', 'ja', { url: result.goal.trackingIssue.url });
  }
  return result.skippedTrackingIssue === undefined ? undefined : formatUnconfirmedIssue(result.skippedTrackingIssue, 'ja');
}

function resultText(item: Extract<SnapshotDisplayItem, { kind: 'turn_result' }>): string {
  if (item.result.kind !== 'goal_registered') return item.result.message;
  const message = registrationIssueMessage(item.result);
  return message === undefined ? item.result.goal.objective : `${item.result.goal.objective}\n\n${message}`;
}

const AGENT_LOG_LIMIT = 100;
const AGENT_LOG_NOTICE_RESERVE = 20;

function noticeOrder(left: AgentLogEvent, right: AgentLogEvent): number {
  if (left.timestamp === right.timestamp) return 0;
  if (left.timestamp === undefined) return -1;
  if (right.timestamp === undefined) return 1;
  return Date.parse(left.timestamp) - Date.parse(right.timestamp);
}

export function conversationLog(snapshot: ConversationClientSnapshot): AgentLog & { events: AgentLogEvent[] } {
  const running = snapshot.state?.running;
  const activities: AgentLogEvent[] = running == null ? [] : [
    { type: '応答中', message: '', timestamp: running.startedAt === undefined ? undefined : new Date(running.startedAt).toISOString() },
  ];
  const notices: AgentLogEvent[] = [];
  const addMessage = (type: string, message: string): void => {
    if (message !== '') activities.push({ type, message });
  };
  for (let index = snapshot.items.length - 1; index >= 0; index--) {
    const item = snapshot.items[index]!;
    if (item.kind === 'display_event') {
      if (item.event.message === '') continue;
      const notice = { type: '通知', message: item.event.message, timestamp: item.directorNotificationRecordedAt };
      const position = notices.findIndex((current) => noticeOrder(notice, current) > 0);
      if (position !== -1) {
        notices.splice(position, 0, notice);
        if (notices.length > AGENT_LOG_LIMIT) notices.pop();
      } else if (notices.length < AGENT_LOG_LIMIT) notices.push(notice);
      continue;
    }
    if (activities.length === AGENT_LOG_LIMIT) continue;
    if (item.kind === 'user_message') {
      if (item.goalProposalRequest === undefined) addMessage('あなた', displayedConversationMessage(item.message).text);
      else activities.push({ type: '操作',
        message: [item.goalProposalRequest.comment, ...(item.proposalImages ?? [])].filter(Boolean).join(' '),
        goalProposalMode: item.goalProposalRequest.mode });
    } else if (item.kind === 'turn_result') addMessage(item.result.kind === 'reply' ? '応答' : '処理結果', resultText(item));
    else if (item.kind === 'tool_history') {
      const entries = item.history.history.entries;
      for (let toolIndex = entries.length - 1; toolIndex >= 0 && activities.length < AGENT_LOG_LIMIT; toolIndex--) {
        const tool = entries[toolIndex]!;
        activities.push({ type: 'ツール', message: tool.tool, status: tool.status,
          timestamp: tool.completedAt === undefined ? undefined : new Date(tool.completedAt).toISOString() });
      }
    }
  }
  const activityCount = Math.min(activities.length, AGENT_LOG_LIMIT - Math.min(notices.length, AGENT_LOG_NOTICE_RESERVE));
  const noticeCount = Math.min(notices.length, AGENT_LOG_LIMIT - activityCount);
  const events = [...notices.slice(0, noticeCount).reverse(), ...activities.slice(0, activityCount).reverse()]
    .map((event) => ({ ...event, message: sanitizeSensitiveText(event.message) }));
  return {
    status: snapshot.readStatus === 'incomplete' ? 'incomplete' : events.length === 0 ? 'empty' : 'available',
    events,
  };
}

const PREPARED_NOTICE_LIMIT = 5;

function hasPreparedNoticeHeading(message: string): boolean {
  const heading = stripAnsi(message.split('\n', 1)[0] ?? '');
  // An escape sequence can cross the first newline.
  const normalized = heading.includes('\u001b') ? stripAnsi(message).split('\n', 1)[0] ?? '' : heading;
  return normalized.trim() !== '';
}

export function preparedNotices(snapshot: ConversationClientSnapshot): PreparedNotice[] {
  const seen = new Set<string>();
  const recent: Array<{ id: string; recordedAt: string; timestamp: number; message: string }> = [];
  for (let index = snapshot.items.length - 1; index >= 0; index--) {
    const item = snapshot.items[index];
    if (item?.kind !== 'display_event' || item.directorNotificationRecordedAt === undefined) continue;
    const { id, message } = item.event;
    if (!isPreparedGoalPrNotice(id) || seen.has(id) || !hasPreparedNoticeHeading(message)) continue;
    seen.add(id);
    const recordedAt = item.directorNotificationRecordedAt;
    const timestamp = Date.parse(recordedAt);
    const position = recent.findIndex((notice) => timestamp > notice.timestamp
      || timestamp === notice.timestamp && id.localeCompare(notice.id) > 0);
    if (position >= 0) recent.splice(position, 0, { id, recordedAt, timestamp, message });
    else if (recent.length < PREPARED_NOTICE_LIMIT) recent.push({ id, recordedAt, timestamp, message });
    if (recent.length > PREPARED_NOTICE_LIMIT) recent.pop();
  }
  return recent.map(preparedNoticeDisplay);
}

export function preparedNoticeDisplay({ id, recordedAt, message }: { id: string; recordedAt: string; message: string }): PreparedNotice {
  const [heading = '', ...detail] = sanitizeSensitiveText(stripAnsi(message)).split(/\r?\n/u);
  let pullRequest: PreparedNotice['pullRequest'];
  const lastLine = detail.at(-1);
  if (lastLine?.startsWith('https://')) {
    try {
      const { url, number } = parseGitHubPullRequestTarget(lastLine);
      pullRequest = { url, number };
      detail.pop();
    } catch { /* Keep the original text if its last line is not a PR URL. */ }
  }
  return { id, recordedAt, heading, detail: detail.join('\n').trim(), ...(pullRequest === undefined ? {} : { pullRequest }) };
}

function historyMessage(message: string, goals: readonly DirectorGoal[]): Pick<HistoryEntry, 'text' | 'attachment'> {
  const parsed = displayedConversationMessage(message);
  let attachment: MessageAttachment | undefined = parsed.attachment;
  if (parsed.legacyGoal !== undefined) {
    const { goalId, repositoryDirectory, managerId } = parsed.legacyGoal;
    const owner = goals.find(({ goal, managerId: id }) =>
      goal.id === goalId && goal.repositoryDirectory === repositoryDirectory && id === managerId);
    if (owner !== undefined) attachment = { kind: 'goal', id: dashboardId(snapshotItemKey(owner)), title: titleOfGoal(owner.goal) };
  }
  return { text: sanitizeSensitiveText(parsed.text), ...(attachment === undefined ? {} : { attachment: {
    ...attachment, title: attachmentTitle(attachment.title, '参照'),
  } }) };
}

export function interruptibleResponse(snapshot: ConversationClientSnapshot) {
  const state = snapshot.state;
  const running = state?.running;
  if (snapshot.readStatus !== 'complete' || running?.generation === undefined
    || !snapshot.items.some((item) => item.kind === 'user_message' && item.operationId === running.operationId)) return undefined;
  return { operationId: running.operationId, generation: running.generation };
}

export function conversationPage(snapshot: ConversationClientSnapshot, before: HistoryCursor | undefined,
  goals: readonly DirectorGoal[], notices: readonly PreparedNotice[] | undefined,
  directorReports?: ReadonlyMap<string, DirectorReport>): ConversationPage {
  const clearRequests = new Map<string, number>();
  for (const item of snapshot.items) {
    if (item.kind === 'user_message' && item.message.trim() === CLEAR_COMMAND) clearRequests.set(item.operationId, item.acceptedSequence);
  }
  let clearedThrough: number | undefined;
  for (const item of snapshot.items) {
    if (item.kind === 'turn_result' && item.result.kind === 'notice'
      && clearRequests.get(item.operationId) === item.acceptedSequence
      && (clearedThrough === undefined || item.acceptedSequence > clearedThrough)) clearedThrough = item.acceptedSequence;
  }
  const entries = snapshot.items.flatMap((item): HistoryEntry[] => {
    if (item.kind === 'user_message') {
      if (item.goalProposalRequest !== undefined) {
        const { mode, comment } = item.goalProposalRequest;
        const { proposalImages } = item;
        return [{ id: item.operationId, sequence: item.acceptedSequence, role: 'user', text: '',
          goalProposalRequest: { mode, ...(comment === undefined ? {} : { comment: sanitizeSensitiveText(comment) }) },
          ...(proposalImages === undefined ? {} : { proposalImages }) }];
      }
      return [{ id: item.operationId, sequence: item.acceptedSequence, role: 'user', text: item.message }];
    }
    if (item.kind !== 'turn_result') return [];
    const report = directorReports?.get(item.operationId);
    let text = resultText(item);
    if (report !== undefined) {
      const result = stripAnsi(text).trim();
      text = [report.context, report.body, result === report.body ? '' : result].filter(Boolean).join('\n\n');
    }
    return text === '' ? [] : [{ id: item.operationId, sequence: item.acceptedSequence, role: 'assistant', text,
      ...(report !== undefined || item.result.kind === 'reply' ? { speech: true } : {}),
      ...(report === undefined && item.result.kind === 'notice' ? { operationNotice: true } : {}) }];
  }).filter((item) => (clearedThrough === undefined || item.sequence >= clearedThrough)
    && (before === undefined || item.sequence < before.sequence
      || item.sequence === before.sequence && before.reply && item.role === 'user'))
    .sort((a, b) => a.sequence - b.sequence || Number(a.role === 'assistant') - Number(b.role === 'assistant'));
  const messages = entries.slice(-HISTORY_PAGE_SIZE).map((entry): HistoryEntry =>
    entry.goalProposalRequest !== undefined ? entry : entry.role === 'user' ? { ...entry, ...historyMessage(entry.text, goals) }
      : { ...entry, text: sanitizeSensitiveText(entry.text) });
  const oldest = messages[0];
  const next = entries.length > HISTORY_PAGE_SIZE && oldest !== undefined
    ? { sequence: oldest.sequence, reply: oldest.role === 'assistant' } : null;
  return {
    messages,
    next,
    ...(clearedThrough === undefined ? {} : { clearedThrough }),
    ...(notices === undefined ? {} : { preparedNotices: notices }),
    running: snapshot.state?.running != null,
    queuedMessages: snapshot.state?.queuedMessageCount ?? 0,
    runningResponse: interruptibleResponse(snapshot),
    ...(snapshot.state?.legacyProposalProtocol ? { proposalDecisionsUnavailable: true } : {}),
    verifyingProposal: snapshot.readStatus === 'complete' ? snapshot.state?.running?.verification : undefined,
    incomplete: snapshot.readStatus === 'incomplete',
    proposals: snapshot.state?.proposals.map((proposal) => {
      const specifications = proposal.goalRevision === undefined ? displaySpecifications(proposal.summary.specifications) : undefined;
      return {
        ...proposalHeader(proposal), revision: proposal.revision,
        objective: proposal.summary.objective, acceptanceCriteria: proposal.summary.acceptanceCriteria,
        constraints: proposal.summary.constraints, outOfScope: proposal.summary.outOfScope,
        ...(specifications === undefined ? {} : { specifications }),
        ...(proposal.goalRevision === undefined ? {} : { goalRevisionDetails: sanitizeSensitiveText(formatGoalRevision(proposal, 'ja')) }),
        ...(proposal.summary.specifications?.quintTrace === undefined ? {} : { quintVerified: true }),
      };
    }) ?? [],
  };
}
