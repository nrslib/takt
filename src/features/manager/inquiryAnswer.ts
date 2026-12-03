import { basename } from 'node:path';
import type { GoalQuestion } from '../../infra/goals/schema.js';
import type { QuestionTarget } from './conversationPort.js';
import { snapshotItemKey } from './snapshotChanges.js';
import type { InquiryOwner } from '../../infra/goals/standalone-inquiries.js';

export type PendingQuestion = { readonly question: GoalQuestion } & (
  | { readonly goalId: string; readonly objective: string; readonly repositoryDirectory: string }
  | { readonly goalId: null; readonly owner: InquiryOwner }
);

export function isPendingHumanQuestion(question: GoalQuestion): boolean {
  return question.status === 'pending' && question.recipient === 'human' && question.kind !== 'approval';
}

export function includesPendingQuestion(questions: readonly PendingQuestion[], pending: PendingQuestion): boolean {
  const key = snapshotItemKey({ kind: 'inquiry', inquiry: { target: pending, question: pending.question } });
  return questions.some((candidate) =>
    snapshotItemKey({ kind: 'inquiry', inquiry: { target: candidate, question: candidate.question } }) === key);
}

export function questionProject(target: QuestionTarget): string {
  if (target.goalId !== null) return basename(target.repositoryDirectory);
  return target.owner.kind === 'repository' ? basename(target.owner.repositoryDirectory) : target.owner.workspaceId;
}

/** Conversation turns need the full stored identity even when multiple projects share a display name. */
export function questionDiscussionMessage(target: PendingQuestion, text: string, lang: 'ja' | 'en'): string {
  const identity = target.goalId === null ? target.owner : {
    goalId: target.goalId, repositoryDirectory: target.repositoryDirectory,
  };
  const context = { ...identity, questionId: target.question.id };
  const instruction = lang === 'ja'
    ? '次の質問について相談します。保存された質問を参照して説明してください。この相談では質問に回答したり、選択肢を実行したりしないでください。'
    : 'Discuss the question below. Refer to the saved question and explain it. Do not record an answer or carry out an option during this discussion.';
  return `${instruction}
${JSON.stringify(context)}

${text}`;
}
