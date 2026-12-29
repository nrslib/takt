**Finding counterexamples in an initial review**

Derive independently testable guarantees from the requirements and acceptance criteria. Before tracing the implementation from an entry point, identify where the consumer observes each result. One successful example cannot establish the entire guarantee.

1. Work backward from each result. List the inputs, branches and state that determine it and where they can change. Include existing logic reached along the way. Identify what each step assumes about callers and the environment.
2. For each applicable comparison below, construct a minimal counterexample by varying one assumption at a time. Derive values, operation order and expected results from the diff, specification and consumer code.
   - Before and after the change. Where conditions must be preserved, look in both directions for cases allowed only before or only after the change. Compare entry points that share logic as well.
   - Direct use and reuse. Does the input retain its meaning for the consumer after transformation or storage and reuse? Compare ranges and processing units allowed by the source with constraints at the consumer. Does the guarantee hold for other valid values beyond the test fixtures?
   - Normal and early exit. What is lost and what survives a failure or interruption after state changes? For each value, show whether the next operation can recover what it needs and whether unwanted data carries over.
   - Check and use. Interleave another operation that can change the assumption. Show what locking or revalidation actually protects for each assumption and point of use. Does the assumption still hold for subsequent side effects and retries?
   - In isolation and in combination. When independent operations share state or checks, vary the state of only one and compare the result of the other.
   - Promised and actual behavior. Compare the conditions expressed by user guidance, documentation, configuration and tests with the final consumer's requirements in both directions. Flag in-scope descriptions or tests that contradict actual behavior even if the implementation is correct.
3. Trace forward from a real entry point to verify that each counterexample is reachable. After finding an issue, continue checking other causes that can break the same guarantee and other guarantees affected by the same cause.
4. Before reporting, compare each guarantee with the contract entry check. Report all confirmed violations in this review. Combine findings with the same cause and fix. Explain verification gaps when you cannot establish the triggering conditions or observable impact.
