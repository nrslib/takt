import type { ManagerGoalSummary } from '../../infra/goals/schema.js';

type ManagerProposal = ManagerGoalSummary & { repositoryDirectory?: string };
type ProposalContext = {
  summary: ManagerProposal;
  secrets: readonly string[];
};
const proposalContexts = new WeakMap<object, ProposalContext>();

/** Keep original identifiers and diagnostic secrets available to the current turn. */
export function preserveManagerProposal<T extends { summary: ManagerProposal | null }>(
  output: T, original: ManagerProposal | null, secrets: readonly string[],
): T {
  if (original === null || output.summary === null || secrets.length === 0) return output;
  const summary = { ...output.summary };
  for (const field of ['repositoryDirectory', 'startBranch', 'integrationBranch'] as const) {
    const raw = original[field];
    if (raw !== undefined) summary[field] = raw;
  }
  proposalContexts.set(output, { summary, secrets });
  return output;
}

export function getManagerProposalContext(output: object): ProposalContext | undefined {
  return proposalContexts.get(output);
}
