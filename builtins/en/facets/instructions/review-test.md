Focus on reviewing **test quality**.

## Step-Specific Additional Procedure

1. Cross-reference the test plan / test scope reports in the Report Directory with the implemented tests
2. If an external contract exists and input locations (root body / query / path) are not verified, treat it as a coverage gap by default
3. For changes involving side effects or state transitions, check whether representative failure paths are tested, not just the happy path
4. For changes that standardize a contract through consolidation or abstraction, check that contract tests cover existing equivalent branches as well as the new shared path
5. For changes to config values, runtime-selected capabilities, backends, options, or permissions, verify that tests cover the original requirement's branch conditions such as unset, set, override, inherited, and non-inherited, not merely value presence
6. For changes where a non-execution entry displays, validates, or explains the same value, verify that tests check displayed values against the resolution input used during execution
7. Do not treat mock-substituted verification as proof that the real integration was verified
8. For prohibition, rejection, non-inheritance, unsupported targets, and isolation, exact-string absence alone is insufficient. Comparing full outputs while varying only the forbidden input does not establish whether state changed or external calls occurred. Require another check only for a concrete contract violation existing tests miss, such as disclosure or a forbidden side effect
9. For new configuration boundaries, check normalization inputs such as empty strings, whitespace-only strings, empty arrays, and case variants when relevant
10. Verify that E2E timeout, cleanup, and forced-termination handling follows existing same-kind test conventions
{{include:instructions/review-investigation-discipline}}
{{include:instructions/review-path-check}}
