import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod/v4';
import { GoalAnswerSchema, GoalExecutionOriginSchema, GoalIdSchema, StandaloneInquirySchema, GoalSchema, GoalTaskResultSchema, type Goal, type GoalQuestion } from '../goals/schema.js';
import { projectIdForCanonicalDirectory } from '../config/global/projectRegistry.js';
import type { ConversationAssignment } from '../conversations/schema.js';
import type { Language } from '../../core/models/types.js';
import { managerTurnFailureNotification } from '../goals/notifications.js';
import { FileAsyncLock, type MeasureSaveWrite } from './lock.js';
import { reportDaemonError } from './diagnostics.js';
import { hasCode, readPrivateFile, readEntirePrivateFile, writePrivateFile } from './privateFile.js';
import { readInboxJson } from './inboxFiles.js';
import { reviseGoalDefinition, type GoalRevisionInput } from '../goals/revision.js';
import { assertGoalAgreementLockPath, assertGoalFilePath } from '../goals/goal-paths.js';

const MAX_PROJECTION_BYTES = 256 * 1024;
// 業務 schema の値 import は run の同期読取まで到達するため、ここでは保存形式だけを検証する。
const tasksFile = z.object({ tasks: z.array(z.record(z.string(), z.unknown())) }).strict();
const common = { goalId: GoalIdSchema, createdAt: z.iso.datetime() };
const inboxEvent = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('completion'), taskName: z.string().min(1), runSlug: z.string().min(1).optional(), result: GoalTaskResultSchema }).strict(),
  z.object({ ...common, kind: z.literal('pr_failed'), expectedSha: z.string(), reason: z.string() }).strict(),
  z.object({ ...common, kind: z.literal('answer'), goalId: GoalIdSchema.nullable(), questionId: z.uuid(),
    questionBody: z.string().optional(), answer: GoalAnswerSchema }).strict(),
  z.object({ ...common, kind: z.enum(['registered', 'patrol']) }).strict(),
  z.object({ ...common, kind: z.literal('resumed'), origin: GoalExecutionOriginSchema.optional() }).strict(),
]);
const inquiryId = z.uuid();
const workspaceRepositories = z.object({ id: z.uuid(), repositoryDirectories: z.array(z.string().refine(isAbsolute)) });

export type DaemonInquiryOwner = Extract<ConversationAssignment, { kind: 'workspace' | 'repository' }>;

/** 既存形式を小さい読取に限定。大きい goals/tasks の全件解析には使わない。 */
export class DaemonPersistedFiles {
  constructor(private readonly configDirectory: string) {}

  async readWorkspaceInquiry(workspaceId: string, questionId: string) {
    return this.readInquiry({ kind: 'workspace', workspaceId }, questionId);
  }

