import { useRef, useState } from 'react';
import type { ConversationPage, DirectorCommand } from '../../../../src/features/web-ui/director-api.js';
import { canRecheck, canRelease, canRetry, canSubmit, isUnresolved, useDirectorOperations } from '../../shared/operations.js';

export type ProposalAction = 'approve' | 'dismiss' | 'quint';

export function useProposals({ target, page, visible, listOpen, selectedProposalId, conversationAvailable, operationIds, refresh }: {
  target: string;
  page: ConversationPage | null;
  visible: boolean;
  listOpen: boolean;
  selectedProposalId?: string;
  conversationAvailable: boolean;
  operationIds: boolean;
  refresh: () => void;
}) {
  const { submissions, submit, recheck, retry, release } = useDirectorOperations(refresh, operationIds);
  const submittingProposal = useRef(new Set<string>());
  const [proposalOperations, setProposalOperations] = useState<ReadonlyMap<string, {
    target: string; proposalId: string; title: string; action: ProposalAction;
  }>>(() => new Map());
  const proposals = page?.proposals ?? [];
  const proposal = proposals.find(({ proposalId }) => proposalId === selectedProposalId);
  const activeProposalId = proposal?.proposalId;
  const proposalKey = proposal === undefined ? undefined : JSON.stringify([target, proposal.proposalId, proposal.revision]);
  const verificationKey = proposal === undefined ? undefined : JSON.stringify([target, proposal.proposalId, proposal.revision, 'quint']);
  const decision = proposalKey === undefined ? undefined : submissions.get(proposalKey);
  const verification = verificationKey === undefined ? undefined : submissions.get(verificationKey);
  const observedVerification = proposal !== undefined && page?.verifyingProposal?.proposalId === proposal.proposalId;
  const lockedProposal = observedVerification || [...proposalOperations].some(([key, entry]) => {
    const result = submissions.get(key);
    return entry.target === target && entry.proposalId === activeProposalId && result !== undefined && isUnresolved(result);
  });
  const showDecisions = page?.proposalDecisionsUnavailable !== true;
  const canDecide = showDecisions && conversationAvailable && !lockedProposal && canSubmit(decision);
  const showVerification = page?.quintProposalVerification === true;
  const showIssueChoice = page?.proposalIssueChoice === true;
  const issueChoiceKey = visible && listOpen && showIssueChoice ? proposalKey : undefined;
  const [issueChoice, setIssueChoice] = useState<{ key?: string; create: boolean }>({ create: false });
  if (issueChoice.key !== issueChoiceKey) setIssueChoice({ key: issueChoiceKey, create: false });
  const createIssue = issueChoice.key === issueChoiceKey && issueChoice.create;
  const canVerify = showVerification && canDecide && canSubmit(verification);
  const priorDecisions = [...proposalOperations].flatMap(([key, entry]) => {
    const result = submissions.get(key);
    if (entry.target !== target || key === proposalKey || key === verificationKey || result === undefined) return [];
    return [{ key, title: entry.action === 'quint' ? `${entry.title} · Quint` : entry.title, result }];
  });
  const currentCheck = proposalKey !== undefined && decision !== undefined && isUnresolved(decision) ? { key: proposalKey, result: decision }
    : verificationKey !== undefined && verification !== undefined && isUnresolved(verification) ? { key: verificationKey, result: verification } : undefined;

  function actOnProposal(action: ProposalAction): void {
    const key = action === 'quint' ? verificationKey : proposalKey;
    if (!visible || proposal === undefined || key === undefined || !(action === 'quint' ? canVerify : canDecide)) return;
    const { proposalId, revision, title } = proposal;
    const scopeKey = JSON.stringify([target, proposalId]);
    if (submittingProposal.current.has(scopeKey)) return;
    submittingProposal.current.add(scopeKey);
    setProposalOperations((current) => new Map(current).set(key, { target, proposalId, title, action }));
    const reference = { target, proposalId, revision };
    const command: DirectorCommand = action === 'quint' ? { kind: 'verify-proposal-quint', ...reference }
      : action === 'dismiss' ? { kind: 'proposal', ...reference, approve: false }
        : { kind: 'proposal', ...reference, approve: true, ...(showIssueChoice ? { createIssue } : {}) };
    void submit(key, command).finally(() => { submittingProposal.current.delete(scopeKey); });
  }

  return {
    proposals, proposal, decision, verification, observedVerification, showDecisions, showVerification,
    canDecide, canVerify, createIssue: showIssueChoice ? createIssue : undefined, actOnProposal,
    chooseIssue(create: boolean) {
      if (canDecide && issueChoiceKey !== undefined) setIssueChoice({ key: issueChoiceKey, create });
    },
    priorDecisions: priorDecisions.map(({ key, title, result }) => ({
      key, title, message: result.message,
      recheck: canRecheck(result) ? () => { if (visible) void recheck(key); } : undefined,
      retry: operationIds && canRetry(result) ? () => { if (visible) void retry(key); } : undefined,
      release: canRelease(result) ? () => { if (visible) release(key); } : undefined,
    })),
    recheck: currentCheck !== undefined && canRecheck(currentCheck.result)
      ? () => { if (visible) void recheck(currentCheck.key); } : undefined,
    retry: currentCheck !== undefined && operationIds && canRetry(currentCheck.result)
      ? () => { if (visible) void retry(currentCheck.key); } : undefined,
    release: currentCheck !== undefined && canRelease(currentCheck.result)
      ? () => { if (visible) release(currentCheck.key); } : undefined,
  };
}
