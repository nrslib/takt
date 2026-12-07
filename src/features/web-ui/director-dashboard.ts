import { z } from 'zod/v4';
import { conversationId } from '../../infra/conversations/identity.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { GoalStore } from '../../infra/goals/store.js';
import { StandaloneInquiryStore } from '../../infra/goals/standalone-inquiries.js';
import { isGoalFinished } from '../../infra/goals/activity.js';
import { DaemonRouting } from '../daemon/routing.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { isPendingHumanQuestion } from '../manager/inquiryAnswer.js';
import { snapshotItemKey } from '../manager/snapshotChanges.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { DirectorConversations } from './director-conversations.js';
import { conversationLog, conversationPage, dashboardId, directorInventory, DIRECTOR_ID, displayInventory, goalMessage } from './director-view-data.js';
import { displayWorkers, workerLog } from './director-workers.js';

const director = { kind: 'daemon' } as const;
const opaqueId = z.string().regex(/^[a-f0-9]{64}$/u);
const destination = z.union([z.literal(DIRECTOR_ID), z.string().regex(/^manager-[a-f0-9]{64}$/u)]);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const cursor = z.object({ sequence: revision, reply: z.boolean() });
const query = z.object({ target: destination.optional(), before: cursor.optional() });
const text = z.string().trim().min(1).max(120 * 1024);

const command = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('message'), target: destination, goal: opaqueId.optional(), text }).strict(),
  z.object({ kind: z.literal('inquiry'), inquiry: opaqueId, text: text.optional(), report: z.enum(['completed', 'unable']).optional() }).strict(),
  z.object({ kind: z.literal('proposal'), target: destination, revision, approve: z.boolean() }).strict(),
]);

export class DirectorDashboardError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new DirectorDashboardError(400, '入力を確認してください。');
  return parsed.data;
}

export class DirectorDashboard {
  private readonly conversations: DirectorConversations;

  constructor(private readonly configDirectory: string) {
    this.conversations = new DirectorConversations(configDirectory);
  }

  close(): void { this.conversations.close(); }

  async read(params: URLSearchParams) {
    const sequence = params.get('beforeSequence');
    const role = params.get('beforeRole');
    const parsed = parse(query, {
      target: params.get('target') ?? undefined,
      before: sequence === null && role === null ? undefined : {
        sequence: sequence !== null && /^\d+$/u.test(sequence) ? Number(sequence) : sequence,
        reply: role === 'assistant' ? true : role === 'user' ? false : role,
      },
    });
    if (parsed.target === undefined && parsed.before !== undefined) {
      throw new DirectorDashboardError(400, '会話を指定してください。');
    }
    const snapshot = await this.conversations.read(director);
    if (parsed.target === undefined) return { inventory: displayInventory(snapshot) };
    const inventory = directorInventory(snapshot);
    const assignment = parsed.target === DIRECTOR_ID ? director : this.assignment(inventory, parsed.target);
    await this.verifyAssignment(assignment);
    const conversation = assignment === director ? snapshot : await this.conversations.read(assignment);
    return { inventory: displayInventory(snapshot), conversation: conversationPage(conversation, parsed.before) };
  }

