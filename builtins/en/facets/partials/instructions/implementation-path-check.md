{{include:instructions/contract-path-analysis}}

Before changing an observable contract, enumerate every related path. Implement every path required to establish the invariant, retain connected established contracts, and do not edit paths governed by a different invariant or responsible source.

When changing how a value is resolved or passed based on a setting, option, or state, use the requirements and existing paths to identify the scope and timing of value selection.
Check which existing resolution paths must be preserved when the new setting does not apply, such as when it is omitted or removed or when a consumer is outside its scope.
Use the normal entry point to observe when the new setting applies and when the existing value is used. If an existing configured value can differ from its default, use that condition to verify that the value to preserve reaches the consumer.

After editing, search semantically for reconstruction under another name, direct literals, obsolete helpers, unmigrated consumers, and one-sided updates. Do not declare completion while a required path remains open.
