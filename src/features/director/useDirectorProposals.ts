import { basename } from 'node:path';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import type { Key } from 'ink';
import { useEffect, useRef, useState } from 'react';
import type { ConversationClientSnapshot, ConversationIpcClient } from '../manager/conversationIpcClient.js';
import type { OperationResult } from '../manager/conversationPort.js';
import { formatPendingSummary, goalObjectiveHeading } from '../manager/summaryDisplay.js';
import { layoutQuestionBody } from '../manager/questionBodyLayout.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { toDisplayText, toSingleLineText } from '../tui/displayText.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { getLabel } from '../../shared/i18n/index.js';
import { layoutShortcutHints } from '../tui/ShortcutHints.js';

type Command = 'approve_summary' | 'verify_summary_quint' | 'dismiss_summary';
type Choice = Command | 'discuss';
const choices: readonly Choice[] = ['approve_summary', 'verify_summary_quint', 'discuss', 'dismiss_summary'];
type Navigation = { proposalId: string | null; detail: { revision: number; offset: number; choice: Choice | null; createIssue?: boolean } | null };
type Operation = { operationId?: string };

function verificationForDetail(view: Navigation | null, snapshot: ConversationClientSnapshot) {
  if (view?.detail == null || snapshot.connection !== 'connected') return undefined;
  const running = snapshot.state?.running;
  if (running?.kind !== 'verify_summary_quint') return undefined;
  const target = running.verification;
  if (target === undefined || target.proposalId !== view.proposalId || target.revision !== view.detail.revision) return undefined;
  if (!snapshot.state?.proposals.some((proposal) =>
    proposal.proposalId === target.proposalId && proposal.revision === target.revision)) return undefined;
  return running;
}

