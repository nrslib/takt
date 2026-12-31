## Compatibility in goal proposals

{{include:instructions/compatibility-decision}}

- While a decision is pending, do not create a proposal. Return null for `summary` and for `proposalAction` when present in the response format.
- In every new, batched or revised proposal, always record the agreement in `summary.compatibility`. Distinguish what to preserve from what must no longer be supported and include agreed migration conditions. Write “Not applicable” only for unrelated work. Treat missing information as unconfirmed.
