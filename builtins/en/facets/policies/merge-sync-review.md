# Scope of review and fixes after synchronization

Review the entire cumulative PR diff and incoming base changes, including non-conflicted files and the local resolution before push. Apply the same scope to initial review, follow-up review, adjudication, and the final check.

For each finding, distinguish the failure, when it first occurred, and the basis for fixing it now. Send all remaining issues in either category to the current repair plan together.

- **Damage caused by synchronization.** Include incorrect conflict resolution, such as losing one side's changes, and defects caused by combining the two sides. Include behavior, test, and CI failures in non-conflicted files.
- **Unmet requirements of the PR itself.** Identify a regression introduced by the PR or missing required behavior against the stated goal's acceptance criteria or constraints, or an explicit request to repair the entire PR. Cite the obligation and the gap. Include qualifying PR defects even when present before synchronization, keeping them distinct from synchronization damage. Skip this category when neither a goal nor a request to repair the entire PR is provided, or when the request limits repairs to synchronization damage.

Trace the same input and operation sequence on the pre-sync PR, the incoming base and the resolved version, from the entry point through branches and callees to downstream use. Even if an assignment or function already existed, state whether each version reaches the operation and which call or condition accounts for the difference. Discovery after synchronization alone does not establish causation. If evidence is insufficient, avoid assuming either origin. Record missing evidence and feasible investigation under unresolved premises in adjudication.

Respect explicit exclusions and work permissions. Carry unrelated pre-existing issues and optional improvements forward with a reason for each. Exclude them from repair planning, implementation and final-gate rejection. General criteria or a reviewer's REJECT alone cannot broaden this scope.
