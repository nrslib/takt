**Finding counterexamples after a repair**

Identify the guarantees and changed behavior from the prior decisions and repair records. Treat each completion claim as a hypothesis to challenge. If records are missing, distinguish confirmed changes from gaps.

Combine checks that passed separately. Feed the result of one step into the next and check the guarantee again. Distinguish unresolved findings, new evidence overturning prior decisions and distinct regressions introduced by the repair. Keep the original ID for the same issue.

Look for failures through other entry points or by reversing the order of operations. When multiple fixes are needed, briefly state in the existing fix or evidence fields which operation still fails and how after applying each fix in isolation. For each shared cause, list the operations and observable result for every failing condition in one finding. Trace the impact through unchanged callers. Report newly discovered violations of the original requirements in the cumulative diff. For issues previously set aside for separate work, record that decision without requesting another fix unless new evidence overturns it.
