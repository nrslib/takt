import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StagedQuintReplay } from '../../../core/models/machine-check-types.js';
import { QUINT_MODEL_FILE, QUINT_TRACE_FILE, quintArtifactSha256, verifyQuintReplaySource } from '../../../shared/utils/quint-trace.js';
import type { RunPaths } from '../../../core/workflow/run/run-paths.js';
import type { GoalAgreement, GoalSpecifications } from '../../../infra/goals/schema.js';
import { GoalStore } from '../../../infra/goals/store.js';
import { goalAgreement } from '../../../infra/goals/revision.js';
import { getErrorMessage } from '../../../shared/utils/error.js';

const specificationFiles = {
  gherkin: 'gherkin.feature',
  quint: QUINT_MODEL_FILE,
  alloy: 'alloy.als',
} as const;

export interface GoalAgreementSnapshot {
  goalId: string;
  acceptanceCriteriaVersion: number;
  agreement: GoalAgreement;
}

export function stageGoalSpecificationsForExecution(
  projectCwd: string,
  goalId: string | undefined,
  runPaths: RunPaths,
  snapshot?: GoalSpecifications,
  agreementSnapshot?: GoalAgreementSnapshot,
): { paths: string[]; quintReplay?: StagedQuintReplay } {
  if (agreementSnapshot !== undefined && agreementSnapshot.goalId !== goalId) {
    throw new Error('Goal agreement snapshot does not match the requested goal');
  }
  const goal = goalId === undefined || agreementSnapshot !== undefined ? undefined : new GoalStore(projectCwd).getSync(goalId);
  const goalSnapshot = agreementSnapshot ?? (goal === undefined ? undefined : {
    goalId: goal.id, acceptanceCriteriaVersion: goal.acceptanceCriteriaVersion, agreement: goalAgreement(goal),
  });
  const specifications = snapshot ?? goalSnapshot?.agreement.specifications;
  const directory = join(runPaths.contextTaskAbs, 'specifications');
  const agreementPath = goalSnapshot === undefined ? undefined : join(runPaths.contextTaskAbs, 'goal-agreement.json');
  const files = (Object.keys(specificationFiles) as (keyof typeof specificationFiles)[])
    .flatMap((notation) => {
      const content = specifications?.[notation];
      return content === undefined ? [] : [{ path: join(directory, specificationFiles[notation]), content }];
    });
  let quintReplay: StagedQuintReplay | undefined;
  const quint = specifications?.quint;
  const quintTrace = specifications?.quintTrace;
  if (quintTrace !== undefined) {
    if (quint === undefined) throw new Error('An approved Quint trace requires a Quint specification.');
    verifyQuintReplaySource(quintTrace, quint);
    quintReplay = {
      model: { path: join(directory, specificationFiles.quint), sha256: quintArtifactSha256(quint) },
      trace: { path: join(directory, QUINT_TRACE_FILE), sha256: quintArtifactSha256(quintTrace) },
    };
  }
  if (goalSnapshot === undefined && files.length === 0) return { paths: [] };
  try {
    mkdirSync(runPaths.contextTaskAbs, { recursive: true });
    if (goalSnapshot !== undefined && agreementPath !== undefined) {
      writeFileSync(agreementPath, JSON.stringify({ goalId: goalSnapshot.goalId,
        acceptanceCriteriaVersion: goalSnapshot.acceptanceCriteriaVersion, ...goalSnapshot.agreement }, null, 2), 'utf8');
    }
    if (files.length > 0) mkdirSync(directory, { recursive: true });
    for (const file of files) writeFileSync(file.path, file.content, 'utf8');
    if (quintReplay !== undefined && quintTrace !== undefined) {
      writeFileSync(quintReplay.trace.path, quintTrace, { encoding: 'utf8', mode: 0o600 });
    }
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    for (const path of [...(agreementPath === undefined ? [] : [agreementPath]), directory]) {
      try { rmSync(path, { recursive: true, force: true }); }
      catch (cleanupError) { cleanupErrors.push(cleanupError); }
    }
    if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], getErrorMessage(error), { cause: error });
    throw error;
  }
  return { paths: [...(agreementPath === undefined ? [] : [agreementPath]), ...files.map((file) => file.path),
    ...(quintReplay === undefined ? [] : [quintReplay.trace.path])], ...(quintReplay === undefined ? {} : { quintReplay }) };
}
