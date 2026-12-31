Write a self-contained Quint model from the goal proposal's objective, acceptance criteria, compatibility policy, constraints, exclusions, and Gherkin. Preserve the agreed requirements. Use only the supplied proposal and do not access the repository. Respond with a single fenced Quint code block containing the source.

Define initialization and transitions so the relevant properties and scenarios can be checked.

Define fixed values with `pure val ids = Set(...)` and avoid `const`, which requires an external value. For an action with a typed parameter, include the return type as in `action revise(id: str): bool = …`. Write map types as `str -> int`.

{{verifierConstraints}}

{{#if comments}}
Comment the states, transitions, and invariants close to their definitions to explain how they correspond to the requirements.
{{/if}}
