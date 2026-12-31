import { isDeepStrictEqual } from 'node:util';
import { GoalAgreementSchema, GoalRevisionProposalSchema, type Goal, type GoalAgreement, type GoalAgreementChange } from './schema.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';

export function goalAgreement(goal: GoalAgreement): GoalAgreement {
  const { objective, outOfScope, acceptanceCriteria, constraints, specifications } = goal;
  return GoalAgreementSchema.parse({ objective, outOfScope, acceptanceCriteria, constraints,
    ...(goal.compatibility === undefined ? {} : { compatibility: goal.compatibility }),
    ...(specifications === undefined ? {} : { specifications }) });
}

export function assertGoalRevisionAllowed(goal: Goal): void {
  if (goal.status === 'completed') throw new Error('Completed goals cannot be revised');
  if (goal.executionStatus === 'aborted') throw new Error('Aborted goals cannot be revised');
}

export function goalAgreementChanges(previous: GoalAgreement, proposed: GoalAgreement): GoalAgreementChange[] {
  const changes: GoalAgreementChange[] = [];
  const add = (path: GoalAgreementChange['path'], before: string | string[] | undefined, after: string | string[] | undefined) => {
    if (isDeepStrictEqual(before, after)) return;
    const oldText = before === undefined ? '(absent)' : JSON.stringify(before);
    const newText = after === undefined ? '(absent)' : JSON.stringify(after);
    changes.push({ path, previous: truncateUtf8(oldText, 512).value, proposed: truncateUtf8(newText, 512).value,
      truncated: Buffer.byteLength(oldText) > 512 || Buffer.byteLength(newText) > 512 });
  };
  for (const path of ['objective', 'outOfScope', 'acceptanceCriteria', 'compatibility', 'constraints'] as const) add(path, previous[path], proposed[path]);
  for (const notation of ['gherkin', 'quint', 'alloy'] as const) add(`specifications.${notation}`, previous.specifications?.[notation], proposed.specifications?.[notation]);
  return changes;
}

export interface GoalRevisionInput {
  proposalId: string;
  proposalRevision: number;
  directorConversationId: string;
  managerId: string;
  goalRevision: { goalId: string; baseVersion: number; previous: GoalAgreement; reason: string };
  agreement: GoalAgreement;
  approvedAt: string;
}

export function reviseGoalDefinition(goal: Goal, input: GoalRevisionInput): Goal {
  const revision = GoalRevisionProposalSchema.parse(input.goalRevision);
  const agreement = GoalAgreementSchema.parse(input.agreement);
  if (goal.id !== revision.goalId) throw new Error('Revision target differs from the saved goal');
  const applied = goal.definitionHistory?.find((entry) => entry.directorConversationId === input.directorConversationId
    && entry.proposalId === input.proposalId && entry.proposalRevision === input.proposalRevision);
  if (applied !== undefined) {
    if (applied.managerId !== input.managerId || applied.previousVersion !== revision.baseVersion
      || applied.reason !== revision.reason || !isDeepStrictEqual(applied.previous, revision.previous)
      || !isDeepStrictEqual(applied.agreement, agreement)) throw new Error('Approved revision identity has conflicting content');
    return goal;
  }
  assertGoalRevisionAllowed(goal);
  if (goal.acceptanceCriteriaVersion !== revision.baseVersion) throw new Error('The goal agreement version has changed; create a new revision proposal');
  if (!isDeepStrictEqual(goalAgreement(goal), revision.previous)) throw new Error('The saved agreement differs from the revision proposal');
  if (goal.acceptanceCriteriaVersion >= Number.MAX_SAFE_INTEGER) throw new Error('Goal agreement version limit reached');
  const { completion } = goal;
  const retained = { ...goal };
  delete retained.completion;
  delete retained.specifications;
  delete retained.compatibility;
  const version = goal.acceptanceCriteriaVersion + 1;
  return { ...retained, ...agreement, status: 'created', acceptanceCriteriaVersion: version,
    definitionHistory: [...(goal.definitionHistory ?? []), {
      proposalId: input.proposalId, proposalRevision: input.proposalRevision,
      directorConversationId: input.directorConversationId, managerId: input.managerId,
      previousVersion: revision.baseVersion, version, previous: revision.previous, agreement,
      reason: revision.reason, approvedAt: input.approvedAt, notificationPending: true,
      ...(completion === undefined ? {} : { completion }),
    }] };
}
