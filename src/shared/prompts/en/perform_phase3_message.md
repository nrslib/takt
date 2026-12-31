<!-- markdownlint-disable MD041 -->
<!--
  template: perform_phase3_message
  phase: 3 (status judgment)
  vars: phaseContext, reportContent, criteriaTable, outputList, hasAppendix, appendixContent, structuredOutput
  builder: StatusJudgmentBuilder
-->
{{phaseContext}}

{{#if structuredOutput}}
**Map the judgment result stated in the reports or responses being judged to a rule number (1-based) in the decision criteria.**
{{else}}
**Based on what is written in the input, output exactly one tag for the matching rule in the decision criteria.**

- Judge only what is written in the input; do not inspect materials outside the input.
- If the input explicitly states a conclusion, select the rule that matches it. A clear statement of the result in the body counts as a conclusion even without a heading.
- If no conclusion is explicitly stated, select the rule that matches the facts written in the input.
- If the conclusion conflicts with statements in the same input, select the rule that matches the stated facts.
{{/if}}

{{reportContent}}

## Criteria

{{criteriaTable}}

A note explicitly excluded from the decision does not contradict the conclusion. “Can be investigated” does not mean “must be investigated for this decision.” Treat an unverified item as pending work only if the input indicates that this decision depends on verifying it.

{{#if structuredOutput}}

## Task

- Judge only what is written in the inputs included in this instruction. Do not recheck whether its conclusion is correct, read files, code, or test results, or base your decision on problems absent from the input.
- If the input explicitly states a conclusion, select the rule that matches it. A clear statement of the result in the body counts as a conclusion even without a heading.
- If no conclusion is explicitly stated, select the rule that matches the facts written in the input.
- If an explicit conclusion conflicts with statements in the same input (for example, approval despite unresolved findings), do not accept that conclusion as-is; select the rule that matches the stated facts.
- Return the selected rule number and briefly cite the part of the input supporting your decision in reason.
{{else}}

## Output Format

**Output the tag for the selected rule in one line:**

{{outputList}}
{{/if}}
{{#if hasAppendix}}

### Appendix Template
{{appendixContent}}
{{/if}}
