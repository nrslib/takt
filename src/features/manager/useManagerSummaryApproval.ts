import { useRef, useState } from 'react';
import type { Key } from 'ink';
import type { PendingSummary } from '../../infra/conversations/schema.js';

export type GoalProposalChoice = 'quint' | 'approve' | 'dismiss' | 'discuss';

const choices: readonly GoalProposalChoice[] = ['discuss', 'quint', 'approve', 'dismiss'];

export function moveGoalProposalChoice(choice: GoalProposalChoice, up: boolean): GoalProposalChoice {
  const index = choices.indexOf(choice) + (up ? -1 : 1);
  return choices[Math.max(0, Math.min(choices.length - 1, index))]!;
}

export function useManagerSummaryApproval({ dismissSummary, discussProposal }: {
  dismissSummary: (proposal: PendingSummary) => Promise<void>;
  discussProposal: (proposal: PendingSummary) => void;
}) {
  const selected = useRef<GoalProposalChoice>('dismiss');
  const [choice, setChoice] = useState<GoalProposalChoice>('dismiss');
  const reset = () => {
    selected.current = 'dismiss';
    setChoice(selected.current);
  };
  const [pending, setPending] = useState<PendingSummary | null>(null);

  const dismiss = (target: PendingSummary): void => {
    setPending(null);
    void dismissSummary(target);
    reset();
  };
  const handleInput = (target: PendingSummary, key: Key,
    submit: (kind: 'approve_summary' | 'verify_summary_quint', target: PendingSummary) => Promise<void>): boolean => {
    if (key.upArrow || key.downArrow) {
      selected.current = moveGoalProposalChoice(selected.current, key.upArrow);
      setChoice(selected.current);
      return true;
    }
    if (key.return) {
      if (selected.current === 'dismiss') dismiss(target);
      else if (selected.current === 'discuss') {
        discussProposal(target);
        setPending(null);
        reset();
      } else {
        void submit(selected.current === 'approve' ? 'approve_summary' : 'verify_summary_quint', target);
        reset();
      }
      return true;
    }
    if (key.escape) { dismiss(target); return true; }
    // Typing resumes conversation and leaves the summary unavailable to UI approval.
    dismiss(target);
    return false;
  };

  return { pending, setPending, choice, reset, dismiss, handleInput };
}
