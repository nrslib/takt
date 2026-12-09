import type { TrackingIssueAttempt } from '../../infra/goals/registration-issue-schema.js';
import { getLabel } from '../../shared/i18n/index.js';

export function formatUnconfirmedIssue(attempt: TrackingIssueAttempt, language: 'ja' | 'en'): string {
  return getLabel('manager.issueCreationUnconfirmed', language, { target: attempt.targetUrl, marker: attempt.marker });
}

export class IssueCreationUnconfirmedError extends Error {
  constructor(readonly attempt: TrackingIssueAttempt) {
    super(formatUnconfirmedIssue(attempt, 'en'));
  }
}
