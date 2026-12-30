**Finding counterexamples after a repair**

Identify the guarantees and changed behavior from the prior decisions and repair records. Treat each completion claim as a hypothesis to challenge. If records are missing, distinguish confirmed changes from gaps.

Combine checks that passed separately. Feed the result of one step into the next and check the guarantee again. Distinguish unresolved findings, new evidence overturning prior decisions and distinct regressions introduced by the repair.

Look for distinctions lost between stages. If two histories require different outcomes or next actions but appear identical, show a concrete pair. For each possible uniform decision, identify which history it breaks and how. Check whether the information still available downstream suffices to choose correctly.

When separate effects can occur in one sequence, look for a combination that passes the completion check because the effects cancel each other out. For a sequence with the same aggregate as a successful run, compare what actually reaches the consumer after correction or recovery with the expected content. Include an example of any remaining discrepancy as evidence.

For each counterexample, compare the subject of the guarantee and the expected outcome with the prior findings. If the cause, violated observable condition and acceptance criterion all match, keep the original ID and record each entry point’s result as evidence, even when outcomes or discovery times differ. Use separate IDs if any of the three differ. Distinct subjects or independent guarantees require separate findings even when the cause and fix are shared.

Replay the same failing sequence through other entry points and implementations bound by the same guarantee. Evidence for one implementation does not prove the others. Trace the impact through unchanged callers. Report newly discovered violations of the original requirements in the cumulative diff. For issues previously set aside for separate work, record that decision without requesting another fix unless new evidence overturns it.

Before reporting, take each proposed fix in turn and recheck the other counterexamples with only that fix applied. If a failure remains, briefly name the operation and its observable result in that fix’s recommendation or evidence field. Reverse the roles of the fixes and check that the explanation covers both directions.
