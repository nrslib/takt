{{include:instructions/contract-path-analysis}}

Apply the proposed repair and trace one execution from the time the obligation starts until the consumer receives the result. If another operation can start between recording completion and publishing the result, check what it can observe.

For timed waits, add up the work from the instant the previous deadline is set until the next deadline or result becomes visible to the consumer, including loops inside delegated calls. Distinguish delays on both sides of consecutive updates from stalled progress.

When multiple entry points can continue from shared state, plan a check that starts through one and continues through another. Where both orders are possible, show in each direction what happens to committed and unfinished work after the next operation. If a batch can resume through another entry point after partial failure, fail an item after earlier successes, then resume through a different entry point and check the processing order and remaining state.

If a proposed repair changes waits or commit order, plan a sequence that exposes dependencies missed by isolated tests. Identify where each independent operation can wait. If they can wait at different stages simultaneously, release only one. Specify which next operation must proceed, which must remain blocked, and what must happen how many times after all are released.

When retries are possible and updates can overlap a failure after partial success, follow that sequence through retry. Where committed, unchanged pending, and superseded items can coexist, plan a check that distinguishes the items and values affected at each attempt.

Look for pairs of inputs or actions that require different outcomes but pass the same value or state downstream. For each point where a necessary distinction is lost, give a concrete pair and include the consumer observation that should distinguish the two after the repair in the completion criteria.

Do not treat the contracts of multiple paths as identical merely because they share an implementation. If changing the shared location would alter inputs, return values, or failure behavior that the current task does not require changing, include a boundary that preserves those established conditions in the plan.

Do not edit, add concerns, dismiss them without evidence, or declare completion in this procedure. Apply the refutation definition in "Finding Reassessment and Tracking"; where applicable, retain the finding ID and original requirements, and record the counterevidence and basis for confirmation-only work in the plan.
