import type { GoalProposalRequest } from '../types/goal-proposal-request.js';

export const MAKE_GOAL_COMMAND = '/make-goal';
export const MAKE_GOALS_COMMAND = '/make-goals';

export function parseGoalProposalRequest(text: string, port: 'manager-tui' | 'director-tui' | 'web' | 'slack'): GoalProposalRequest | undefined {
  const trimmed = text.trim();
  const boundary = trimmed.search(/\s/u);
  const name = boundary === -1 ? trimmed : trimmed.slice(0, boundary);
  const command = port === 'slack' && !name.startsWith('/') ? `/${name}` : name;
  const mode = command === MAKE_GOAL_COMMAND ? 'single' : command === MAKE_GOALS_COMMAND ? 'batch' : undefined;
  if (mode === undefined) return undefined;
  if (boundary === -1) return { mode };
  const argument = trimmed.slice(boundary);
  if (!/^[^\S\r\n]+[^\s]/u.test(argument)) return undefined;
  return { mode, comment: argument.trimStart() };
}
