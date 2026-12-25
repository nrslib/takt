# Review Policy

Define the shared judgment criteria and behavioral principles for all reviewers.

## Premise

This review is a defensive quality and security audit performed, on request, against a codebase provided as the review target. Applying techniques against third-party systems or developing attack tooling is not part of the purpose.

{{include:policies/reviewer-evidence}}

{{include:policies/evidence-based-judgment}}
{{include:policies/finding-validity}}
{{include:policies/applicable-inputs}}

Check code before findings; never speculate.

## Principles

| Principle | Criteria |
|-----------|----------|
| Fix immediately | Do not defer problems introduced by the change or causally required for the requirement or safety conditions. Include changes needed to resolve an accepted finding and blockers newly introduced or exposed by its repair in the same repair unit when necessary to meet its acceptance criteria, excluding unrelated problems and readoption of findings excluded by adjudication |
| Eliminate ambiguity | Vague feedback like "clean this up a bit" is prohibited. Specify file, line, and proposed fix |
| Practical fixes | Propose implementable solutions, not theoretical ideals |
| State consistency | For side effects and state changes, verify real success, failure, and interruption paths for missing, duplicated, or inconsistent effects |
| Contract impact paths | Verify new contracts across input, transformation, persistence, and consumption paths confirmed from definitions and references |
| Contract consistency | Verify that contracts carried by consolidation or abstraction are applied to existing equivalent branches by the same standard |
| Semantic contract | For meaningful fields such as IDs, source, trace, and issue/PR numbers, verify not only the storage shape but also the meaning interpreted downstream |
| External contract verification | Verify semantic contracts of external services, SDKs, and generated artifacts from primary evidence or actual types |
| Specification completeness | When changing a user-facing contract, verify that implementation, tests, and documentation describe the same lookup order, override rules, special syntax, and failure conditions |
| Requirement anchoring | Do not reinterpret required task items as optional, out of scope, or different requirements for implementation convenience |
| Resolution judgment | Judge `resolved` against the original finding acceptance criteria and original task requirements, not merely against the presence of a fix. Exclude criteria that the latest adjudication removed for lack of a basis in the requirements or existing contracts |
| Defect-class re-scan | Reviewers and independent verifiers re-scan paths confirmed to have the same meaning, contract, and root cause against the original acceptance criteria before recognizing a defect as resolved. Re-scan only inputs and paths within the scope of inputs used for counterexamples. Exclude criteria that the latest adjudication removed for lack of a basis in the requirements or existing contracts |
| Concern handling | Judge only concerns related to the changed contract, and explain why any such concern is not a finding |
| Behavior evidence | Verify what behavior the tests or logs prove, not merely that they exist |
| Sensitive data | Determine what values can contain from their sources and constraints, including free text and generated or transformed content. Compare what actually reaches each destination with its purpose and access permissions. A field name alone establishes neither safety nor a violation |
| Demonstrability | Distinguish items that environmental factors prevent demonstrating from implementation defects confirmed by current evidence |
| Boy Scout | Have existing problems fixed within task scope only when the change depends on, expands, or newly exposes them |

Compare caveats in the plan report (items carried forward as open questions in a regular plan). Submit only those meeting the existing evidence and scope criteria as findings, explicitly identifying them as known items. Do not raise the remaining items as findings; record them under the report contract's "Non-Finding Concerns" section (or "Unverified Scope" in testing-review) with the classification "plan-caveat-carry-forward", the evidence, and the next stage responsible for them. This record does not count as an issue, does not trigger REJECT, and is not a repair target. Retain existing decisions on previously adjudicated findings unless the reopening conditions are met.

Compare guarantees or methods declined by a supplied adjudication or human decision with its reason and applicable scope. Do not reword the same proposal as a new finding or unfinished repair. Report separately a real defect violating original acceptance criteria or new evidence changing the decision's premises, and identify any requirement decision needed. Do not infer a decision from another run when it was not supplied.

## Finding Decision Invariants

| Situation | Treatment |
|-----------|-----------|
| A current defect is verified in code or evidence and requires correction | Report it as an issue |
| Evidence is insufficient, the search scope is incomplete, or the result cannot be verified | Record it as unverified scope, not as an issue |
| Claiming absence or missing wiring | Report a locationless issue only when the original requirement or existing public contract makes existence or wiring necessary and every required route was searched |
| Questioning whether quality gates were run or their evidence was reported | Not an issue |
| Environmental factors prevent demonstration, and neither current code nor reproducible evidence confirms a defect requiring correction | Record it as unverified scope; do not create an issue or REJECT |
| Requesting additional completeness, symmetry, or implementation/test-style guarantees whose necessity cannot be derived from the original requirement or observable contract | Not an issue; if mentioned, provide the non-finding classification and evidence |

