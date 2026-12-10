import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunPaths } from '../../../core/workflow/run/run-paths.js';
import { GoalStore } from '../../../infra/goals/store.js';
import { goalAgreement } from '../../../infra/goals/revision.js';
import { getErrorMessage } from '../../../shared/utils/error.js';

const specificationFiles = {
  gherkin: 'gherkin.feature',
  quint: 'quint.qnt',
  alloy: 'alloy.als',
} as const;

export function stageGoalSpecificationsForExecution(
  projectCwd: string,
  goalId: string | undefined,
  runPaths: RunPaths,
): string[] {
  if (goalId === undefined) return [];
  const goal = new GoalStore(projectCwd).getSync(goalId);
  const { specifications } = goal;
  const agreementPath = join(runPaths.contextTaskAbs, 'goal-agreement.json');
  const directory = join(runPaths.contextTaskAbs, 'specifications');
  const files = (Object.keys(specificationFiles) as (keyof typeof specificationFiles)[])
    .flatMap((notation) => {
      const content = specifications?.[notation];
      return content === undefined ? [] : [{ path: join(directory, specificationFiles[notation]), content }];
    });
  try {
    mkdirSync(runPaths.contextTaskAbs, { recursive: true });
    writeFileSync(agreementPath, JSON.stringify({ goalId, acceptanceCriteriaVersion: goal.acceptanceCriteriaVersion, ...goalAgreement(goal) }, null, 2), 'utf8');
    if (files.length > 0) mkdirSync(directory, { recursive: true });
    for (const file of files) writeFileSync(file.path, file.content, 'utf8');
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    for (const path of [agreementPath, directory]) {
      try { rmSync(path, { recursive: true, force: true }); }
      catch (cleanupError) { cleanupErrors.push(cleanupError); }
    }
    if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], getErrorMessage(error), { cause: error });
    throw error;
  }
  return [agreementPath, ...files.map((file) => file.path)];
}
