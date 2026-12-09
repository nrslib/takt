import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StagedQuintReplay } from '../../../core/models/machine-check-types.js';
import { QUINT_MODEL_FILE, QUINT_TRACE_FILE, quintArtifactSha256, verifyQuintReplaySource } from '../../../shared/utils/quint-trace.js';
import type { RunPaths } from '../../../core/workflow/run/run-paths.js';
import type { GoalSpecifications } from '../../../infra/goals/schema.js';
import { GoalStore } from '../../../infra/goals/store.js';
import { getErrorMessage } from '../../../shared/utils/error.js';

const specificationFiles = {
  gherkin: 'gherkin.feature',
  quint: QUINT_MODEL_FILE,
  alloy: 'alloy.als',
} as const;

export function stageGoalSpecificationsForExecution(
  projectCwd: string,
  goalId: string | undefined,
  runPaths: RunPaths,
  snapshot?: GoalSpecifications,
): { paths: string[]; quintReplay?: StagedQuintReplay } {
  const specifications = snapshot ?? (goalId === undefined ? undefined : new GoalStore(projectCwd).getSync(goalId).specifications);
  if (specifications === undefined) return { paths: [] };
  const directory = join(runPaths.contextTaskAbs, 'specifications');
  const files = (Object.keys(specificationFiles) as (keyof typeof specificationFiles)[])
    .flatMap((notation) => {
      const content = specifications[notation];
      return content === undefined ? [] : [{ path: join(directory, specificationFiles[notation]), content }];
    });
  let quintReplay: StagedQuintReplay | undefined;
  const { quint, quintTrace } = specifications;
  if (quintTrace !== undefined) {
    if (quint === undefined) throw new Error('An approved Quint trace requires a Quint specification.');
    verifyQuintReplaySource(quintTrace, quint);
    quintReplay = {
      model: { path: join(directory, specificationFiles.quint), sha256: quintArtifactSha256(quint) },
      trace: { path: join(directory, QUINT_TRACE_FILE), sha256: quintArtifactSha256(quintTrace) },
    };
  }
  if (files.length === 0) return { paths: [] };
  try {
    mkdirSync(directory, { recursive: true });
    for (const file of files) writeFileSync(file.path, file.content, 'utf8');
    if (quintReplay !== undefined && quintTrace !== undefined) {
      writeFileSync(quintReplay.trace.path, quintTrace, { encoding: 'utf8', mode: 0o600 });
    }
  } catch (error) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], getErrorMessage(error), { cause: error });
    }
    throw error;
  }
  return { paths: files.map((file) => file.path), quintReplay };
}
