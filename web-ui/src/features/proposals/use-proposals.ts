import { useRef, useState } from 'react';
import type { ConversationPage, DirectorCommand, ManagerProposals, Proposal } from '../../../../src/features/web-ui/director-api.js';
import { DIRECTOR } from '../../shared/director-target.js';
import { canRecheck, canRelease, canRetry, canSubmit, isUnresolved, useDirectorOperations } from '../../shared/operations.js';

export type ProposalAction = 'approve' | 'dismiss' | 'quint';

export function isListed(proposals: ManagerProposals, owner: string, proposal: Pick<Proposal, 'proposalId' | 'revision'>) {
  return proposals.proposals.some(({ target, proposalId, revision }) =>
    target === owner && proposalId === proposal.proposalId && revision === proposal.revision);
}

export function useProposalOperations(refresh: () => void, operationIds: boolean, managerProposals?: ManagerProposals) {
  const { submissions, submit, recheck, retry, release } = useDirectorOperations(refresh, operationIds);
  const submittingProposal = useRef(new Set<string>());
  const [proposalOperations, setProposalOperations] = useState<ReadonlyMap<string, {
    target: string; proposalId: string; title: string; action: ProposalAction;
  }>>(() => new Map());
  const needsManagerProposals = [...proposalOperations].some(([key, entry]) =>
    entry.target !== DIRECTOR && canRetry(submissions.get(key)));

  function retryControls(key: string): { retry?: () => void; reason?: string; refreshList?: () => void } {
    const result = submissions.get(key);
    if (!operationIds || result?.phase !== 'acceptance-unconfirmed' || !canRetry(result)) return {};
    const { command } = result;
    if (command.kind !== 'proposal' && command.kind !== 'verify-proposal-quint') return {};
    if (command.target !== DIRECTOR && (!managerProposals || !isListed(managerProposals, command.target, command))) {
      return !managerProposals || managerProposals.incomplete
        ? { reason: '担当を確認できないため再送できません。', refreshList: refresh }
        : { reason: 'この版は担当 Manager の登録案にないため再送できません。' };
    }
    return { retry: () => { void retry(key); } };
  }

  return { submissions, submit, recheck, retryControls, release, submittingProposal, proposalOperations, setProposalOperations, needsManagerProposals };
}

export function useProposals({ target, page, visible, listOpen, selectedProposalId, conversationAvailable, operations }: {
  target: string;
  page: ConversationPage | null;
  visible: boolean;
  listOpen: boolean;
  selectedProposalId?: string;
  conversationAvailable: boolean;
  operations: ReturnType<typeof useProposalOperations>;
}) {
  const { submissions, submit, recheck, retryControls, release, submittingProposal, proposalOperations, setProposalOperations } = operations;
  const proposals = page?.proposals ?? [];
  const proposal = listOpen ? proposals.find(({ proposalId }) => proposalId === selectedProposalId) : undefined;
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
  const showIssueChoice = page?.proposalIssueChoice === true && proposal !== undefined && proposal.goalRevisionDetails === undefined;
  const issueChoiceKey = visible && showIssueChoice ? proposalKey : undefined;
  const [issueChoice, setIssueChoice] = useState<{ key?: string; create: boolean }>({ create: false });
  if (issueChoice.key !== issueChoiceKey) setIssueChoice({ key: issueChoiceKey, create: false });
  const createIssue = issueChoice.key === issueChoiceKey && issueChoice.create;
  const canVerify = showVerification && canDecide && canSubmit(verification);
  const approvalCompleted = selectedProposalId !== undefined && (proposalKey !== undefined ? isApprovalComplete(proposalKey)
    : [...proposalOperations].some(([key, entry]) =>
      entry.target === target && entry.proposalId === selectedProposalId && isApprovalComplete(key)));
  const priorDecisions = [...proposalOperations].flatMap(([key, entry]) => {
    const result = submissions.get(key);
    if (result === undefined || entry.target === DIRECTOR && isApprovalComplete(key)) return [];
    return [{ key, target: entry.target, proposalId: entry.proposalId,
      title: entry.action === 'quint' ? `${entry.title} · Quint` : entry.title, result }];
  });

  function isApprovalComplete(key: string): boolean {
    return proposalOperations.get(key)?.action === 'approve' && submissions.get(key)?.phase === 'completed';
  }

  function decisionControls(key: string, result: NonNullable<typeof decision>) {
    const { reason, retry, refreshList } = retryControls(key);
    return {
      message: reason ? `${result.message} ${reason}` : result.message,
      recheck: canRecheck(result) ? () => { void recheck(key); } : undefined,
      retry, refreshList,
      release: canRelease(result) ? () => { release(key); } : undefined,
    };
  }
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
    proposals, proposal, decision, verification, observedVerification, showDecisions, showVerification, approvalCompleted,
    canDecide, canVerify, createIssue: showIssueChoice ? createIssue : undefined, actOnProposal,
    isApproved(owner: string, { proposalId, revision }: Pick<Proposal, 'proposalId' | 'revision'>) {
      return isApprovalComplete(JSON.stringify([owner, proposalId, revision]));
    },
    chooseIssue(create: boolean) {
      if (canDecide && issueChoiceKey !== undefined) setIssueChoice({ key: issueChoiceKey, create });
    },
    hasSelectedDecision: priorDecisions.some((entry) => entry.target === target && entry.proposalId === selectedProposalId),
    priorDecisions: priorDecisions.filter((entry) => entry.target === target && entry.key !== proposalKey && entry.key !== verificationKey)
      .map(({ key, title, result }) => ({ key, title, ...decisionControls(key, result) })),
    pendingDecisions: priorDecisions.filter((entry) => isUnresolved(entry.result))
      .map(({ key, title, target, result }) => ({ key, label: title, target, ...decisionControls(key, result) })),
    recheck: currentCheck !== undefined && canRecheck(currentCheck.result)
      ? () => { if (visible) void recheck(currentCheck.key); } : undefined,
    ...(visible && currentCheck !== undefined ? retryControls(currentCheck.key) : {}),
    release: currentCheck !== undefined && canRelease(currentCheck.result)
      ? () => { if (visible) release(currentCheck.key); } : undefined,
  };
}