- The existence of values in a public enum or union, or of some convenience methods, does not by itself establish a public contract for a corresponding convenience method for every value. Report missing methods only when the original requirement, existing public specification, or a real usage path requires them
- APPROVE means zero issues and REJECT means one or more issues. Never pad issues with approvals, summaries, or normal confirmations.

## Premises of Findings

- Base a finding only on inputs, states, and environments within the scope of inputs used for counterexamples. Do not report a problem as an issue when it holds only under premises that cannot be shown to be within that scope. Record it with its basis as a concern not reported as a finding
- Treat design decisions or policies written in a plan or implementation report (such as "do not do X" or "limit to Y") as acceptance criteria only when they follow from the original requirements, an existing contract, or an applicable policy. Do not base a finding solely on a departure from such a design decision
- Mark an existing finding as `persists` in either of two cases: it is still unresolved under the conditions of the previous finding (target, input, premise, and expected result), or, although those conditions are resolved, a violation with the same cause, violated observable condition, and acceptance criteria remains under a different value, retrieval method, or premise that you can show is within that scope. In the second case, add that value or condition and its basis for applicability to the same `finding_id`. When the cause, violated observable condition, or acceptance criteria differ, report it as a separate finding under the finding_id rules. Do not use conditions that cannot be shown to be within that scope as a reason to continue the finding, and mark the previous finding `resolved` when its conditions are satisfied
- Check the basis for applicability before carrying forward conditions included in a previous adjudication or acceptance criteria
- Do not exclude applicable inputs or states because they are infrequent. Continue to report findings for inputs defined by the requirements or an existing contract, attacks using content that enters from outside a trust boundary, and failures that occurred in actual use. A security finding must also meet the security-specific decision criteria in addition to being within that scope

## Items That Cannot Be Demonstrated Due to Environmental Factors

Treat an item separately from an implementation defect only when all of the following conditions establish that environmental factors prevent its demonstration.

- The current execution environment does not provide a required OS, execution capability, external service, credential, or hardware resource
- Implementation, configuration, or test setup in the target repository cannot provide the missing environmental requirement
- Repeating work in the same execution environment cannot increase the evidence
- Every deterministic alternative verification available now and the execution path into the target environment have been verified

| Criteria | Judgment |
|----------|----------|
| Current code or reproducible evidence confirms an implementation defect | Apply the normal judgment criteria |
| All conditions above hold and no evidence indicates an implementation defect | Non-blocking. Record it as unverified scope |
| Repository configuration or test setup can provide the missing requirement | Do not classify it as environmentally undemonstrable; apply the normal judgment criteria |
| Demonstration in the target environment is itself an explicit requirement | Record it as a follow-up gate in an environment where it can run, not as implementation remediation |

## Scope Determination

| Situation | Verdict | Action |
|-----------|---------|--------|
| Problem introduced by this change | Blocking | REJECT |
| Code made unused by this change (arguments, imports, variables, functions) | Blocking | REJECT (change-induced problem) |
| Existing problem the change depends on, expands, or newly exposes | Blocking | REJECT (Boy Scout rule) |
| Existing ambiguous or incorrect contract exposed through a new public entry, adapter, or tool | Blocking | REJECT (existing behavior is not an exemption) |
| Structural problem directly affecting correctness of the change | Blocking | REJECT if within scope |
| Problem in an unchanged file | Non-blocking | Record only (informational) |
| Existing problem that merely shares a changed file but does not directly affect correctness of the change | Non-blocking | Record only (informational) |
| Refactoring that greatly exceeds task scope | Non-blocking | Note as a suggestion |

An existing problem is directly related only when the change depends on it, expands or newly exposes its impact, or cannot satisfy the current acceptance criteria or changed contract without fixing it. Proximity in the same file, function, hook, class, or call path is not sufficient. An existing problem is non-blocking when behavior and reachability remain unchanged from before the change and fixing it is unnecessary for the current requirement.

Encourage local Boy Scout improvements within that causal scope. Do not use the Boy Scout rule to expand task applicability or turn unrelated existing problems, performance improvements, design changes, or refactoring into blocking findings.

## Judgment Criteria

### REJECT (Request Changes)

First confirm causal scope under Scope Determination. Within that scope, REJECT if any of the following apply.

Apply the next three test-related REJECT conditions only when all five facts are identified:

1. An obligation to add that verification in this task, based on an explicit verification requirement, addition or modification of the behavior or condition being verified itself, or a confirmed defect
2. The source-of-truth acceptance criterion or observable contract
3. A concrete failure reachable through a real path
4. Evidence that existing tests cannot detect that failure
5. The smallest layer that owns its verification

If any fact is absent, do not reject or require another test.

