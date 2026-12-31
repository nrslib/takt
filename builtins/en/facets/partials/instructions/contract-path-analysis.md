**Shared contract-path analysis**

Identify what must be observable and when from the request and existing contracts. Knowing the outcome, knowing it in the first response and distinguishing multiple causes are separate guarantees. Include a stronger guarantee in a finding or implement it in a repair only when the request or existing contract independently requires it. Even for a real failure, a design note or reviewer preference alone does not justify changing which outcome takes precedence.

Examine together the entry points bound by the same condition, including those that bypass the changed code. Trace calls, arguments, return values, storage and restoration in code and show only the stages that exist in the following flow. Mark candidates whose connection cannot be established as unverified or out of scope.

`owner / definition -> producer -> transform / normalize / validate -> persist / transfer / restore -> consumer -> exception / retry / fallback / parallel -> terminal / API / observability`

When a conflict or failure ends processing early, trace what was committed, what was skipped and what carries over to the next operation. Check whether existing recovery mechanisms satisfy the condition for the same target by the required point. Later recovery does not excuse a violation at an earlier required point.

For each path, state whether it needs change, must preserve an existing contract or belongs to a different condition or owner. Treat paths as one problem when they share the same observable invariant, responsible owner and underlying cause for change, regardless of location or symptoms. Separate problems when any of the three differs. Limit exploration, findings and edits to the current request and supplied scope.
