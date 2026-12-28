```markdown
# Coding Review

{{include:output-contracts/base-review-result}}

## Summary
{Summarize the review result in 1-2 sentences}

## Contract Entry Check
For an initial review, split requirements and acceptance criteria into independently testable claims. At each changed entry point compare the same action before and after the change through the result observable on the next operation. Record each applicable boundary below separately.

- Input. For each view and mode compare original text, stored history and replay behavior. When a new failure occurs after clearing input, check whether the user can recover it from the display, history or draft. Report newly lost user input as a regression even if clearing predates the change. Check the first key after external dismissal for stale selection state.
- For every new or changed view, compare displayed key hints with actual actions. After an interruption, check whether data from the interrupted operation leaks into the next event of a different kind.
- Updates. For each precondition show the check, a competing write and the save, along with the scope of any lock shared by both writers. Trace membership and assignment separately. Even if detaching is forbidden, check whether adding or transferring changes the same value. If notification fails after persistence and ownership changes before retry, trace actual delivery and deduplication.
- Reuse. Decompose conditions for reusing cached state or continuing incremental reads. Identify the source and type of each identity field. When an external integer passes through floating point, compare adjacent values across the safe integer limit. Check that objects of equal size differing only in identity remain distinguishable.
- Transformation. Compare processing as a whole with processing in chunks that split a meaningful unit such as a character or control sequence across the boundary.
- Configuration. Cross-check configurable targets against callers that require special runtime capabilities. For each such use, assign an existing implementation lacking that capability and compare rejection conditions at save time and runtime.

Include this section for changes to IDs, names, metadata, configuration, environment variables or external output formats. Record each applicable comparison below separately.

- When conditions must remain equivalent, check both directions from the same initial state. Look for cases where only the original operation allows the action and cases where only the new operation allows it. Each is a counterexample to equivalence. Report each cause as a finding unless the requirements explicitly permit the difference.
  - If new arguments help identify a target, show both decisions and their locations for zero, one and multiple matches in the original lookup. If the original rejects multiple matches, narrowing them to one with additional information and proceeding does not preserve that rejection condition.
  - When reusing another operation's logic, check for extra restrictions specific to the original caller. Keep ownership or assignment intact and vary only eligibility or activity status for that operation.
- When multiple items can be acted on individually in one scope, trace how an external operation on A can leave it awaiting recovery with an uncertain outcome. Follow each path that confirms or cancels B to shared early exits before item-specific processing. Show whether lookups for the first pending item and rejection checks are scoped to B's identifier.
- When documentation changes are required, trace restrictions back from the implementation when missing or malformed metadata prevents identifying a target. Compare the scope of restrictions on ordinary items and any exceptions with the guarantees in each language. Even when the restrictions are justified, flag documentation that misleadingly promises normal behavior.

Before finalizing, compare requirements with the table and check remaining gaps. Report all counterexamples with a real entry point, cause in the diff, violated guarantee and observable impact unless explicitly permitted by requirements. Other satisfied requirements and test expectations do not establish exceptions. Combine findings with the same cause and fix. Explain verification gaps where conditions or impact lack evidence.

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