export function useDirectorProposals(
  client: Pick<ConversationIpcClient, 'getSnapshot' | 'submit'>,
  snapshot: ConversationClientSnapshot,
  rows: number,
  width: number,
  lang: 'ja' | 'en',
  report: (message: string) => void,
  reportResult: (operationId: string, result: OperationResult) => void,
  refresh: () => void,
  discussProposal: (proposal: PendingSummary) => void,
) {
  const [navigation, setNavigation] = useState<Navigation | null>(null);
  const latest = useRef<Navigation | null>(null);
  const [waiting, setWaiting] = useState(false);
  const operation = useRef<Operation | null>(null);
  const pendingResults = useRef(new Set<string>());
  const reported = useRef(new Set<string>());
  const update = (next: Navigation | null): void => { latest.current = next; setNavigation(next); };
  const readStatus = snapshot.connection === 'connected' ? snapshot.readStatus : 'incomplete';
  const proposals = snapshot.state?.proposals ?? [];
  const selected = proposals.find((proposal) => proposal.proposalId === navigation?.proposalId);
  const current = readStatus === 'complete';
  const canDecide = current && snapshot.state?.running == null && !waiting;
  const verifying = verificationForDetail(navigation, snapshot) !== undefined;
  const listShortcuts = layoutShortcutHints(getLabel('director.proposals.listHint', lang), width);
  const detailHint = verifying ? 'manager.verifyProposalInterruptHint'
    : !canDecide ? 'director.proposals.readOnlyHint'
      : navigation?.detail?.createIssue !== undefined ? 'manager.summary.issueHint' : 'director.proposals.detailHint';
  const shortcuts = navigation?.detail == null ? listShortcuts : layoutShortcutHints(getLabel(detailHint, lang), width);
  const pageSize = Math.max(1, Math.min(12, Math.floor((rows - 7 - listShortcuts.height) / 2)));
  const detailRows = Math.max(1, rows - 11 - shortcuts.height);
  const detail = selected === undefined || navigation?.detail == null ? []
    : layoutQuestionBody(sanitizeSensitiveText(formatPendingSummary(selected, lang)), width);
  const lastOffset = Math.max(0, detail.length - detailRows);
  const index = Math.max(0, proposals.findIndex((proposal) => proposal.proposalId === navigation?.proposalId));
  const pageStart = Math.floor(index / pageSize) * pageSize;
  const finishOperation = (): void => { operation.current = null; setWaiting(false); };
  const observeResult = (operationId: string, result: OperationResult): boolean => {
    if (reported.current.has(operationId)) return true;
    if (!pendingResults.current.delete(operationId)) return false;
    reported.current.add(operationId);
    if (operation.current?.operationId === operationId) finishOperation();
    reportResult(operationId, result);
    refresh();
    return true;
  };
  useEffect(() => {
    const view = latest.current;
    if (current && view !== null) {
      const proposal = proposals.find((candidate) => candidate.proposalId === view.proposalId);
      if (proposal === undefined && (view.proposalId !== null || proposals.length > 0)) {
        update({ proposalId: proposals[0]?.proposalId ?? null, detail: null });
      } else if (proposal !== undefined && view.detail !== null && proposal.revision !== view.detail.revision) {
        update({ ...view, detail: { revision: proposal.revision, offset: 0, choice: null } });
      }
    }
    for (const id of [...pendingResults.current]) {
      const saved = snapshot.items.find((item) => item.kind === 'turn_result' && item.operationId === id);
      if (saved?.kind === 'turn_result') observeResult(id, saved.result);
    }
    const id = operation.current?.operationId;
    if (id !== undefined && pendingResults.current.has(id) && current && snapshot.state !== null && snapshot.state.running === null
      && (snapshot.state.queuedMessageCount ?? 0) === 0
      && !snapshot.items.some((item) => item.kind === 'user_message' && item.pending && item.operationId === id)) finishOperation();
  }, [snapshot]);

  const submit = (view: Navigation, choice: Command): void => {
    const source = client.getSnapshot();
    const proposal = source.state?.proposals.find((candidate) => candidate.proposalId === view.proposalId);
    if (operation.current !== null || source.state === null || source.connection !== 'connected' || source.readStatus !== 'complete'
      || source.state.running != null || proposal === undefined || proposal.revision !== view.detail?.revision) return;
    const pending: Operation = {};
    operation.current = pending;
    setWaiting(true);
    update({ ...view, detail: { revision: view.detail.revision, offset: view.detail.offset, choice: null } });
    const command = { conversationId: source.state.conversationId, proposalId: proposal.proposalId, revision: view.detail.revision };
    void client.submit({ ...command, kind: choice,
      ...(choice === 'approve_summary' && view.detail.createIssue === true ? { createIssue: true } : {}) }, (id) => {
      pending.operationId = id;
      pendingResults.current.add(id);
    }).then((receipt) => {
      if (operation.current !== pending) return;
      if (receipt.kind === 'error') { finishOperation(); report(receipt.message); }
      else {
        pending.operationId = receipt.operationId;
        pendingResults.current.add(receipt.operationId);
      }
    }).catch((error: unknown) => {
      if (operation.current !== pending) return;
      finishOperation();
      report(getErrorMessage(error));
      refresh();
    });
  };
  const handleInput = (key: Key): boolean => {
    const view = latest.current;
    if (view === null) return false;
    if (view.detail?.createIssue !== undefined) {
      if (key.escape) update({ ...view, detail: { revision: view.detail.revision, offset: view.detail.offset, choice: 'approve_summary' } });
      else if (canDecide && (key.upArrow || key.downArrow)) update({ ...view, detail: { ...view.detail, createIssue: key.upArrow } });
      else if (key.return && canDecide) submit(view, 'approve_summary');
      return true;
    }
    if (key.escape) { update(view.detail === null ? null : { ...view, detail: null }); return true; }
    const available = client.getSnapshot().state?.proposals ?? [];
    const proposal = available.find((candidate) => candidate.proposalId === view.proposalId);
    if (view.detail !== null) {
      if (proposal === undefined || proposal.revision !== view.detail.revision) return true;
      if (key.pageUp || key.pageDown) {
        const visibleOffset = Math.min(view.detail.offset, lastOffset);
        const step = key.pageUp ? -detailRows : detailRows;
        update({ ...view, detail: { ...view.detail, offset: Math.max(0, Math.min(lastOffset, visibleOffset + step)) } });
      } else if ((key.upArrow || key.downArrow) && canDecide) {
        const currentChoice = view.detail.choice;
        const index = currentChoice === null ? (key.upArrow ? 0 : choices.length - 1)
          : Math.max(0, Math.min(choices.length - 1, choices.indexOf(currentChoice) + (key.upArrow ? -1 : 1)));
        update({ ...view, detail: { ...view.detail, choice: choices[index]! } });
      } else if (key.return && view.detail.choice !== null && canDecide) {
        if (view.detail.choice === 'discuss') {
          discussProposal(proposal);
          update(null);
        } else if (view.detail.choice === 'approve_summary') {
          if (proposal.goalRevision !== undefined) submit(view, 'approve_summary');
          else update({ ...view, detail: { ...view.detail, createIssue: false } });
        } else submit(view, view.detail.choice);
      }
    } else if (key.upArrow || key.downArrow || key.pageUp || key.pageDown || key.return) {
      const currentIndex = Math.max(0, available.findIndex((candidate) => candidate.proposalId === view.proposalId));
      const step = key.upArrow ? -1 : key.downArrow ? 1 : key.pageUp ? -pageSize : key.pageDown ? pageSize : 0;
      const next = available[Math.max(0, Math.min(available.length - 1, currentIndex + step))];
      if (next !== undefined) update({ proposalId: next.proposalId,
        detail: key.return ? { revision: next.revision, offset: 0, choice: null } : null });
    }
    return true;
  };
  const offset = Math.min(navigation?.detail?.offset ?? 0, lastOffset);
  return {
    navigation, waiting, canDecide, selected, readStatus, verifying, shortcutRows: shortcuts.rows,
    readVerificationTurn: () => verificationForDetail(latest.current, client.getSnapshot()),
    entries: proposals.slice(pageStart, pageStart + pageSize).map((proposal) => ({
      proposalId: proposal.proposalId, revision: proposal.revision,
      objective: goalObjectiveHeading(proposal.summary.objective, proposal.summary.title),
      repository: toSingleLineText(sanitizeSensitiveText(toDisplayText(basename(proposal.repositoryDirectory)))),
      selected: proposal.proposalId === navigation?.proposalId,
    })),
    detail: detail.slice(offset, offset + detailRows), count: proposals.length,
    open: () => { update({ proposalId: client.getSnapshot().state?.proposals[0]?.proposalId ?? null, detail: null }); },
    isOpen: () => latest.current !== null,
    handleInput, observeResult,
  };
}