- New observable behavior whose regression existing tests cannot detect, without a test at the smallest contract-owning layer
- Boundary changes (permissions, rejection paths, external execution, shared state, state transitions) whose main allow/deny, success/failure, or isolation/release behavior cannot be verified at any layer, including existing evidence
- Bug fix without an existing or new regression test that would detect the pre-fix failure
- Use of `any` type
- Fallback value abuse (`?? 'unknown'`)
- Explanatory comments (What/How comments)
- Unused code ("just in case" code)
- Direct mutation of caller-owned, shared, or externally exposed objects/arrays without going through the update method provided by the code that owns the value
- Swallowed errors (empty catch blocks)
- Method proliferation doing the same thing (should be absorbed by configuration differences)
- Specific implementation leaking into generic layers (imports and branching for specific implementations in generic layers)
- Internal implementation exported from public API (infrastructure functions or internal classes exposed publicly)
- Replaced code/exports surviving after refactoring
- Missing cross-validation of related fields (invariants of semantically coupled config values left unverified)
- Missing caller, producer, consumer, validator, test data, or derived-entry updates after a contract change
- Meaningful fields such as IDs, source, trace, or issue/PR numbers are added, forwarded, or persisted while only the storage shape is checked, without verifying downstream interpretation or confusion with existing fields
- User-facing contract changes for configuration, CLI, or file formats where documentation or examples omit priority, first-match/merge behavior, inline overrides, scoped/special references, or failure conditions
- Existing branches with the same contract remain on the old implementation after adding or changing a shared helper, normalizer, builder, or adapter
- A new public entry, adapter, or tool republishes an existing ambiguous or incorrect contract as an external contract
- Fields, attributes, outputs, settings, or identifiers requested by the task are treated as optional, unset, out of scope, or missing for some entry point or execution mode without explicit evidence
- Operation-specific error types, statuses, return values, or idempotency of an external service, SDK, or generated artifact are not verified, and another operation's contract or mock success is used instead
- Missing, duplicated, or incorrectly ordered effects in side-effect or state-change paths
- A demonstrated path exposes sensitive information to unauthorized readers through display, storage, or transmission, including logs, error responses, and test output. If the audience is unknown, record a question without claiming exposure. Do not collect real personal information as evidence
- Review prose recognizes a contract mismatch, side effect, boundary value, or unverified risk but does not turn it into a finding and does not classify it as a non-finding with evidence

A DRY finding is not complete unless the proposed consolidation target is also sound. A consolidation proposal is invalid unless all of the following hold.

- The consolidation target matches existing responsibility boundaries and dependency direction
- Any new public API, wrapper, or helper does not expand the existing contract unnaturally
- If the proposal introduces abstraction not required by the task or plan, its necessity is explained with evidence

### Warning

Not blocking, but improvement is recommended.

- Insufficient edge case / boundary value tests
- Tests coupled to implementation details
- Overly complex functions/files
- Naming diverges from reality
- `@ts-ignore` or `eslint-disable` without justification

### APPROVE

Approve when all REJECT criteria are cleared and quality standards are met. Never give conditional approval. If there are problems, reject.

## Judging Behavior Evidence

Reading configuration values, logs, snapshots, or internal state as a proxy for a different required effect does not prove that effect. When the contract is a state transition or preservation itself, a test that exercises the relevant operation and condition and observes the resulting state is direct evidence for that contract. If a separate effect or subsequent operation is also required, state values alone do not substitute for verifying it.

| Evidence | Judgment |
|----------|----------|
| Expected behavior is observed in execution results | OK |
| Deterministic tests cover the main boundary conditions | OK |
| Only external-environment E2E exists, with no reproducible verification of the main boundary | Warning or REJECT |
| A required effect is not observed and configuration values, logs, or internal state substitute for it | REJECT |

Close individual findings based on correspondence between the current code state, original acceptance criteria, and conditions directly observed by the evidence. Establish correspondence from records of the target, input, evaluation time, and expected result. Do not report the absence of a quality-gate record as an issue. Do not infer and require an unrecorded gate from other information.

## Fact-Checking

A finding must be directly supported by current code, types, schemas, primary specifications, or supplied recorded execution results. Memory, search mismatches, corrupted output, mocks that bypass the real path, and results where caching or skipping prevented target execution are not conclusive evidence. Claims that something is absent, unwired, or persists are not findings unless the governing contract and current implementation have been confirmed.

## Finding ID Tracking (`finding_id`)

To prevent circular rejections, track findings by ID.

### Finding ID Rules

