import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { getGlobalConfigDir } from '../config/paths.js';
import { hasCode } from '../daemon/privateFile.js';
import type { MeasureSaveWrite } from '../daemon/lock.js';
import { GoalStore } from './store.js';
import { GoalAnswerSchema, GoalExecutionOriginSchema, GoalIdSchema, GoalTaskResultSchema } from './schema.js';

const common = { goalId: GoalIdSchema, createdAt: z.iso.datetime() };
export const ManagerEventSchema = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('completion'), taskName: z.string().min(1), runSlug: z.string().min(1).optional(), result: GoalTaskResultSchema }).strict(),
  z.object({ ...common, kind: z.literal('answer'), goalId: GoalIdSchema.nullable(), questionId: z.uuid(),
    questionBody: z.string().optional(), answer: GoalAnswerSchema }).strict(),
  z.object({ ...common, kind: z.literal('pr_failed'), expectedSha: z.string(), reason: z.string() }).strict(),
  z.object({ ...common, kind: z.literal('registered') }).strict(),
  z.object({ ...common, kind: z.literal('resumed'), origin: GoalExecutionOriginSchema.optional() }).strict(),
  // 旧受け箱の読取専用。新しい見回りは daemon の TurnEvent として受け付ける。
  z.object({ ...common, kind: z.literal('patrol') }).strict(),
]);
export type ManagerEvent = z.infer<typeof ManagerEventSchema>;
export type ManagerEventInput = Exclude<ManagerEvent, { kind: 'patrol' }> extends infer Event
  ? Event extends ManagerEvent ? Omit<Event, 'createdAt'> : never : never;
export interface SavedManagerEvent { filePath: string; event: ManagerEvent }

function inboxDirectory(cwd: string): string {
  const project = createHash('sha256').update(realpathSync(cwd)).digest('hex');
  return join(getGlobalConfigDir(), 'manager-inbox', project);
}

export function saveManagerEvent(cwd: string, input: ManagerEventInput, measureWrite: MeasureSaveWrite = (write) => write()): void {
  if (input.goalId !== null && new GoalStore(cwd).getSync(input.goalId).executionStatus === 'aborted') return;
  const event = ManagerEventSchema.parse({ ...input, createdAt: new Date().toISOString() });
  const directory = inboxDirectory(cwd);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filePath = join(directory, `${event.createdAt.replaceAll(':', '-')}-${process.hrtime.bigint().toString().padStart(20, '0')}-${randomUUID()}.json`);
  const temporary = `${filePath}.tmp`;
  const contents = JSON.stringify(event);
  measureWrite(() => {
    writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, filePath);
  });
}

export function readManagerEvents(cwd: string): SavedManagerEvent[] {
  const directory = inboxDirectory(cwd);
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => name.endsWith('.json')).sort().flatMap((name) => {
    const filePath = join(directory, name);
    const content = readListedEvent(filePath);
    return content === undefined ? [] : [{ filePath, event: ManagerEventSchema.parse(JSON.parse(content)) }];
  });
}

// 列挙と読取の間に、処理済みイベントを別の処理が削除することがある。
function readListedEvent(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

export function deleteManagerEvent(saved: SavedManagerEvent): void {
  rmSync(saved.filePath, { force: true });
}

export function deleteGoalEvents(cwd: string, goalId: string): void {
  for (const saved of readManagerEvents(cwd)) {
    if (saved.event.goalId === goalId) deleteManagerEvent(saved);
  }
}
