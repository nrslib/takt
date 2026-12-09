import { useRef, useState } from 'react';
import type { Key } from 'ink';
import type { PendingSummary } from '../../infra/conversations/schema.js';

export type GoalProposalChoice = 'quint' | 'approve' | 'dismiss';

export function moveGoalProposalChoice(choice: GoalProposalChoice, up: boolean): GoalProposalChoice {
  if (up) return choice === 'dismiss' ? 'approve' : 'quint';
  return choice === 'quint' ? 'approve' : 'dismiss';
}

export function useManagerSummaryApproval({ dismissSummary }: { dismissSummary: (revision: number) => Promise<void> }) {
  const selected = useRef<GoalProposalChoice>('dismiss');
  const [choice, setChoice] = useState<GoalProposalChoice>('dismiss');
  const reset = () => {
    selected.current = 'dismiss';
    setChoice(selected.current);
  };
  const [pending, setPending] = useState<PendingSummary | null>(null);

  const dismiss = (target: PendingSummary): void => {
    void dismissSummary(target.revision);
    setPending(null);
    reset();
  };
  const handleInput = (target: PendingSummary, key: Key,
    submit: (kind: 'approve_summary' | 'verify_summary_quint', revision: number) => Promise<void>): boolean => {
    if (key.upArrow || key.downArrow) {
      selected.current = moveGoalProposalChoice(selected.current, key.upArrow);
      setChoice(selected.current);
      return true;
    }
    if (key.return) {
      if (selected.current === 'dismiss') dismiss(target);
      else {
        void submit(selected.current === 'approve' ? 'approve_summary' : 'verify_summary_quint', target.revision);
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
