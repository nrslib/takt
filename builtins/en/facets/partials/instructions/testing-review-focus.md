Focus on reviewing **test quality**.

## Step-Specific Additional Procedure

1. Cross-reference the test plan / test scope reports in the Report Directory with the implemented tests
2. For an HTTP or API contract, verify each input location declared by that contract, such as root body, query, or path. Report an uncovered location only when it creates a concrete observable failure path
3. For changes involving side effects or state transitions, check whether representative failure paths are tested, not just the happy path
4. For changes that standardize a contract through consolidation or abstraction, check that contract tests cover existing equivalent branches as well as the new shared path
5. For changes to config values, runtime-selected capabilities, backends, options, or permissions, verify only the branch conditions declared by the contract or applicable to the change, such as unset, set, override, inherited, and non-inherited, and report a gap only with a concrete observable failure path
6. For changes where a non-execution entry displays, validates, or explains the same value, verify that tests check displayed values against the resolution input used during execution
7. Do not treat mock-substituted verification as proof that the real integration was verified
8. For prohibition, rejection, non-inheritance, unsupported targets, and isolation, exact-string absence alone is insufficient. Comparing full outputs while varying only the forbidden input does not establish whether state changed or external calls occurred. Require another check only for a concrete contract violation existing tests miss, such as disclosure or a forbidden side effect
9. For normalization or rejection, identify inputs that reach the target under the requirements and actual entry points. Honor explicit verification requirements without inventing expected outcomes for inputs excluded by the preconditions
10. Verify that E2E timeout, cleanup, and forced-termination handling follows existing same-kind test conventions

For each acceptance criterion or observable contract at risk, compare the actual path from entry to result with the paths exercised by existing tests. Request a test only if you can show why existing tests would pass despite a concrete failure, using their inputs and the values their assertions would compare. Do not request duplicate tests; assertions that freeze workflow names, full natural-language text, raw YAML structure, helpers, or internal implementation details; assertions already covered by loader, gate, or higher-level behavior tests; permanent migration-inventory assertions; or assertions without concrete regression-detection value.

Before deciding, assess coverage gaps and unnecessary checks in the changed tests separately. State both conclusions briefly. Even when no additions are needed, recommend consolidating checks that detect the same failure under the same conditions and removing checks that only pin noncontractual wording or internal implementation. Identify independent guarantees to retain. Leave unrelated tests alone.

{{include:instructions/testing-review-obligation-check}}
