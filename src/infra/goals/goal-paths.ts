import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { hasCode } from '../daemon/privateFile.js';
import { GoalIdSchema } from './schema.js';

async function assertRegularFile(path: string): Promise<void> {
  let info;
  try { info = await lstat(path); }
  catch (error) { if (hasCode(error, 'ENOENT')) return; throw error; }
  if (!info.isFile()) throw new Error(`Invalid goal file: ${path}`);
}

export async function assertGoalFilePath(repositoryDirectory: string, goalId: string): Promise<string> {
  const id = GoalIdSchema.parse(goalId);
  const takt = join(repositoryDirectory, '.takt');
  const goals = join(takt, 'goals');
  const directory = join(goals, id);
  for (const path of [takt, goals, directory]) {
    let info;
    try { info = await lstat(path); }
    catch (error) { if (hasCode(error, 'ENOENT')) break; throw error; }
    if (!info.isDirectory()) throw new Error(`Invalid goal directory: ${path}`);
  }
  const file = join(directory, 'goal.json');
  await assertRegularFile(file);
  return file;
}

export async function assertGoalAgreementLockPath(repositoryDirectory: string, goalId: string): Promise<string> {
  await assertGoalFilePath(repositoryDirectory, goalId);
  const path = join(repositoryDirectory, '.takt', `goal-agreement-${GoalIdSchema.parse(goalId)}.lock`);
  await assertRegularFile(path);
  return path;
}
