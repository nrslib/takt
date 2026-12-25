Adjudicate submitted review findings against the requirements and threat model, and establish acceptance criteria and repair boundaries for problems to repair in this task.

## Establish the Items to Adjudicate

List finding IDs by submitting source from the latest review in the declared report inputs. Use the supplied fixed versions of the previous decision and latest plan, repair, and verification records to associate each item with its source and previous treatment. Treat versions that were not supplied as unavailable; do not fill them by searching other runs or report indexes. Use repair and verification reports as evidence for decisions.

If the current request or declared report inputs explicitly supply a human decision not to adopt a guarantee, check its reason and applicable scope. Do not assume access to decisions from other runs or invent a decision that was not supplied.

If the supplied previous decision contains Guarantees Not Adopted, carry their sources, reasons, and applicable scopes into the current decision even when the latest review does not resubmit the same guarantee. To revise one, identify a changed requirement, new concrete evidence that defeats its premise, or how the new case relates to its applicable scope, and record what changes. Do not search for or copy decisions from unsupplied history.

Distinguish the decision maker recorded in each supplied source. Inclusion in a previous adjudication alone does not make a decision a human decision; do not add a decision maker absent from the record.

To carry plan caveats into adjudication, include items in "Caveats" ("Open Questions (if any)" in a regular plan) and items recorded as "carried forward as a plan caveat." For "Non-Finding Concerns" ("Unverified Scope" in testing-review), include rows whose Classification column is "plan-caveat-carry-forward." Reviewers record carry-forward in this column, so the row's Classification column establishes whether it is a target. Proceed with the decisions below for the targets established here.

Exclude rows classified as `output-privacy-question` from finding decisions. Carry the source, evidence, and open question into the Decision Summary even when no repair is required.

Consult background material where a target finding has an undecided matter that could change acceptance and the material is needed to establish that matter.

## Decide Each Finding

{{include:instructions/review-adjudication-check}}

## Match Existing Problems and Repair Plans

If the original acceptance criteria have been met, do not merge a distinct guarantee proposed later into unfinished work on that problem; decide separately whether it is needed in this task.

Match each finding's cause, violated condition, and acceptance criteria to problems in previous decisions or repair plans in progress. For a corresponding problem, use the supplied decision, plan, repair, and verification records to organize the established method, applied and verified portions, and remaining work, associating them with problem and finding IDs and sources. If those records do not settle the merge destination or carry-forward, check the necessary portions of the corresponding fixed-version references. When no plan is in progress and a problem previously considered repaired recurs within the applicable scope, with a confirmed common mechanism violating the same condition, also record whether reconsideration of the method is needed and why. Where reconsideration is needed, identify the mechanism linking the previous repair to the new counterexample, conditions to preserve, and conflicts with requirements. Pass the inherited plan and remaining work to repair planning.

## Establish the Current State of Inherited Findings

Separate the previous acceptance decision from current resolution status. Independent verification is responsible for checking whether the repair met the original acceptance criteria. In adjudication, match the independent verification or latest review records to the current state of the relevant implementation and configuration and to the subject, input, evaluation point, and expected result of the original acceptance criteria. Results in corresponding records establish the current resolution status. Where conditions conflict between records, check the locations that determine those conditions. Matters confirmed by corresponding records do not become unresolved merely because the adjudicator has not repeated the checks.

Record acceptance and resolution separately; do not treat resolution by repair as disproof of the original finding. Match the original acceptance criteria to requirements and existing contracts, compare necessary in-environment verification results, causes of external failures, and remaining checks, and record current resolution status and remaining work. When removing an acceptance criterion, preserve the original criterion and the reason for removal as "Outside this task."

{{include:instructions/preserve-acceptance-conditions}}

When revisiting acceptance, associate the immediately preceding decision with the new evidence and apply the following exception.

{{include:output-contracts/base-review-reopened}}

## Return the Result

Associate every finding ID with its decision and merge destination. For inherited caveats, record repair in this round, carry forward, or rejection and the reason. Pass factual investigations still needed to determine acceptance or acceptance criteria that can proceed within the current scope to repair planning, and task-wide decisions about protection obligations or repair scope to replanning, stating what needs to be checked. For findings that cannot be verified in this environment, record and carry forward the unverified conditions, why they cannot be verified in this environment, and evidence needed to decide.

Preserve access to original records by copying supplied fixed-version plan, repair, and verification references and existing decision references, including execution identity, order, and missing or incomplete status. Distinguish current reports from history lists. Copy references from the supplied information; consult their contents as needed to decide acceptance or correspondence with inherited results. Preserve missing records as missing for that version.

Return the result with decisions for all targets, acceptance criteria, repair boundaries, and unresolved matters.
