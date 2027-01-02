import { getLabel } from '../../shared/i18n/index.js';
import type { OperationResult } from './conversationPort.js';
import { formatUnconfirmedIssue } from './registrationIssueOutcome.js';

export function registrationIssueMessage(result: Extract<OperationResult, { kind: 'goal_registered' }>): string | undefined {
  if (result.goal.trackingIssue !== undefined) {
    return getLabel('manager.trackingIssue', 'ja', { url: result.goal.trackingIssue.url });
  }
  return result.skippedTrackingIssue === undefined ? undefined : formatUnconfirmedIssue(result.skippedTrackingIssue, 'ja');
}

export function transcriptResultText(result: OperationResult): string {
  if (result.kind !== 'goal_registered') return result.message;
  const message = registrationIssueMessage(result);
  return message === undefined ? result.goal.objective : `${result.goal.objective}\n\n${message}`;
}
