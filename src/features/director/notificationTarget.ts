import type { z } from 'zod/v4';
import { GoalStore } from '../../infra/goals/store.js';
import { StandaloneInquiryStore } from '../../infra/goals/standalone-inquiries.js';
import { DirectorNotificationTargetSchema, type DirectorNotificationSubject } from '../../infra/daemon/notifications.js';
import { resolveDirectorManager } from './managers.js';

export async function resolveDirectorNotificationSubject(
  configDirectory: string,
  target: z.infer<typeof DirectorNotificationTargetSchema>,
): Promise<DirectorNotificationSubject> {
  const assignment = await resolveDirectorManager(configDirectory, target.managerId);
  const key = JSON.stringify([
    target.managerId, 'cwd' in target ? target.cwd : null,
    'goalId' in target ? target.goalId : null, target.inquiryId ?? null,
  ]);
  if (!('goalId' in target)) {
    const question = await new StandaloneInquiryStore(configDirectory, assignment).get(target.inquiryId);
    if (question.status !== 'pending') {
      throw new Error('Inquiry is not pending for a human');
    }
    return { key, state: JSON.stringify(question), target };
  }
  if (!assignment.repositoryDirectories.includes(target.cwd)) throw new Error('Repository is outside manager assignment');
  const goal = await new GoalStore(target.cwd).get(target.goalId);
  if (target.inquiryId !== undefined) {
    const question = goal.questions?.find((candidate) => candidate.id === target.inquiryId);
    if (question === undefined || question.status !== 'pending') {
      throw new Error('Inquiry is not pending for a human');
    }
    return { key, state: JSON.stringify(question), target };
  }
  const progress = goal.workLog.filter((entry) => entry.kind !== 'patrol')
    .map((entry) => entry.recordedAt).sort().at(-1) ?? goal.createdAt;
  return {
    key, target,
    state: JSON.stringify({
      status: goal.status,
      executionStatus: goal.executionStatus,
      pullRequest: goal.pullRequest,
      blocked: (goal.notifications ?? []).filter((entry) => entry.kind === 'blocked').map(({ id, body }) => ({ id, body })),
      ...(goal.status === 'created' && goal.executionStatus === 'active' ? { lastProgressAt: progress } : {}),
    }),
  };
}
