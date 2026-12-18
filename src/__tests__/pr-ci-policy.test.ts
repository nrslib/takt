import { describe, expect, it } from 'vitest';
import { ciAccepted, ciWaitFinished, isMergeStatePending } from '../core/workflow/system/pr-ci-policy.js';

describe('CI wait policy', () => {
  it.each([
    [{ finished: false, passed: false }, false, false],
    [{ finished: true, passed: false }, true, false],
    [{ finished: true, passed: true }, true, true],
    [{ finished: false, passed: false, none: true }, true, true],
    [{ finished: false, passed: false, skipped: true }, true, true],
    [{ finished: false, passed: false, none: false, skipped: false }, false, false],
  ] as const)('derives wait and acceptance without changing facts: %j', (ci, finished, accepted) => {
    expect(ciWaitFinished(ci)).toBe(finished);
    expect(ciAccepted(ci)).toBe(accepted);
  });

  it.each([
    [{ mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }, true],
    [{ mergeable: 'UNKNOWN', mergeStateStatus: 'approvals_syncing' }, true],
    [{ mergeable: 'UNKNOWN', mergeStateStatus: 'checking' }, true],
    [{ mergeable: 'UNKNOWN', mergeStateStatus: 'preparing' }, true],
    [{ mergeable: 'UNKNOWN', mergeStateStatus: 'unchecked' }, true],
    [{ mergeable: 'UNKNOWN', mergeStateStatus: 'not_approved' }, false],
    [{ mergeable: 'UNKNOWN', mergeStateStatus: 'conflict' }, false],
    [{ mergeable: 'UNKNOWN', mergeStateStatus: 'CLEAN' }, false],
    [{ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }, false],
  ] as const)('mergeabilityの再計算状態だけを待機対象にする: %j', (status, pending) => {
    expect(isMergeStatePending(status)).toBe(pending);
  });
});
