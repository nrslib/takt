import { useRef, useState } from 'react';
import type { Key } from 'ink';
import type { PendingSummary } from '../../infra/conversations/schema.js';

export type GoalProposalChoice = 'quint' | 'approve' | 'dismiss' | 'discuss';

const choices: readonly GoalProposalChoice[] = ['discuss', 'quint', 'approve', 'dismiss'];

export function moveGoalProposalChoice(choice: GoalProposalChoice, up: boolean): GoalProposalChoice {
  const index = choices.indexOf(choice) + (up ? -1 : 1);
  return choices[Math.max(0, Math.min(choices.length - 1, index))]!;
}

export function useManagerSummaryApproval({ dismissSummary, discussProposal, onClose }: {
  dismissSummary: (proposal: PendingSummary) => Promise<void>;
  discussProposal: (proposal: PendingSummary) => void;
  onClose: () => void;
}) {
  const selected = useRef<GoalProposalChoice>('dismiss');
  const choiceNavigated = useRef(false);
  const [choice, setChoice] = useState<GoalProposalChoice>('dismiss');
  const reset = () => {
    selected.current = 'dismiss';
    choiceNavigated.current = false;
    setChoice(selected.current);
  };
  const [pending, updatePending] = useState<PendingSummary | null>(null);
  const [issueChoice, updateIssueChoice] = useState<boolean | null>(null);
  const latestIssueChoice = useRef<boolean | null>(null);
  const setIssueChoice = (choice: boolean | null): void => {
    latestIssueChoice.current = choice;
    updateIssueChoice(choice);
  };
  const setPending = (proposal: PendingSummary | null): void => {
    if (proposal === null) onClose();
    if (proposal?.proposalId !== pending?.proposalId || proposal?.revision !== pending?.revision) setIssueChoice(null);
    updatePending(proposal);
  };

  const dismiss = (target: PendingSummary): void => {
    setPending(null);
    void dismissSummary(target);
    reset();
  };
  const close = (): void => {
    setPending(null);
    reset();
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
  const handleInput = (target: PendingSummary, key: Key,
    verify: (target: PendingSummary) => Promise<void>): boolean => {
    if (key.upArrow || key.downArrow) {
      choiceNavigated.current = true;
      selected.current = moveGoalProposalChoice(selected.current, key.upArrow);
      setChoice(selected.current);
      return true;
    }
    if (key.return) {
      if (selected.current === 'dismiss') dismiss(target);
      else if (selected.current === 'discuss') {
        discussProposal(target);
        reset();
      } else if (selected.current === 'approve') {
        setIssueChoice(false);
      } else {
        void verify(target);
        reset();
      }
      return true;
    }
    close();
    return key.escape;
  };

  return { pending, setPending, choice, reset, close, handleInput, issueChoice, handleIssueInput,
    closeIssueChoice: () => setIssueChoice(null), isChoosingIssue: () => latestIssueChoice.current !== null,
    isChoiceNavigated: () => choiceNavigated.current };
}
