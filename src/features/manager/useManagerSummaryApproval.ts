import { useRef, useState, type RefObject } from 'react';
import type { Key } from 'ink';
import type { PendingSummary } from '../../infra/conversations/schema.js';

export function useManagerSummaryApproval({ selected, setApprove, resetChoice, dismissSummary }: {
  selected: RefObject<boolean>;
  setApprove: (approve: boolean) => void;
  resetChoice: () => void;
  dismissSummary: (proposal: PendingSummary) => Promise<void>;
}) {
  const [pending, updatePending] = useState<PendingSummary | null>(null);
  const [issueChoice, updateIssueChoice] = useState<boolean | null>(null);
  const latestIssueChoice = useRef<boolean | null>(null);
  const setIssueChoice = (choice: boolean | null): void => {
    latestIssueChoice.current = choice;
    updateIssueChoice(choice);
  };
  const setPending = (proposal: PendingSummary | null): void => {
    if (proposal?.proposalId !== pending?.proposalId || proposal?.revision !== pending?.revision) setIssueChoice(null);
    updatePending(proposal);
  };

  const dismiss = (target: PendingSummary): void => {
    void dismissSummary(target);
    setPending(null);
    resetChoice();
  };
  const handleIssueInput = (target: PendingSummary | null, key: Key, canApprove: boolean,
    register: (proposal: PendingSummary, createIssue: boolean) => Promise<void>): boolean => {
    const choice = latestIssueChoice.current;
    if (choice === null) return false;
    if (key.escape) setIssueChoice(null);
    else if (key.upArrow || key.downArrow) setIssueChoice(key.upArrow);
    else if (key.return && !key.shift && !key.meta && canApprove && target !== null) {
      setIssueChoice(null);
      void register(target, choice);
    }
    return true;
  };
  const handleInput = (target: PendingSummary, key: Key): boolean => {
    if (key.upArrow || key.downArrow) {
      selected.current = key.upArrow;
      setApprove(selected.current);
      return true;
    }
    if (key.return) {
      if (selected.current) setIssueChoice(false);
      else dismiss(target);
      return true;
    }
    if (key.escape) { dismiss(target); return true; }
    // Typing resumes conversation and leaves the summary unavailable to UI approval.
    dismiss(target);
    return false;
  };

  return { pending, setPending, dismiss, handleInput, issueChoice, handleIssueInput, isChoosingIssue: () => latestIssueChoice.current !== null };
}
