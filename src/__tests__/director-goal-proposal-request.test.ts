import { describe, expect, it } from 'vitest';
import { ConversationCommandSchema } from '../features/manager/conversationCommands.js';
import { makeGoalRequest, parseGoalProposalRequest } from '../features/manager/goalProposalRequest.js';

describe('Director goal proposal requests', () => {
  it.each([
    { text: '  /make-goal  ', port: 'web', expected: { mode: 'single' } },
    { text: '/make-goal\t音声入力の件', port: 'director-tui', expected: { mode: 'single', comment: '音声入力の件' } },
    { text: 'make-goals', port: 'slack', expected: { mode: 'batch' } },
    { text: '/make-goals 1 Issue に1案\n完了済みは除く', port: 'web', expected: { mode: 'batch', comment: '1 Issue に1案\n完了済みは除く' } },
    { text: 'make-goals', port: 'web', expected: undefined },
    { text: '/make-goals \r\n補足', port: 'director-tui', expected: undefined },
    { text: '/make-goals-extra', port: 'slack', expected: undefined },
  ] as const)('classifies $text at the $port input boundary', ({ text, port, expected }) => {
    expect(parseGoalProposalRequest(text, port)).toEqual(expected);
  });

  it.each([
    { mode: 'single', comment: '音声入力の件' },
    { mode: 'batch' },
  ] as const)('keeps the explicit $mode through command validation', (request) => {
    const command = makeGoalRequest('ja', 'director', request);
    expect(ConversationCommandSchema.parse(command)).toEqual(command);
    expect(command.goalProposalRequest).toEqual(request);
    expect(command.requestProposal).toBe(true);
    expect(command.requestProposalBatch).toBe(request.mode === 'batch' ? true : undefined);
    if ('comment' in request) expect(command.text).toContain(request.comment);
    expect(ConversationCommandSchema.safeParse({ ...command, goalProposalRequest: {
      ...request, mode: request.mode === 'single' ? 'batch' : 'single',
    } }).success).toBe(false);
  });
});
