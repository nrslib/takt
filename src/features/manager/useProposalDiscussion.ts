import { useRef, useState } from 'react';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import type { ProposalReference } from './conversationPort.js';

type Target = ProposalReference & { objective: string };

export function useProposalDiscussion() {
  const latest = useRef<Target | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const select = ({ proposalId, revision, summary }: PendingSummary): void => {
    const next = { proposalId, revision, objective: summary.objective };
    latest.current = next;
    setTarget(next);
  };
  const take = (): ProposalReference | undefined => {
    const current = latest.current;
    if (current === null) return undefined;
    latest.current = null;
    setTarget(null);
    return { proposalId: current.proposalId, revision: current.revision };
  };
  return { target, select, take };
}