  async listPendingInquiryAnswerPublications(owner: DaemonInquiryOwner) {
    const directory = await this.inquiryDirectory(owner);
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    }
    const questions: GoalQuestion[] = [];
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const id = inquiryId.parse(entry.name.slice(0, -'.json'.length));
      const question = await this.readInquiry(owner, id);
      if (question.answerPublicationPending === true) questions.push(question);
    }
    return questions;
  }

  async markInquiryAnswerPublished(owner: DaemonInquiryOwner, questionId: string) {
    const { path, question } = await this.readInquiryWithPath(owner, questionId);
    if (question.answerPublicationPending !== true) return question;
    const result = StandaloneInquirySchema.parse({ ...question, answerPublicationPending: undefined });
    await writePrivateFile(path, `${JSON.stringify(result, null, 2)}\n`);
    return result;
  }

  async readGoal(repositoryDirectory: string, goalId: string) {
    return this.readGoalFile(repositoryDirectory, goalId);
  }

  // 合意履歴を保持するゴール全体は、表示用の投影サイズでは制限しない。
  private async readGoalFile(repositoryDirectory: string, goalId: string): Promise<Goal | undefined> {
    const path = await assertGoalFilePath(repositoryDirectory, goalId);
    const content = await readEntirePrivateFile(path);
    if (content === undefined) return undefined;
    const goal = GoalSchema.parse(JSON.parse(content.toString('utf8')) as unknown);
    if (goal.id !== goalId) throw new Error('Stored goal identity mismatch');
    return goal;
  }

  async reviseGoal(repositoryDirectory: string, input: GoalRevisionInput, signal: AbortSignal,
    measureAssignmentWrite: MeasureSaveWrite = (write) => write()): Promise<Goal> {
    const agreementLock = await assertGoalAgreementLockPath(repositoryDirectory, input.goalRevision.goalId);
    return new FileAsyncLock().save([agreementLock], { signal, operation: 'goal-agreement', acquisitionOnly: true }, ({ measureWrite }) =>
      this.updateGoal(repositoryDirectory, input.goalRevision.goalId, (goal) => reviseGoalDefinition(goal, input), signal,
        (write) => measureAssignmentWrite(() => measureWrite(write))));
  }

  async markGoalRevisionPublished(repositoryDirectory: string, goalId: string, version: number): Promise<Goal> {
    return this.updateGoal(repositoryDirectory, goalId, (goal) => ({ ...goal,
      definitionHistory: goal.definitionHistory?.map((entry) => entry.version === version
        ? { ...entry, notificationPending: undefined } : entry),
    }), new AbortController().signal);
  }

  async saveTurnFailure(repositoryDirectory: string, goalId: string, operationId: string, message: string, language: Language): Promise<void> {
    await this.updateGoal(repositoryDirectory, goalId, (goal) => {
      if (goal.notifications?.some((notice) => notice.id === operationId)) return goal;
      const notification = { ...managerTurnFailureNotification(goalId, message, language), id: operationId, recordedAt: new Date().toISOString() };
      return { ...goal, notifications: [...(goal.notifications ?? []), notification] };
    }, new AbortController().signal);
  }

  // GoalStore.update と同じ 2 つのロックファイル（goal.json.lock と goal-execution.lock）を同じ順で取る。
  private async updateGoal(repositoryDirectory: string, goalId: string, transform: (goal: Goal) => Goal,
    signal: AbortSignal, measureWrite: MeasureSaveWrite = (write) => write()): Promise<Goal> {
    const path = await assertGoalFilePath(repositoryDirectory, goalId);
    const paths = [`${path}.lock`, join(repositoryDirectory, '.takt', 'goal-execution.lock')];
    return new FileAsyncLock().save(paths, { signal, operation: 'goal-update' }, async (attempt) => {
      const goal = await this.readStoredGoal(repositoryDirectory, goalId);
      const updated = transform(goal);
      if (updated === goal) return goal;
      const saved = GoalSchema.parse(updated);
      await assertGoalFilePath(repositoryDirectory, goalId);
      const content = JSON.stringify(saved);
      await attempt.writeFile(path, content, measureWrite);
      return saved;
    });
  }

  private async readStoredGoal(repositoryDirectory: string, goalId: string): Promise<Goal> {
    const goal = await this.readGoalFile(repositoryDirectory, goalId);
    if (goal === undefined) throw Object.assign(new Error(`Goal disappeared: ${join(repositoryDirectory, '.takt', 'goals', goalId, 'goal.json')}`), { code: 'ENOENT' });
    return goal;
  }

  async readTasks(repositoryDirectory: string) {
    const content = await readPrivateFile(join(repositoryDirectory, '.takt', 'tasks.yaml'), MAX_PROJECTION_BYTES);
    return content === undefined ? { tasks: [] } : tasksFile.parse(parseYaml(content.toString('utf8')) as unknown);
  }

  async inboxDirectory(repositoryDirectory: string): Promise<string> {
    const canonical = await realpath(repositoryDirectory);
    return join(this.configDirectory, 'manager-inbox', createHash('sha256').update(canonical).digest('hex'));
  }

  async readWorkspaceRepositories(workspaceId: string): Promise<readonly string[]> {
    const path = join(this.configDirectory, 'workspaces', inquiryId.parse(workspaceId), 'workspace.json');
    const content = await readPrivateFile(path, MAX_PROJECTION_BYTES);
    if (content === undefined) return [];
    const workspace = workspaceRepositories.parse(JSON.parse(content.toString('utf8')) as unknown);
    if (workspace.id !== workspaceId) throw new Error('Workspace ID differs from its directory');
    return workspace.repositoryDirectories;
  }

  async saveStandaloneInquiryAnswer(repositoryDirectory: string, questionId: string, questionBody: string,
    answer: z.infer<typeof GoalAnswerSchema>): Promise<void> {
    await this.saveAnswerEvent(repositoryDirectory, { kind: 'answer', goalId: null, questionId, questionBody, answer });
  }

  async saveGoalAnswer(repositoryDirectory: string, goalId: string, questionId: string,
    answer: z.infer<typeof GoalAnswerSchema>): Promise<void> {
    // saveManagerEvent と同じく、中止済みのゴールの回答は manager へ知らせない。
    if ((await this.readStoredGoal(repositoryDirectory, goalId)).executionStatus === 'aborted') return;
    await this.saveAnswerEvent(repositoryDirectory, { kind: 'answer', goalId, questionId, answer });
  }

  async markGoalAnswerPublished(repositoryDirectory: string, goalId: string, questionId: string): Promise<void> {
    await this.updateGoal(repositoryDirectory, goalId, (goal) => {
      if (goal.questions?.find((question) => question.id === questionId)?.answerPublicationPending !== true) return goal;
      return { ...goal, questions: goal.questions!.map((question) => question.id === questionId
        ? { ...question, answerPublicationPending: undefined } : question) };
    }, new AbortController().signal);
  }

  // 受信箱のファイル名と置き場所は saveManagerEvent と同じ形式にそろえる。
  private async saveAnswerEvent(repositoryDirectory: string, input: Omit<Extract<z.input<typeof inboxEvent>, { kind: 'answer' }>, 'createdAt'>): Promise<void> {
    const event = inboxEvent.parse({ ...input, createdAt: new Date().toISOString() });
    const name = `${event.createdAt.replaceAll(':', '-')}-${process.hrtime.bigint().toString().padStart(20, '0')}-${randomUUID()}.json`;
    await writePrivateFile(join(await this.inboxDirectory(repositoryDirectory), name), JSON.stringify(event), undefined, {
      reportCommittedCleanupFailure: reportDaemonError,
    });
  }

  async readInboxEvent(repositoryDirectory: string, name: string) {
    if (!/^[a-zA-Z0-9._-]+\.json$/.test(name)) throw new Error('Invalid inbox event filename');
    const path = join(await this.inboxDirectory(repositoryDirectory), name);
    let value;
    try { value = await readInboxJson(path); }
    catch (error) {
      if (hasCode(error, 'ENOENT')) return undefined;
      throw error;
    }
    return inboxEvent.parse(value);
  }

  private async inquiryDirectory(owner: DaemonInquiryOwner): Promise<string> {
    const base = owner.kind === 'workspace'
      ? join(this.configDirectory, 'workspaces', inquiryId.parse(owner.workspaceId))
      : join(this.configDirectory, 'projects', projectIdForCanonicalDirectory(await realpath(owner.repositoryDirectory)));
    return join(base, 'inquiries');
  }

  private async readInquiry(owner: DaemonInquiryOwner, questionId: string) {
    return (await this.readInquiryWithPath(owner, questionId)).question;
  }

  private async readInquiryWithPath(owner: DaemonInquiryOwner, questionId: string) {
    const id = inquiryId.parse(questionId);
    const path = join(await this.inquiryDirectory(owner), `${id}.json`);
    const question = StandaloneInquirySchema.parse(JSON.parse(await readFile(path, 'utf8')) as unknown);
    if (question.id !== id) throw new Error('Saved question ID differs from its filename');
    return { path, question };
  }
}