  async send(value: unknown) {
    const input = parse(command, value);
    if (input.kind === 'message' && input.target === DIRECTOR_ID && input.goal === undefined) {
      return this.accept(director, { kind: 'message', text: input.text });
    }
    const snapshot = await this.conversations.read(director);
    const inventory = directorInventory(snapshot);
    const assignment = 'target' in input && input.target !== DIRECTOR_ID ? this.assignment(inventory, input.target) : director;
    await this.verifyAssignment(assignment);
    if (input.kind === 'message') {
      let message: string = input.text;
      if (input.goal !== undefined) {
        const selected = inventory.goals.find((item) => dashboardId(snapshotItemKey(item)) === input.goal);
        if (selected === undefined || input.target !== DIRECTOR_ID && input.target !== selected.managerId) {
          throw new DirectorDashboardError(409, 'ゴールと会話相手の組み合わせを確認してください。');
        }
        const manager = this.assignment(inventory, selected.managerId);
        await this.verifyGoal(manager, selected.goal.repositoryDirectory, selected.goal.id);
        message = goalMessage(selected, input.text);
      }
      return this.accept(assignment, { kind: 'message', text: message });
    }
    if (input.kind === 'proposal') {
      return this.accept(assignment, {
        kind: input.approve ? 'approve_summary' : 'dismiss_summary',
        conversationId: conversationId(assignment),
        revision: input.revision,
        ...(input.approve ? { requirePending: true } : {}),
      });
    }
    const selected = inventory.inquiries.find((item) => dashboardId(snapshotItemKey(item)) === input.inquiry);
    if (selected === undefined) throw new DirectorDashboardError(409, 'この問い合わせは現在回答できません。');
    const { target, question } = selected.inquiry;
    const current = target.goalId === null
      ? await this.readStandalone(inventory, target.owner, question.id)
      : await this.readGoalInquiry(inventory, target.repositoryDirectory, target.goalId, question.id);
    if (current === undefined || !isPendingHumanQuestion(current)) {
      throw new DirectorDashboardError(409, 'この問い合わせは現在回答できません。');
    }
    if (current.kind === 'operation_request' ? input.report === undefined : input.report !== undefined || input.text === undefined) {
      throw new DirectorDashboardError(400, '問い合わせに対応する回答を入力してください。');
    }
    return this.accept(target.goalId === null ? target.owner : director, {
      kind: 'answer_question', target, questionId: question.id,
      answer: { text: input.text, report: input.report },
    });
  }

  async workers() {
    const inventory = directorInventory(await this.conversations.read(director));
    return { workers: await displayWorkers(await this.conversations.workers(), inventory.managers) };
  }

  async log(params: URLSearchParams) {
    const task = params.get('task');
    const agent = params.get('agent');
    if ((task === null) === (agent === null)) throw new DirectorDashboardError(400, 'ログの対象を一つ選んでください。');
    const snapshot = await this.conversations.read(director);
    if (agent === DIRECTOR_ID) return conversationLog(snapshot);
    const inventory = directorInventory(snapshot);
    if (agent !== null) {
      const assignment = this.assignment(inventory, parse(destination, agent));
      await this.verifyAssignment(assignment);
      return conversationLog(await this.conversations.read(assignment));
    }
    return workerLog(await this.conversations.workers(), inventory.managers, parse(opaqueId, task));
  }

  private async accept(assignment: ConversationAssignment, request: Parameters<DirectorConversations['submit']>[1]) {
    const command = request.kind === 'message' ? { ...request, inheritAgentOverrides: true as const } : request;
    const { submission, result } = await this.conversations.submit(assignment, command);
    if (submission.kind === 'error') throw new DirectorDashboardError(409, sanitizeSensitiveText(submission.message));
    if (result?.kind === 'error' && result.answerSaved !== true) throw new DirectorDashboardError(409, sanitizeSensitiveText(result.message));
    return {
      operationId: submission.operationId,
      message: result === undefined || result.kind === 'goal_registered' ? undefined : sanitizeSensitiveText(result.message),
    };
  }

  private assignment(inventory: ReturnType<typeof directorInventory>, id: string) {
    const manager = inventory.managers.find((candidate) => conversationId(candidate) === id);
    if (manager === undefined) throw new DirectorDashboardError(404, '担当 Manager を確認できません。');
    return manager.kind === 'workspace' ? { kind: 'workspace' as const, workspaceId: manager.workspaceId }
      : { kind: 'repository' as const, repositoryDirectory: manager.repositoryDirectory };
  }

  private async verifyAssignment(assignment: ConversationAssignment): Promise<DaemonRouting> {
    const directory = await resolveDaemonConfigDirectory(this.configDirectory);
    const routing = new DaemonRouting(directory);
    if (assignment.kind === 'daemon') return routing;
    const id = conversationId(assignment);
    if (!await routing.permits(assignment, id) || await new DirectorManagerStateStore(directory).isFired(id)) {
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
