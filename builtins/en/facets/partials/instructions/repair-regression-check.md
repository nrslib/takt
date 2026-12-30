**Check for regressions introduced by the repair**

Separately from reproducing the reported defect, identify where the repair changes ordering or how long state is shared. Trace callers and consumers. Compare outcomes before and after the repair for the following orderings only where reachable.

- What has taken effect when the call returns, and what has been deferred? If work or a check now starts later, insert the caller's next action in the gap. Can an operation look valid at the point of use yet act on a different target from the original request?
- Between checking state and publishing the update, can another operation observe the same state? Include reentry through notifications or other calls before the callee returns.
- For failure or interruption partway through, distinguish committed effects from pending work. What does cleanup affect, and what remains for the next operation?

If completion of older work can affect newer work, overlap them. Check success and failure of the older operation separately, both while the newer one is in progress and after it completes. Trace the next use and count side effects to see whether applying an old result or running cleanup discarded newer work or its result. After finding one counterexample, check in the same pass for other conditions broken by the same diff.

When a repair changes waits or ordering, insert the next operation after the first starts but before its result is committed. If a dependency can be attributed to the wrong operation, keep this ordering fixed and compare delaying only the first dependency with delaying only the second.

If independent operations can wait at different stages simultaneously, test each wait separately, then pause them together and release just one. Check which subsequent work advances and which stays blocked. After releasing all waits, check the order and count of effects per path, including zero calls for skipped operations.

When retries are possible and updates can overlap a failure after partial success, follow that sequence through retry. Where committed, unchanged pending, and superseded items can coexist, check the actual effects and counts at each attempt in a single sequence.
