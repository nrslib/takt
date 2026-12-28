```markdown
# Coding Review

{{include:output-contracts/base-review-result}}

## Summary
{Summarize the review result in 1-2 sentences}

## Contract Entry Check
For an initial review, break the requirements and acceptance criteria into independently testable units. At each changed entry point, perform the same operation before and after the change. Compare outcomes through the next observable operation. Record each applicable boundary below in the table. Even when happy-path tests exist, use separate rows for conditions that can fail independently.

When a test in the diff explicitly guarantees behavior under an external change, include that change even if the application does not normally cause it. Replace fixed test values with other values allowed by the API and check whether the guarantee breaks.

- Input. For each entry point and mode, compare the original input, the saved value and the result of recalling and reusing it. For new failure paths after clearing input, find where the original can be recovered. Flag newly lost user input as a regression even if the clearing logic predates the diff.
- Temporary state. Change a default value that is reset on normal exit. Find exits that bypass the reset, including externally triggered changes. Compare the first subsequent operation that uses the value with the same operation after a normal exit.
- User guidance. Pair displayed instructions with the actual handlers in one row. Follow the guidance through confirmation, both initially and after changing the selection, and compare the operations performed.
- Interruption and resumption. Trace primary and accompanying data separately. Compare what reaches the consumer when the next event retries the same operation and when its source or type differs. Check for partial carryover of data that should have been cleared.
- Editing. Distinguish replacement from partial update. Change and delete existing optional fields. Derive from the contract which omitted values should survive. Compare the input, the merge with existing values and what is displayed after saving.
- State updates. List the values read before a write. Distinguish the object's own attributes, relationships with other objects and the actor's permissions. For each value, look for another entry point that changes only that value. Even when removal is forbidden, adding or transferring a relationship can change its target. Insert that operation in each applicable interval below. Record the scope of locking and revalidation in a separate row for each value and interval.
  - After validation and before the write, change only a relationship's target. Do the conditions for the update still hold?
  - After validation and before the write, transfer permission to another actor. Can the write based on stale permissions be rejected?
  - After the write and before a side effect, if the referenced target changes, does the contract require the target at write time or at execution time?
  - After a side effect fails and before retry, change the target. Identify the actual recipient and deduplication key used.
- Reuse. Break down the conditions for reusing a cache or continuing incremental processing. Identify where identifiers come from and their types at comparison time. For lossy conversions, compare the exact representable range with the range allowed by the API. Do not infer the upper bound from local samples. If distinct values can become equal, reproduce the comparison with concrete values and assess any stale-result contract violation separately from its likelihood.
- Chunking and conversion. Split within an encoded unit, a meaningful sequence of elements and a display unit where applicable. Compare processing fragments separately with processing the whole. Check both for omissions and for remnants of sequences that should have been removed.
- Configuration. Compare configurable targets with callers that require specific runtime capabilities. For each applicable use, assign an existing implementation that lacks the capability and compare rejection conditions at save time and runtime.

Fill this when the diff adds or changes IDs, names, metadata, config, environment variables, or externally visible output formats. Also record each applicable comparison below.

- When an operation must preserve existing conditions, start from the same state and check both directions separately, old rejects and new allows, old allows and new rejects. A concrete case allowed by only one operation disproves equivalence. Report each cause in this review unless the requirements explicitly allow the difference.
  - When an argument is added to identify the target, compare decisions and their locations for zero, one and multiple original matches. Check the original rejection conditions even when additional information narrows the candidates.
  - When reusing another operation, check for rejection conditions specific to its original caller. Keep the old permission conditions satisfied and flip only the added condition.
- Independence. When objects can be operated on separately, act on one while another is in progress, has failed or has an unknown outcome. Trace shared early exits before object-specific processing and show the scope of lookups and rejection checks.
- When documentation updates are required, trace restrictions back from the implementation when preconditions fail. Compare how far restrictions extend to valid inputs and the exceptions with the guarantees documented in each language. Flag misleading claims of normal use even when the restriction is justified.

Before finalizing the initial review, compare the requirements with the table and investigate unchecked conditions. Report all counterexamples with a real entry point, a cause in the diff, a violated guarantee and an observable impact in this review unless explicitly allowed by the requirements. Satisfying a different requirement or matching a test expectation does not justify an exception. Combine findings with the same cause and fix. Explain verification gaps when the triggering conditions or impact lack evidence.

In follow-up reviews, honor the previous adjudication. Record accepted findings that remain unresolved under `persists` with the same `finding_id`. Reconsider an adjudication only when the `reopened` criteria below are met.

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
