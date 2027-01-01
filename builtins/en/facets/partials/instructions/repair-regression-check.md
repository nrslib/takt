**Check for regressions introduced by the repair**

Beyond the reported defect, use the implementation to identify which guarantees the repair could break and how. Meet explicit verification requirements and choose the smallest set of examples that distinguish important failures by likelihood and impact. When existing checks detect the same failure, avoid repeating them just to vary the entry point or order of operations.

When isolated checks would miss a failure, exercise the interacting conditions in one sequence. For example, if independent progress is required, distinguish each wait that could stall other targets. Where waits at different stages can overlap, cover those stages in one sequence. When only one target finishes, check that its next request starts while the next requests for the waiting targets remain blocked. For retries after intervening updates or failures, distinguish what takes effect on each target at each attempt.
