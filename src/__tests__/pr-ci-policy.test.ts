import { describe, expect, it } from 'vitest';
import { ciAccepted, ciWaitFinished } from '../core/workflow/system/pr-ci-policy.js';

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
});