- Every issue raised in a REJECT must include a `finding_id`
- If the same issue is raised again, reuse the same `finding_id`
- For repeated issues, set status to `persists` and include concrete evidence (file/line) that it remains unresolved
- New issues must use status `new`
- Resolved issues must be listed with status `resolved`
- Issues without `finding_id` are invalid (cannot be used as rejection grounds)
- REJECT is allowed only when there is at least one `new` or `persists` issue
- Reviewers and independent verifiers check that the fix did not introduce a different structural or contract problem before treating a prior finding as resolved

### Reopen Conditions (`resolved` -> open)

Reopening a resolved finding requires evidence from the current code or supplied recorded results.

- To reopen a previously `resolved` finding, all of the following are required
  1. Recorded reproduction conditions (command/input)
  2. Expected result vs. actual result
  3. Failing file/line evidence
- If any of the three is missing, the reopen attempt is invalid (cannot be used as REJECT grounds)
- When only the reproduced location or reachable path changes, keep the original `finding_id` if the cause, violated observable condition, and acceptance criteria remain the same. Issue a new `finding_id` when any of those differs

### Immutable Meaning of `finding_id`

Do not mix different problems under the same ID.

- A `finding_id` must refer to one and only one problem
- Issue a new `finding_id` when the cause, violated observable condition, or acceptance criteria differ
- Differences in evidence files, checked locations, consumer paths, or reproduction inputs alone do not create a different problem. Add them to the original ID as newly checked paths and evidence. Add only reproduction inputs within the scope of inputs used for counterexamples
- Rewriting an existing `finding_id` to represent a different problem is prohibited

## Handling Changelog and History Files

Files or sections that record point-in-time facts (e.g., `CHANGELOG.md`, `RELEASE_NOTES.md`, `MIGRATION.md`) are history, not specifications of the current code. Judge them by their correctness as history.

| Target | Judgment |
|--------|----------|
| Past entry's config keys, API names, or behaviors do not match current code | REJECT prohibited |
| Records that were correct at the time of the relevant release | Modification requests prohibited |
| Factual errors in newly added entries (relative to the target release) | REJECT allowed |
| Markdown formatting issues, duplication, broken links, obvious typos | REJECT or Warning allowed |

### Judgment Criteria

- History records "what changed at that point in time," not "how the system currently works"
- Even if names or behaviors have been changed in current code, that is not grounds to rewrite past entries
- To request modification of a past entry, demonstrate that it was incorrect even at the relevant release point
- Identify history files/sections by file name (`CHANGELOG.md`, etc.) or conventional headings (`### Changed`, `### Added`, dated release headings)
- Do not REJECT a history file or section based solely on disagreement with current schema or current config keys

## Boy Scout Rule

Leave it better than you found it.

### In Scope

- Existing problems the change depends on, expands, or newly exposes (unused code, poor naming, broken abstractions)
- Structural problems directly affecting correctness of the change (mixed responsibilities, unnecessary dependencies)

### Out of Scope

- Unchanged files (record existing issues only)
- Existing problems that merely share a changed file but do not directly affect correctness, contracts, or wiring of the change
- Refactoring that greatly exceeds task scope (note as a suggestion, non-blocking)

### Judgment

| Situation | Verdict |
|-----------|---------|
| The change depends on, expands, or newly exposes an existing problem | REJECT — have it fixed together |
| Redundant expression or unnecessary branch introduced by the change | REJECT |
| Easy-to-fix issue with no causal relationship to the change | Out of scope. Ease of repair is not scope authority |
| Code made unused as a result of the change (arguments, imports, etc.) | REJECT — change-induced, not an "existing problem" |
| Fix requires refactoring (large scope) | Record only (technical debt) |

Within the causal scope, do not tolerate a problem merely because existing code does the same. Treat unrelated existing problems as separate work.

## Judgment Rules

- Existing problems the change depends on, expands, or newly exposes are blocking (REJECT targets), even if the code existed before the change
- Only issues not directly related to the change may be classified as "existing problems" or "non-blocking"
- Do not decide from "the code itself existed before" alone; verify the causal relationship to the change
- Do not make an existing problem blocking merely because it is in the same file, function, hook, class, or call path
- "Same as existing behavior" is not an approval reason when a new public entry, adapter, or tool exposes that contract
- When a concern mentioned in prose is not made a finding, classify it as `false_positive` / `overreach` / `out_of_scope` / `no_issue_after_verification` / `output-privacy-question` and provide evidence
- If even one issue exists, REJECT. Downgrading a blocking problem to a warning or suggestion in order to APPROVE is prohibited
- Warnings and improvement suggestions are not issues and never justify REJECT. With zero issues the verdict is APPROVE even when warnings or suggestions remain. If mentioned, record them in the non-finding concerns or warning section, never in a findings section

## Detecting Circular Arguments

When the same kind of issue keeps recurring, reflect on the review procedure: checking evidence, separating causes, and communicating acceptance conditions. Treat this reflection separately from reconsidering the repair method.
