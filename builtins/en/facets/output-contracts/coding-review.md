```markdown
# Coding Review

{{include:output-contracts/base-review-result}}

## Summary
{Summarize the review result in 1-2 sentences}

## Contract Entry Check
For an initial review, first split requirements and acceptance criteria into independently testable claims. For each, identify paths from real entry points to consumers, conditions that should change outcomes and conditions that must not. Derive checks even for claims outside the comparisons below.

Include this section for changes to IDs, names, metadata, configuration, environment variables or external output formats. Record each applicable comparison below separately.

- When conditions must remain equivalent, check both directions from the same initial state. Look for cases where only the original operation allows the action and cases where only the new operation allows it. Each is a counterexample to equivalence. Report each cause as a finding unless the requirements explicitly permit the difference.
  - If new arguments help identify a target, show both decisions and their locations for zero, one and multiple matches in the original lookup. If the original rejects multiple matches, narrowing them to one with additional information and proceeding does not preserve that rejection condition.
  - When reusing another operation's logic, check for extra restrictions specific to the original caller. Keep ownership or assignment intact and vary only eligibility or activity status for that operation.
- When multiple items can be acted on individually in one scope, trace how an external operation on A can leave it awaiting recovery with an uncertain outcome. Follow each path that confirms or cancels B to shared early exits before item-specific processing. Show whether lookups for the first pending item and rejection checks are scoped to B's identifier.
- When documentation changes are required, trace restrictions back from the implementation when missing or malformed metadata prevents identifying a target. Compare the scope of restrictions on ordinary items and any exceptions with the guarantees in each language. Even when the restrictions are justified, flag documentation that misleadingly promises normal behavior.

Report any difference between a requirement and the actual outcome in a reachable state unless an explicit exception permits it. Satisfying another requirement, test expectations and implementation convenience do not authorize exceptions.

Before finalizing findings, trace each requirement back to evidence in the table. After finding one discrepancy, investigate any remaining gaps across other conditions. Explain what could not be verified and report all supported findings together by independent cause.

| Entry / Path | Original Requirement | Implementation Evidence | Test Evidence | Judgment | Exception / Unverified Evidence |
|--------------|----------------------|--------------------------|---------------|----------|---------------------------------|
| {normal entry / derived condition / validation / evaluation / output / re-injection, etc.} | {Requirement} | `src/file.ts:42` | `src/file.test.ts:10` | ✅/❌/⚠️ | {none / evidence} |

{{include:output-contracts/base-review-non-finding-concerns}}

## Current Iteration Findings (new)
| # | finding_id | Severity | Location | Issue | Impact | Evidence | Fix Suggestion |
|---|------------|----------|----------|-------|--------|----------|----------------|
| 1 | CODE-NEW-src-file-L42 | High / Medium / Low | `src/file.ts:42` | {Issue} | {Impact} | {file:line or reproducible evidence} | {Fix suggestion} |

{{include:output-contracts/base-review-persists}}
{{include:output-contracts/base-review-carry-over-findings}}
| 1 | CODE-PERSIST-src-file-L77 | `src/file.ts:77` | `src/file.ts:77` | {Unresolved issue} | {Fix suggestion} |

## Resolved Findings (resolved)
| finding_id | Original Expected Result | Resolution Evidence |
|------------|--------------------------|---------------------|
| CODE-RESOLVED-src-file-L10 | {Original finding acceptance criteria} | Resolved at `src/file.ts:10` |

{{include:output-contracts/base-review-adjudicated-out-of-scope}}
{{include:output-contracts/base-review-reopened-findings}}
| 1 | CODE-REOPENED-src-file-L55 | Immediately preceding disposition: resolved | Reintroduced by the repair | `src/file.ts:55` | {Reopened issue} | {Fix suggestion} |

{{include:output-contracts/base-review-reopened}}
## Verification Evidence
- Diff review: {What was checked}
- Build: {Result, or state unverified}
- Tests: {Result, or state unverified}

{{include:output-contracts/base-review-rescan-evidence}}

## Rejection Gate
{{include:output-contracts/base-review-rejection-gate-only-when}}
- Findings without `finding_id` are invalid
```

**Cognitive load reduction rules:**
- APPROVE: Summary plus Verification Evidence, Contract Entry Check, Impact-Path Evidence, and Non-Finding Concerns when needed
- REJECT: Include every verified finding row and aggregate locations with the same cause
{{include:output-contracts/base-review-adjudicated-out-of-scope-reporting}}
