import type { AcceptedEvent } from '../../core/daemon/events.js';
import { ManagerIdSchema } from '../../core/models/daemon-config-schema.js';
import type { GoalProposalRequest } from '../../shared/types/goal-proposal-request.js';
import { conversationId } from '../conversations/identity.js';

const directorId = conversationId({ kind: 'daemon' });
// 27940676 の Web 作成操作に保存された本文。現行の翻訳からは独立させる。
const directorPrompts = [
  '現在の会話で合意した内容に沿ってゴール案を作成してください。新規登録、保存済みの案の編集、登録済みゴールの書き直しから対象に合う操作を選んでください。対象や内容が未確定なら必要な点を質問し、案は作成しないでください。',
  'Prepare a goal proposal based on what was agreed in the current conversation. Choose the action that fits the target: new registration, editing a saved proposal, or revising a registered goal. If the target or agreement is unclear, ask for the missing information without creating a proposal.',
];
const managerPrompts = [
  '現在の会話から、ゴール登録用の要約を作成してください。目的、範囲外、受け入れ条件、作業の制約を含む構造化応答の summary を返してください。材料が不足して要約できない場合は、理由を message で説明し、summary は null にしてください。',
  "Summarize the current conversation for goal registration. Return the objective, out-of-scope items, acceptance criteria, and work constraints in the structured response's summary. If there is insufficient material to summarize, explain why in message and return summary: null.",
];
const managerCommentSeparator = '\n\n';
const directorBatchCommand = /^\/make-goal[^\S\r\n]+(\S[\s\S]*)$/u;

export function restoreLegacyGoalProposalRequest(saved: AcceptedEvent): GoalProposalRequest | undefined {
  const { event } = saved;
  if (event.kind !== 'human_command' || event.command.kind !== 'message' || saved.source !== 'tui'
    || event.speaker.namespace !== 'local' || event.speaker.id !== 'operator') return undefined;
  const { command } = event;
  if (command.requestProposal !== true || command.proposalReference !== undefined || command.imageAttachmentIds !== undefined
    || saved.proposalImages !== undefined) return undefined;

  if (saved.conversationId === directorId && command.requestProposalBatch === true && command.display === undefined) {
    const comment = directorBatchCommand.exec(command.text.trim())?.[1];
    return comment === undefined ? undefined : { mode: 'batch', comment };
  }
  if (command.display !== true || command.requestProposalBatch !== undefined) return undefined;
  if (saved.conversationId === directorId) return directorPrompts.includes(command.text) ? { mode: 'single' } : undefined;
  if (!ManagerIdSchema.safeParse(saved.conversationId).success) return undefined;

  if (managerPrompts.includes(command.text)) return { mode: 'single' };
  const prompt = managerPrompts.find((text) => command.text.startsWith(text + managerCommentSeparator));
  if (prompt === undefined) return undefined;
  const comment = command.text.slice(prompt.length + managerCommentSeparator.length);
  return comment.trim() === '' ? undefined : { mode: 'single', comment };
}
