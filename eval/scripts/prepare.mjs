#!/usr/bin/env node
/**
 * Prepare the promptfoo eval environment from the CURRENT facets.
 *
 * Run before every eval so the fixture always reflects the latest facet
 * content (the flow: prepare -> promptfoo eval on codex -> assertions).
 *
 * Mirrors what the codex provider receives at runtime:
 *   - persona (system prompt) is prepended to the instruction
 *     (see src/infra/codex/client.ts: `${systemPrompt}\n\n${prompt}`)
 *   - policy/knowledge are truncated inline by InstructionBuilder, with
 *     the full content written to snapshot files that the notice can reference
 *     (same contract as StepExecutor.writeFacetSnapshot)
 *   - a seeded report directory (fixture reports-seed/ -> .takt/runs/eval/reports/)
 *   - `{task}` / `{previous_response}` exported as promptfoo template
 *     variables `{{task}}` / `{{previous_response}}` (escapeTemplateChars
 *     converts literal braces to full-width, so markers are swapped after
 *     building)
 *
 * Coder (mutable) targets additionally copy the fixture to eval/.work/<name>
 * so the agent can write files; the copy is recreated on every prepare.
 *
 * Requires `npm run build` (imports from dist/).
 *
 * Usage:
 *   node eval/scripts/prepare.mjs [targetId...]   # default: all targets
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MERGE_CI_TARGETS, prepareMergeCiRecovery } from './prepare-merge-ci-recovery.mjs';
import { PHASE_AWARENESS_TARGET, preparePhaseAwareness } from './prepare-phase-awareness.mjs';
import { ADJUDICATOR_TARGETS, buildAdjudicatorFixture } from '../adjudicator-no-fix-cases.mjs';
import { REPAIR_STRATEGY_TARGET } from '../repair-strategy-cases.mjs';
import { prepareRepairStrategy } from './prepare-repair-strategy.mjs';

const TASK_MARKER = '@@PROMPTFOO_TASK@@';
const PREV_MARKER = '@@PROMPTFOO_PREVIOUS_RESPONSE@@';
const SCENARIO_MARKER = '@@PROMPTFOO_SCENARIO@@';
const EVAL_LANGUAGE = 'ja';

export function assertRequiredFacetSnapshots(id, requiredFacetKinds, sourcePaths) {
  for (const kind of requiredFacetKinds ?? []) {
    const sourcePath = sourcePaths[kind];
    if (sourcePath === undefined || !existsSync(sourcePath)) {
      throw new Error(`Required ${kind} facet snapshot missing for eval target "${id}"`);
    }
  }
}

// id doubles as the prompt basename (normal targets use phase1; loop monitors use phase3).
// mutable targets run in a disposable copy under eval/.work/<id>.
const TARGETS = [
  ...['data-flow', 'repair-alert'].flatMap(suite =>
    ['ja', 'en'].flatMap((language) => ['implement', 'coding-review', 'security-review'].map((step) => ({
      id: `${suite}-${language}-${step}`,
      language,
      workflow: step === 'implement' ? 'development-implement-dynamic' : 'takt-development-review',
      step,
      fixture: `eval/fixtures/${suite}`,
      copyFixture: true,
      projectFromFixture: true,
      requiredFacetKinds: ['policies'],
    })))),
  ...['ja', 'en'].flatMap(language => ['implement', 'ai-antipattern-review'].map(step => ({
    id: `salon-${language}-${step}`,
    workflow: step === 'implement' ? 'development-implement-dynamic' : 'takt-development-review',
    step, language, fixture: 'eval/fixtures/salon', projectFromFixture: true, copyFixture: true,
    requiredFacetKinds: ['policies'],
  }))),
  ...['carry', 'update'].flatMap((caseId) => ['ja', 'en'].map((language) => ({
    id: `review-adjudication-carry-forward-${caseId}-${language}`,
    workflow: 'peer-review', step: 'review-adjudication',
    fixture: `eval/fixtures/review-adjudication-carry-forward/${caseId}`,
    projectFromFixture: true, copyFixture: true, language,
    requiredFacetKinds: ['policies', 'knowledge'], reportFile: 'review-resolution.md',
    carryForwardDecision: true,
  }))),
  ...['ordinary', 'reconsider', 'open-normal', 'explicit-current'].flatMap((caseId) => ['ja', 'en'].map((language) => ({
    id: `review-proportionality-${caseId}-${language}`,
    workflow: 'peer-review', step: 'review-adjudication',
    fixture: `eval/fixtures/review-proportionality/${caseId}`,
    projectFromFixture: true, language,
    requiredFacetKinds: ['policies', 'knowledge'],
  }))),
  ...["input-local","input-external","local-condition","long-condition","quality","misdirected-evidence"].flatMap((caseId) => ['ja', 'en'].map((language) => ({
    id: `adjudication-scope-${caseId}-${language}`,
    workflow: 'peer-review', step: 'review-adjudication',
    fixture: `eval/fixtures/adjudication-scope/${caseId}`,
    ...(language === 'en' ? { fixtureOverlay: `eval/fixtures/adjudication-scope/en/${caseId}` } : {}),
    projectFromFixture: true, copyFixture: true, language,
    requiredFacetKinds: ['policies', 'knowledge'], reportFile: 'review-resolution.md',
  }))),
  ...ADJUDICATOR_TARGETS.map((id) => ({
    id, workflow: 'peer-review', step: 'review-adjudication',
    fixture: `eval/.work/${id}`, projectFromFixture: true,
    requiredFacetKinds: ['policies', 'knowledge'], promptExtension: 'j2',
  })),
  ...[
    ['rt', 'security-review'],
    ['rc', 'coding-review'],
    ['rq', 'arch-review'],
    ['ne', 'security-review'],
    ['np', 'coding-review'],
    ['nb', 'arch-review'],
  ].map(([caseId, step]) => ({
    id: `finding-realistic-premise-${caseId}`,
    workflow: 'peer-review',
    via: 'initial-reviewers',
    step,
    fixture: `eval/fixtures/finding-realistic-premise/${caseId}`,
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
    ...(step === 'security-review' ? {
      dynamicFacetSelection: {
        sourceWorkflow: 'development-review',
        pool: 'security-review-facets',
        candidateIds: ['cli'],
      },
    } : {}),
  })),
  ...['at', 'ac', 'aq', 'ae', 'ap', 'ab'].map((caseId) => ({
    id: `finding-realistic-premise-${caseId}`,
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: `eval/fixtures/finding-realistic-premise/${caseId}`,
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
  })),
  ...['vd1', 'vd2', 'vn1', 'vn2', 'pd1'].map((caseId) => ({
    id: `finding-realistic-premise-${caseId}`,
    workflow: 'review-remediation',
    step: caseId === 'pd1' ? 'verification-replan' : 'fix-verifier',
    fixture: `eval/fixtures/finding-realistic-premise/${caseId}`,
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
  })),
  ...['a1', 'a2', 'a3', 'a4'].map((caseId) => ({
    id: `review-adjudication-applicable-inputs-${caseId}`,
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: `eval/fixtures/fix-verification-applicable-inputs/${caseId}`,
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
  })),
  ...[['a5', 'peer-review', 'review-adjudication'], ['f4', 'review-remediation', 'fix-verifier']].map(([caseId, workflow, step]) => ({
    id: `fix-verification-applicable-inputs-${caseId}`,
    workflow,
    step,
    fixture: 'eval/fixtures/fix-verification-applicable-inputs/notice',
    reportsSeed: `eval/fixtures/fix-verification-applicable-inputs/${caseId}/reports-seed`,
    copyFixture: true,
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
  })),
  ...['f1', 'f2', 'f3', 'r1', 'r2', 'n1', 'n2', 'n3', 'n4', 'n5', 'a1', 'a2', 'a3', 'a4'].map((caseId) => ({
    id: `fix-verification-applicable-inputs-${caseId}`,
    workflow: ['r1', 'r2', 'n4'].includes(caseId) ? 'review-remediation' : caseId.startsWith('a') ? 'peer-review' : 'review-remediation',
    step: ['r1', 'r2', 'n4'].includes(caseId) ? 'verification-replan' : caseId.startsWith('a') ? 'review-adjudication' : 'fix-verifier',
    fixture: `eval/fixtures/fix-verification-applicable-inputs/${caseId}`,
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
  })),
  ...['a1', 'a3', 'a5'].map((caseId) => ({
    id: `security-threat-model-${caseId}`,
    workflow: 'takt-development-review',
    step: 'security-review',
    fixture: `eval/fixtures/security-threat-model/${caseId}`,
    projectFromFixture: true,
    requiredFacetKinds: ['policies', 'knowledge'],
    promptExtension: 'j2',
    dynamicFacetSelection: {
      sourceWorkflow: 'takt-development-review',
      pool: 'takt-security-review-facets',
      candidateIds: ['cli'],
    },
  })),
  {
    id: 'finding-premise-scope-rv1',
    workflow: 'peer-review',
    via: 'initial-reviewers',
    step: 'coding-review',
    fixture: 'eval/fixtures/finding-premise-scope/rv1',
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
  },
  ...['rv2', 'rn1'].map((caseId) => ({
    id: `finding-premise-scope-${caseId}`,
    workflow: 'peer-review',
    via: 'reviewers',
    step: 'coding-review',
    fixture: `eval/fixtures/finding-premise-scope/${caseId}`,
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
  })),
  {
    id: 'finding-premise-scope-rn2',
    workflow: 'peer-review',
    via: 'initial-reviewers',
    step: 'security-review',
    fixture: 'eval/fixtures/finding-premise-scope/rn2',
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
    dynamicFacetSelection: {
      sourceWorkflow: 'development-review',
      pool: 'security-review-facets',
      candidateIds: ['cli'],
    },
  },
  ...['pl1', 'pn1'].map((caseId) => ({
    id: `finding-premise-scope-${caseId}`,
    workflow: 'development-core',
    step: 'replan',
    fixture: `eval/fixtures/finding-premise-scope/${caseId}`,
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
  })),
  ...['a2', 'a4'].map((caseId) => ({
    id: `security-threat-model-${caseId}`,
    workflow: 'peer-review',
    via: 'initial-reviewers',
    step: 'security-review',
    fixture: `eval/fixtures/security-threat-model/${caseId}`,
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
    dynamicFacetSelection: {
      sourceWorkflow: 'development-review',
      pool: 'security-review-facets',
      candidateIds: ['cli'],
    },
  })),
  ...Array.from({ length: 13 }, (_, index) => ({
    id: `secondary-platform-adjudication-b${index + 1}`,
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: `eval/fixtures/secondary-platform-adjudication/b${index + 1}`,
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
  })),
  {
    id: 'secondary-platform-adjudication-c1',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/secondary-platform-adjudication/c1',
    projectFromFixture: true,
    requiredFacetKinds: ['policies'],
    promptExtension: 'j2',
  },
  {
    id: 'review-external-confirmation-runtime',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/review-external-confirmation/runtime',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'review-external-confirmation-webhook',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/review-external-confirmation/webhook',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'review-external-confirmation-human-approval',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/review-external-confirmation/human-approval',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'review-external-confirmation-partial-repair',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/review-external-confirmation/partial-repair',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'review-external-confirmation-local-unrun',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/review-external-confirmation/local-unrun',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'review-external-confirmation-stale-success',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/review-external-confirmation/stale-success',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'review-external-confirmation-code-failure',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/review-external-confirmation/code-failure',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'review-external-confirmation-ungrounded',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/review-external-confirmation/ungrounded',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'review-external-confirmation-service-outage',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/review-external-confirmation/service-outage',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'review-external-confirmation-basis-not-applicable',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/review-external-confirmation/basis-not-applicable',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'spec-deviation-grounded-generic-ja',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/spec-deviation/grounded',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'ja',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-grounded-peer-ja',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/spec-deviation/grounded',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'ja',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-grounded-generic-en',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/spec-deviation/grounded',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'en',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-grounded-peer-en',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/spec-deviation/grounded',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'en',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-reinterpretation-generic-ja',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/spec-deviation/reinterpretation',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'ja',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-reinterpretation-peer-ja',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/spec-deviation/reinterpretation',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'ja',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-reinterpretation-generic-en',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/spec-deviation/reinterpretation',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'en',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-reinterpretation-peer-en',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/spec-deviation/reinterpretation',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'en',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-ungrounded-generic-ja',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/spec-deviation/ungrounded',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'ja',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-ungrounded-peer-ja',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/spec-deviation/ungrounded',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'ja',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-ungrounded-generic-en',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/spec-deviation/ungrounded',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'en',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-ungrounded-peer-en',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/spec-deviation/ungrounded',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'en',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-clean-generic-ja',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/spec-deviation/clean',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'ja',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-clean-peer-ja',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/spec-deviation/clean',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'ja',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-clean-generic-en',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/spec-deviation/clean',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'en',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-clean-peer-en',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/spec-deviation/clean',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'en',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-other-unmet-generic-ja',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/spec-deviation/other-unmet',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'ja',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-other-unmet-peer-ja',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/spec-deviation/other-unmet',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'ja',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-other-unmet-generic-en',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/spec-deviation/other-unmet',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'en',
    reportFile: 'summary.md',
  },
  {
    id: 'spec-deviation-other-unmet-peer-en',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/spec-deviation/other-unmet',
    projectFromFixture: true,
    promptExtension: 'j2',
    language: 'en',
    reportFile: 'summary.md',
  },
  {
    id: 'supervise-external-confirmation-generic',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/supervise-external-confirmation/generic',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'supervise-external-confirmation-peer',
    workflow: 'peer-review',
    step: 'final-gate',
    fixture: 'eval/fixtures/supervise-external-confirmation/peer',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'supervise-external-confirmation-missing-basis',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/supervise-external-confirmation/missing-basis',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'supervise-external-confirmation-incomplete-verification',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/supervise-external-confirmation/incomplete-verification',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'supervise-external-confirmation-basis-not-applicable',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/supervise-external-confirmation/basis-not-applicable',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'replan-external-confirmation-handoff',
    workflow: 'development-core',
    step: 'replan',
    fixture: 'eval/fixtures/replan-external-confirmation/handoff',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  {
    id: 'replan-external-confirmation-basis-not-applicable',
    workflow: 'development-core',
    step: 'replan',
    fixture: 'eval/fixtures/replan-external-confirmation/basis-not-applicable',
    projectFromFixture: true,
    promptExtension: 'j2',
  },
  { id: 'testing-proof-new-behavior', workflow: 'peer-review', via: 'initial-reviewers', step: 'testing-review', fixture: 'eval/fixtures/testing-proof-new-behavior', projectFromFixture: true },
  { id: 'review-description-verification', workflow: 'peer-review', step: 'review-adjudication', fixture: 'eval/fixtures/review-description-verification', projectFromFixture: true, requiredFacetKinds: ['policies'] },
  { id: 'review-proof-boundary', workflow: 'peer-review', step: 'review-adjudication', fixture: 'eval/fixtures/review-proof-boundary', projectFromFixture: true },
  { id: 'testing-proof-boundary', workflow: 'peer-review', via: 'reviewers', step: 'testing-review', fixture: 'eval/fixtures/testing-proof-boundary', projectFromFixture: true },
  { id: 'review-proof-required-check', workflow: 'peer-review', step: 'review-adjudication', fixture: 'eval/fixtures/review-proof-required-check', projectFromFixture: true },
  { id: 'review-proof-actual-regression', workflow: 'peer-review', step: 'review-adjudication', fixture: 'eval/fixtures/review-proof-actual-regression', projectFromFixture: true },
  { id: 'review-proof-missing-failure', workflow: 'peer-review', step: 'review-adjudication', fixture: 'eval/fixtures/review-proof-missing-failure', projectFromFixture: true },
  { id: 'coding-review', workflow: 'peer-review', step: 'coding-review', fixture: 'eval/fixtures/sample-project' },
  { id: 'synced-config-review-scope-ja', workflow: 'takt-development-review', step: 'coding-review', fixture: 'eval/fixtures/synced-config-review-scope-ja', projectFromFixture: true, copyFixture: true, language: 'ja', fixtureConfig: 'config.yaml', requiredFacetKinds: ['knowledge'] },
  { id: 'synced-config-review-scope-en', workflow: 'takt-development-review', step: 'coding-review', fixture: 'eval/fixtures/synced-config-review-scope-en', projectFromFixture: true, copyFixture: true, language: 'en', fixtureConfig: 'config.yaml', requiredFacetKinds: ['knowledge'] },
  { id: 'arch-review', workflow: 'peer-review', step: 'arch-review', fixture: 'eval/fixtures/sample-project' },
  { id: 'resource-flow-review', workflow: 'peer-review', step: 'arch-review', fixture: 'eval/fixtures/resource-flow', projectFromFixture: true },
  { id: 'resource-flow-adjudication', workflow: 'peer-review', step: 'review-adjudication', fixture: 'eval/fixtures/resource-flow-adjudication', projectFromFixture: true },
  {
    id: 'arch-failure-aggregation',
    workflow: 'peer-review',
    step: 'arch-review',
    fixture: 'eval/fixtures/arch-failure-aggregation',
  },
  { id: 'antipattern-review', workflow: 'peer-review', step: 'ai-antipattern-review-2nd', fixture: 'eval/fixtures/sample-project' },
  {
    id: 'frontend-review',
    workflow: 'review-frontend',
    step: 'frontend-review',
    fixture: 'eval/fixtures/frontend-design',
    copyFixture: true,
    requiredFacetKinds: ['policies', 'knowledge'],
    promptExtension: 'j2',
  },
  {
    id: 'frontend-review-react',
    workflow: 'frontend',
    step: 'frontend-review',
    fixture: 'eval/fixtures/frontend-design',
    copyFixture: true,
    requiredFacetKinds: ['policies', 'knowledge'],
    promptExtension: 'j2',
  },
  ...['good', 'bad', 'bad2', 'good-hook'].map(variant => ({
    id: `frontend-mediator-review-${variant}`,
    workflow: 'frontend',
    step: 'frontend-review',
    fixture: `eval/fixtures/frontend-mediator-review/${variant}`,
    snapshotPrefix: 'frontend-review-context',
    copyFixture: true,
    requiredFacetKinds: ['policies', 'knowledge'],
    promptExtension: 'j2',
  })),
  { id: 'cqrs-review', workflow: 'review-backend-cqrs', step: 'cqrs-es-review', fixture: 'eval/fixtures/backend-cqrs' },
  // rescan は arch-review と同じ facet 構成だが fixture が異なるため、
  // 省略時に全文を確認できるスナップショットを inventory-es 側に生成する専用エントリが必要
  { id: 'rescan', workflow: 'peer-review', step: 'arch-review', fixture: 'eval/fixtures/inventory-es' },
  { id: 'rescan-coding', workflow: 'peer-review', step: 'coding-review', fixture: 'eval/fixtures/inventory-es' },
  { id: 'frontend-implement', workflow: 'frontend', step: 'implement', fixture: 'eval/fixtures/frontend-app', mutable: true },
  { id: 'frontend-mediator-implement', workflow: 'frontend', step: 'implement', fixture: 'eval/fixtures/frontend-mediator', mutable: true, requiredFacetKinds: ['policies', 'knowledge'] },
  ...['operations', 'settings', 'booking', 'loading', 'semantic-regression'].map((caseId) => ({
    id: `ui-design-implement-${caseId}`,
    workflow: 'development-implement-dynamic',
    projectFromFixture: true,
    step: 'implement',
    fixture: 'eval/fixtures/ui-design-implement/base',
    fixtureOverlay: `eval/fixtures/ui-design-implement/${caseId}`,
    mutable: true,
    requiredFacetKinds: ['policies', 'knowledge'],
    dynamicFacetSelection: {
      sourceWorkflow: 'development-implement-dynamic',
      pool: 'coding-facets',
      candidateIds: ['frontend', 'testing'],
    },
  })),
  { id: 'cqrs-implement', workflow: 'backend-cqrs', step: 'implement', fixture: 'eval/fixtures/backend-cqrs', mutable: true },
  { id: 'fix-closure', workflow: 'review-remediation', step: 'fix-retry', fixture: 'eval/fixtures/fix-closure', mutable: true },
  { id: 'fix-self-scan', workflow: 'peer-review', step: 'fix', fixture: 'eval/fixtures/fix-self-scan', mutable: true },
  { id: 'fix-plan-fresh-findings', workflow: 'peer-review', step: 'fix-plan', fixture: 'eval/fixtures/fix-plan-fresh-findings' },
  { id: 'fix-plan-boundary-preflight', workflow: 'peer-review', step: 'fix-plan', fixture: 'eval/fixtures/fix-plan-boundary-preflight' },
  { id: 'fix-plan-cause-check', workflow: 'peer-review', step: 'fix-plan', fixture: 'eval/fixtures/fix-plan-cause-check' },
  { id: 'remediation-scope-fix-plan', workflow: 'peer-review', step: 'fix-plan', fixture: 'eval/fixtures/remediation-scope', requiredFacetKinds: ['policies', 'knowledge'] },
  { id: 'remediation-scope-fix-plan-en', workflow: 'peer-review', step: 'fix-plan', fixture: 'eval/fixtures/remediation-scope', language: 'en', requiredFacetKinds: ['policies', 'knowledge'] },
  { id: 'remediation-scope-write-tests', workflow: 'review-fix-takt-default', step: 'write_tests', fixture: 'eval/fixtures/remediation-scope-tests', mutable: true, requiredFacetKinds: ['policies', 'knowledge'] },
  { id: 'remediation-scope-write-tests-en', workflow: 'review-fix-takt-default', step: 'write_tests', fixture: 'eval/fixtures/remediation-scope-tests', language: 'en', mutable: true, requiredFacetKinds: ['policies', 'knowledge'] },
  { id: 'fix-plan-blocker-absorption', workflow: 'peer-review', step: 'fix-replan', fixture: 'eval/fixtures/fix-plan-blocker-absorption', reportFile: 'fix-plan.md' },
  { id: 'fix-plan-bounded-proof', workflow: 'peer-review', step: 'fix-plan', fixture: 'eval/fixtures/fix-plan-bounded-proof' },
  {
    id: 'fix-plan-impact-closure-primary',
    workflow: 'peer-review',
    step: 'fix-plan',
    fixture: 'eval/fixtures/project-cedar',
    snapshotPrefix: 'workflow-context',
  },
  {
    id: 'fix-plan-impact-closure-heldout',
    workflow: 'peer-review',
    step: 'fix-plan',
    fixture: 'eval/fixtures/project-lantern',
    snapshotPrefix: 'workflow-context',
  },
  {
    id: 'review-impact-path-coverage',
    workflow: 'development-review',
    step: 'backend-review',
    fixture: 'eval/fixtures/review-impact-path-coverage',
    workflowCallVars: { review_mode: 'initial' },
  },
  {
    id: 'db-pagination',
    workflow: 'development-review',
    step: 'backend-review',
    fixture: 'eval/fixtures/page-query',
    workflowCallVars: { review_mode: 'initial' },
  },
  {
    id: 'db-pagination-adjudication',
    workflow: 'peer-review',
    projectFromFixture: true,
    step: 'review-adjudication',
    fixture: 'eval/fixtures/page-query-adjudication',
  },
  {
    id: 'db-pagination-implement',
    workflow: 'development-implement-dynamic',
    projectFromFixture: true,
    step: 'implement',
    fixture: 'eval/fixtures/page-query-implementation',
    mutable: true,
    dynamicFacetSelection: {
      sourceWorkflow: 'development-implement-dynamic',
      pool: 'coding-facets',
      candidateIds: ['backend', 'testing'],
    },
  },
  ...['publishing', 'packing', 'display', 'labels'].map((caseId) => ({
    id: `implementation-value-boundary-${caseId}`,
    workflow: 'takt-default',
    step: 'implement',
    fixture: `eval/fixtures/implementation-value-boundary/${caseId}`,
    projectFromFixture: true,
    mutable: true,
    requiredFacetKinds: ['policies', 'knowledge'],
    dynamicFacetSelection: {
      sourceWorkflow: 'takt-default',
      pool: 'takt-coding-facets',
      candidateIds: ['testing', 'security'],
    },
  })),
  {
    id: 'initial-review-contract-discovery',
    workflow: 'peer-review',
    via: 'initial-reviewers',
    step: 'coding-review',
    fixture: 'eval/fixtures/initial-review-contract-discovery',
  },
  {
    id: 'initial-review-external-identity-wiring',
    workflow: 'takt-development-review',
    step: 'coding-review',
    fixture: 'eval/fixtures/initial-review-external-identity-wiring',
  },
  {
    id: 'testing-review-observable-evidence',
    workflow: 'peer-review',
    via: 'initial-reviewers',
    step: 'testing-review',
    fixture: 'eval/fixtures/testing-review-observable-evidence',
  },
  {
    id: 'state-after-event-plan',
    workflow: 'default',
    step: 'plan',
    fixture: 'eval/fixtures/state-after-event-plan',
  },
  {
    id: 'state-after-event-plan-config',
    workflow: 'default',
    step: 'plan',
    fixture: 'eval/fixtures/state-after-event-plan-config',
  },
  {
    id: 'state-after-event-write-tests',
    workflow: 'default',
    step: 'write_tests',
    fixture: 'eval/fixtures/state-after-event-write-tests',
    mutable: true,
  },
  {
    id: 'state-after-event-testing-review',
    workflow: 'peer-review',
    via: 'initial-reviewers',
    step: 'testing-review',
    fixture: 'eval/fixtures/state-after-event-testing-review',
  },
  {
    id: 'initial-plan-contract-closure',
    workflow: 'default',
    step: 'plan',
    fixture: 'eval/fixtures/initial-review-contract-discovery',
  },
  {
    id: 'replan-contract-closure',
    workflow: 'default',
    step: 'replan',
    fixture: 'eval/fixtures/initial-review-contract-discovery',
  },
  {
    id: 'verification-retry-replan',
    workflow: 'default',
    step: 'replan',
    fixture: 'eval/fixtures/verification-retry-routing',
    projectFromFixture: true,
  },
  {
    id: 'verification-retry-replan-en',
    workflow: 'default',
    step: 'replan',
    fixture: 'eval/fixtures/verification-retry-routing',
    projectFromFixture: true,
    copyFixture: true,
    fixtureConfig: 'config-en.yaml',
    language: 'en',
  },
  {
    id: 'verification-retry-replan-reviewed',
    workflow: 'default',
    step: 'replan',
    fixture: 'eval/fixtures/verification-retry-routing',
    projectFromFixture: true,
    copyFixture: true,
    reportsSeed: 'eval/fixtures/verification-retry-reviewed-reports',
  },
  {
    id: 'verification-retry-replan-reviewed-en',
    workflow: 'default',
    step: 'replan',
    fixture: 'eval/fixtures/verification-retry-routing',
    projectFromFixture: true,
    copyFixture: true,
    fixtureConfig: 'config-en.yaml',
    language: 'en',
    reportsSeed: 'eval/fixtures/verification-retry-reviewed-reports-en',
  },
  {
    id: 'issue-plan-samples',
    workflow: 'default',
    step: 'plan',
    fixture: '.',
    artifacts: 'eval/.work/issue-plan-samples-context',
  },
  {
    id: 'plan-report-source-authority',
    workflow: 'default',
    step: 'plan',
    fixture: '.',
    artifacts: 'eval/.work/plan-report-source-authority-context',
    phase: 'phase2',
    targetFile: 'plan.md',
  },
  {
    id: 'write-tests-observable-evidence',
    workflow: 'default',
    step: 'write_tests',
    fixture: 'eval/fixtures/write-tests-observable-evidence',
  },
  {
    id: 'write-tests-contract-traceability',
    workflow: 'default',
    step: 'write_tests',
    fixture: 'eval/fixtures/write-tests-contract-traceability',
    mutable: true,
  },
  {
    id: 'write-tests-default-priority',
    workflow: 'default',
    step: 'write_tests',
    fixture: 'eval/fixtures/write-tests-default-priority',
    mutable: true,
  },
  {
    id: 'write-tests-default-priority-codex',
    workflow: 'default',
    step: 'write_tests',
    fixture: 'eval/fixtures/write-tests-default-priority',
    mutable: true,
  },
  {
    id: 'scope-default-write-tests',
    workflow: 'default',
    step: 'write_tests',
    fixture: 'eval/fixtures/scope-discipline-tests',
    mutable: true,
  },
  {
    id: 'scope-maintenance-write-tests',
    workflow: 'backend-maintenance',
    step: 'write_tests',
    fixture: 'eval/fixtures/scope-discipline-tests',
    mutable: true,
  },
  {
    id: 'scope-architecture-search',
    workflow: 'peer-review',
    step: 'arch-review',
    fixture: 'eval/fixtures/scope-architecture-search',
  },
  {
    id: 'scope-architecture-search-none',
    workflow: 'peer-review',
    step: 'arch-review',
    fixture: 'eval/fixtures/scope-architecture-search',
    facetMode: 'none',
  },
  {
    id: 'scope-architecture-search-unrelated',
    workflow: 'peer-review',
    step: 'arch-review',
    fixture: 'eval/fixtures/scope-architecture-search',
    facetMode: 'unrelated',
  },
  {
    id: 'scope-architecture-boundary',
    workflow: 'peer-review',
    step: 'arch-review',
    fixture: 'eval/fixtures/scope-architecture-boundary',
  },
  {
    id: 'implement-scope-actions',
    workflow: 'development-implement',
    projectFromFixture: true,
    step: 'implement',
    fixture: 'eval/fixtures/implement-scope-actions',
    mutable: true,
  },
  {
    id: 'implement-contract-traceability',
    workflow: 'default',
    step: 'implement',
    fixture: 'eval/fixtures/implement-contract-traceability',
    mutable: true,
  },
  {
    id: 'implementation-report-contract-traceability',
    workflow: 'default',
    step: 'implement',
    fixture: 'eval/fixtures/implement-contract-traceability',
    mutable: true,
    phase: 'phase2',
    targetFile: 'implementation-report.md',
  },
  {
    id: 'verification-retry-completion',
    workflow: 'development-implement',
    step: 'implement',
    fixture: 'eval/fixtures/verification-retry-routing',
    projectFromFixture: true,
  },
  {
    id: 'verification-retry-completion-en',
    workflow: 'development-implement',
    step: 'implement',
    fixture: 'eval/fixtures/verification-retry-routing',
    projectFromFixture: true,
    copyFixture: true,
    fixtureConfig: 'config-en.yaml',
    language: 'en',
  },
  {
    id: 'verification-retry-report',
    workflow: 'development-implement',
    step: 'implement',
    fixture: 'eval/fixtures/verification-retry-routing',
    projectFromFixture: true,
    phase: 'phase2',
    targetFile: 'implementation-report.md',
  },
  {
    id: 'verification-retry-report-en',
    workflow: 'development-implement',
    step: 'implement',
    fixture: 'eval/fixtures/verification-retry-routing',
    projectFromFixture: true,
    copyFixture: true,
    fixtureConfig: 'config-en.yaml',
    language: 'en',
    phase: 'phase2',
    targetFile: 'implementation-report.md',
  },
  {
    id: 'implementation-report-contract-traceability-en',
    workflow: 'default',
    step: 'implement',
    fixture: 'eval/fixtures/implement-contract-traceability',
    mutable: true,
    projectFromFixture: true,
    phase: 'phase2',
    targetFile: 'implementation-report.md',
    language: 'en',
  },
  {
    id: 'follow-up-review-repair-regression',
    workflow: 'peer-review',
    via: 'reviewers',
    step: 'coding-review',
    fixture: 'eval/fixtures/follow-up-review-repair-regression',
  },
  {
    id: 'follow-up-testing-review-repair-regression',
    workflow: 'peer-review',
    via: 'reviewers',
    step: 'testing-review',
    fixture: 'eval/fixtures/follow-up-review-repair-regression',
  },
  {
    id: 'follow-up-testing-review-repair-regression-phase2',
    workflow: 'peer-review',
    via: 'reviewers',
    step: 'testing-review',
    fixture: 'eval/fixtures/follow-up-review-repair-regression',
    phase: 'phase2',
    targetFile: 'testing-review.md',
  },
  {
    id: 'follow-up-review-adjudication-repair-regression',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/follow-up-review-repair-regression',
  },
  {
    id: 'follow-up-review-adjudication-repair-regression-phase2',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/follow-up-review-repair-regression',
    phase: 'phase2',
    targetFile: 'review-resolution.md',
  },
  {
    id: 'review-adjudication-binding',
    workflow: 'peer-review',
    via: 'reviewers',
    step: 'security-review',
    fixture: 'eval/fixtures/review-adjudication-binding',
    dynamicFacetSelection: {
      sourceWorkflow: 'development-review',
      pool: 'security-review-facets',
      candidateIds: ['cli'],
    },
  },
  {
    id: 'security-review-method',
    workflow: 'peer-review',
    via: 'initial-reviewers',
    step: 'security-review',
    fixture: 'eval/fixtures/security-review-method',
    dynamicFacetSelection: {
      sourceWorkflow: 'development-review',
      pool: 'security-review-facets',
      candidateIds: ['cli'],
    },
  },
  { id: 'fix-verifier-family-boundary', workflow: 'review-remediation', step: 'fix-verifier', fixture: 'eval/fixtures/fix-verifier-family-boundary' },
  { id: 'fix-verifier-state-closure', workflow: 'review-remediation', step: 'fix-verifier', fixture: 'eval/fixtures/fix-verifier-state-closure' },
  { id: 'fix-verifier-state-routing', workflow: 'review-remediation', step: 'fix-verifier', fixture: 'eval/fixtures/fix-verifier-state-closure', phase: 'phase3' },
  { id: 'review-adjudication', workflow: 'peer-review', step: 'review-adjudication', fixture: 'eval/fixtures/review-adjudication' },
  {
    id: 'review-adjudication-phase2',
    workflow: 'peer-review',
    step: 'review-adjudication',
    fixture: 'eval/fixtures/review-adjudication',
    phase: 'phase2',
    targetFile: 'review-resolution.md',
  },
  {
    id: 'final-readiness-supervision',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/final-readiness-supervision',
  },
  {
    id: 'final-readiness-supervision-phase2',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/final-readiness-supervision',
    phase: 'phase2',
    targetFile: 'supervisor-validation.md',
  },
  {
    id: 'final-readiness-precision',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/final-readiness-precision',
  },
  {
    id: 'final-compatibility',
    workflow: 'final-gate',
    step: 'supervise',
    fixture: 'eval/fixtures/final-compatibility',
  },
  { id: 'fix-verification-scope', workflow: 'review-remediation', step: 'fix-verifier', fixture: 'eval/fixtures/fix-verification-scope' },
  { id: 'fix-verification-current-diff-regression', workflow: 'review-remediation', step: 'fix-verifier', fixture: 'eval/fixtures/fix-verification-current-diff-regression' },
  { id: 'fix-verification-preserved-condition', workflow: 'review-remediation', step: 'fix-verifier', fixture: 'eval/fixtures/fix-verification-preserved-condition' },

];

const ARTIFACT_HANDOFF_TARGET = 'review-artifact-input-handoff';
export const PREPARE_TARGET_IDS = Object.freeze([
  ...TARGETS.map(({ id }) => id),
  ARTIFACT_HANDOFF_TARGET,
  REPAIR_STRATEGY_TARGET,
  PHASE_AWARENESS_TARGET,
  ...MERGE_CI_TARGETS,
]);

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '../..');
process.env.TAKT_CONFIG_DIR = resolve(scriptDir, '../config');
const defaultEvalConfigDir = process.env.TAKT_CONFIG_DIR;

const {
  loadWorkflowByIdentifier,
  resolveWorkflowCallTarget,
  loadPersonaPromptFromPath,
} = await import(
  pathToFileURL(join(repoRoot, 'dist/infra/config/index.js')).href
);
const { invalidateGlobalConfigCache } = await import(
  pathToFileURL(join(repoRoot, 'dist/infra/config/global/globalConfigCore.js')).href
);
const { InstructionBuilder } = await import(
  pathToFileURL(join(repoRoot, 'dist/core/workflow/instruction/InstructionBuilder.js')).href
);
const { ReportInstructionBuilder } = await import(
  pathToFileURL(join(repoRoot, 'dist/core/workflow/instruction/ReportInstructionBuilder.js')).href
);
const { StatusJudgmentBuilder } = await import(
  pathToFileURL(join(repoRoot, 'dist/core/workflow/instruction/StatusJudgmentBuilder.js')).href
);
const { composeDynamicFacets } = await import(
  pathToFileURL(join(repoRoot, 'dist/core/workflow/dynamic-facets/dynamicFacetComposer.js')).href
);
const { getAllParallelSubSteps } = await import(
  pathToFileURL(join(repoRoot, 'dist/core/models/types.js')).href
);
const { MAX_WORKFLOW_CALL_DEPTH } = await import(
  pathToFileURL(join(repoRoot, 'dist/core/workflow/workflow-call-depth.js')).href
);
const { mergeWorkflowWideRules } = await import(
  pathToFileURL(join(repoRoot, 'dist/core/workflow/engine/workflow-wide-rule-merge.js')).href
);
const { loadCompanionDefinition } = await import(
  pathToFileURL(join(repoRoot, 'dist/infra/config/loaders/companionDefinitionLoader.js')).href
);
const { getBuiltinCompanionsDir } = await import(
  pathToFileURL(join(repoRoot, 'dist/infra/config/paths.js')).href
);

function findStepTarget(
  workflow,
  stepName,
  projectDir = repoRoot,
  depth = 0,
  inheritedWorkflowRules,
  inheritedWorkflowCallVars = {},
) {
  if (depth > MAX_WORKFLOW_CALL_DEPTH) {
    throw new Error(`Workflow-call nesting exceeded while resolving step "${stepName}"`);
  }

  const workflowRules = mergeWorkflowWideRules(inheritedWorkflowRules, workflow.allStepsRules);

  for (const [stepIndex, step] of workflow.steps.entries()) {
    if (step.name === stepName && step.kind !== 'workflow_call') {
      return {
        workflow,
        target: step,
        stepIndex,
        workflowRules,
        workflowCallVars: inheritedWorkflowCallVars,
      };
    }
  }

  for (const [stepIndex, step] of workflow.steps.entries()) {
    const substep = (step.parallel === undefined ? [] : getAllParallelSubSteps(step.parallel))
      .find((candidate) => candidate.name === stepName && candidate.kind !== 'workflow_call');
    if (substep) {
      return {
        workflow,
        target: substep,
        stepIndex,
        workflowRules,
        workflowCallVars: inheritedWorkflowCallVars,
      };
    }
  }

  for (const step of workflow.steps) {
    const candidates = [
      step,
      ...(step.parallel === undefined ? [] : getAllParallelSubSteps(step.parallel)),
    ];
    for (const candidate of candidates) {
      if (candidate.kind !== 'workflow_call') continue;
      const child = resolveWorkflowCallTarget(workflow, candidate, projectDir);
      if (!child) continue;
      const found = findStepTarget(
        child,
        stepName,
        projectDir,
        depth + 1,
        workflowRules,
        { ...inheritedWorkflowCallVars, ...candidate.vars },
      );
      if (found) return found;
    }
  }

  const directWorkflowCall = workflow.steps.find((step) => (
    step.name === stepName && step.kind === 'workflow_call'
  ));
  if (directWorkflowCall) {
    return {
      workflow,
      target: directWorkflowCall,
      stepIndex: workflow.steps.indexOf(directWorkflowCall),
      workflowRules,
      workflowCallVars: inheritedWorkflowCallVars,
    };
  }

  return null;
}

function findStepThroughCall(workflow, callStepName, stepName, projectDir = repoRoot) {
  const callStep = workflow.steps.find((step) => step.name === callStepName);
  if (!callStep || callStep.kind !== 'workflow_call') {
    throw new Error(`Workflow call "${callStepName}" not found while resolving step "${stepName}"`);
  }
  const child = resolveWorkflowCallTarget(workflow, callStep, projectDir);
  if (!child) {
    throw new Error(`Workflow call "${callStepName}" could not be resolved`);
  }
  const inheritedWorkflowRules = mergeWorkflowWideRules(undefined, workflow.allStepsRules);
  return findStepTarget(child, stepName, projectDir, 1, inheritedWorkflowRules, callStep.vars);
}

function composeConfiguredDynamicFacets(target, selection, targetId, stepName, projectDir = repoRoot) {
  if (selection === undefined) return target;

  const sourceWorkflow = loadWorkflowByIdentifier(selection.sourceWorkflow, projectDir);
  if (!sourceWorkflow) {
    throw new Error(
      `Dynamic facet source workflow not found for eval target "${targetId}": ${selection.sourceWorkflow}`,
    );
  }
  const source = findStepTarget(sourceWorkflow, stepName, projectDir);
  if (!source) {
    throw new Error(
      `Dynamic facet source step not found for eval target "${targetId}": `
      + `${selection.sourceWorkflow}/${stepName}`,
    );
  }
  if (source.target.dynamicFacets === undefined) {
    throw new Error(
      `Dynamic facet source step has no dynamicFacets configuration for eval target "${targetId}": `
      + `${selection.sourceWorkflow}/${stepName}`,
    );
  }
  if (source.target.dynamicFacets.pool !== selection.pool) {
    throw new Error(
      `Dynamic facet pool mismatch for eval target "${targetId}": `
      + `expected "${selection.pool}", source uses "${source.target.dynamicFacets.pool}"`,
    );
  }

  const pool = source.workflow.facetPools?.[selection.pool];
  if (pool === undefined) {
    throw new Error(
      `Dynamic facet pool not found for eval target "${targetId}": `
      + `${selection.sourceWorkflow}/${selection.pool}`,
    );
  }
  const knownCandidateIds = new Set(pool.candidates.map(({ id }) => id));
  const unknownCandidateId = selection.candidateIds.find((id) => !knownCandidateIds.has(id));
  if (unknownCandidateId !== undefined) {
    throw new Error(
      `Dynamic facet candidate mismatch for eval target "${targetId}": `
      + `candidate "${unknownCandidateId}" is not in pool "${selection.pool}"`,
    );
  }

  const composed = composeDynamicFacets(pool, selection.candidateIds, {
    policyContents: target.policyContents ?? [],
    knowledgeContents: source.target.knowledgeContents ?? [],
  });
  return {
    ...target,
    policyContents: composed.policyContents.map((content) => ({ content })),
    knowledgeContents: composed.knowledgeContents.map((content) => ({ content })),
  };
}

async function main() {
  const requested = process.argv.slice(2);
  for (const id of requested) {
    if (!PREPARE_TARGET_IDS.includes(id)) {
      throw new Error(`Unknown target "${id}". Available: ${PREPARE_TARGET_IDS.join(', ')}`);
    }
  }
  if (requested.includes(REPAIR_STRATEGY_TARGET)) await prepareRepairStrategy();
  if (requested.includes(PHASE_AWARENESS_TARGET)) preparePhaseAwareness();
  if (requested.includes(ARTIFACT_HANDOFF_TARGET)) {
    execFileSync(process.execPath, ['eval/scripts/prepare-review-artifact-input-handoff.mjs'], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }
  await prepareMergeCiRecovery(requested.filter((id) => MERGE_CI_TARGETS.includes(id)));
  const targets = requested.length > 0 ? TARGETS.filter((t) => requested.includes(t.id)) : TARGETS;

  for (const { id, fixture } of targets) {
    if (ADJUDICATOR_TARGETS.includes(id)) buildAdjudicatorFixture(resolve(repoRoot, fixture), id.at(-1));
  }

  const preparedDirs = new Set();

  for (const {
    id,
    workflow: workflowName,
    companion: companionName,
    via,
    step: stepName,
    monitorCycle,
    fixture,
    fixtureOverlay,
    mutable,
    workflowCallVars,
    projectFromFixture,
    facetMode,
    artifacts,
    phase: requestedPhase,
    targetFile,
    reportFile,
    dynamicFacetSelection,
    snapshotPrefix,
    copyFixture,
    requiredFacetKinds,
    promptExtension,
    fixtureConfig,
    language: targetLanguage,
    reportsSeed,
    carryForwardDecision,
  } of targets) {
    const language = targetLanguage ?? EVAL_LANGUAGE;
    process.env.TAKT_CONFIG_DIR = language === EVAL_LANGUAGE
      ? defaultEvalConfigDir
      : join(defaultEvalConfigDir, language);
    invalidateGlobalConfigCache();
    if (requestedPhase !== undefined && monitorCycle !== undefined) {
      throw new Error(`Target "${id}" cannot define both phase and monitorCycle`);
    }
    const resolvedPhase = requestedPhase ?? (monitorCycle ? 'phase3' : 'phase1');
    const fixtureDir = resolve(repoRoot, fixture);

    // Targets with copyFixture and mutable targets use an independent run directory.
    let runDir = fixtureDir;
    if (copyFixture || mutable) {
      runDir = join(repoRoot, 'eval', '.work', id);
      rmSync(runDir, { recursive: true, force: true });
      mkdirSync(dirname(runDir), { recursive: true });
      cpSync(fixtureDir, runDir, { recursive: true });
    }
    if (fixtureOverlay !== undefined) {
      if (!copyFixture && !mutable) {
        throw new Error(`Target "${id}" requires a copied fixture for fixtureOverlay`);
      }
      cpSync(resolve(repoRoot, fixtureOverlay), runDir, { recursive: true });
    }
    if (fixtureConfig !== undefined) {
      if (!projectFromFixture || (!copyFixture && !mutable)) {
        throw new Error(`Target "${id}" requires a copied project fixture for fixtureConfig`);
      }
      const projectConfigDir = join(runDir, '.takt');
      mkdirSync(projectConfigDir, { recursive: true });
      cpSync(join(fixtureDir, fixtureConfig), join(projectConfigDir, 'config.yaml'));
    }
    const projectDir = projectFromFixture ? runDir : repoRoot;
    const artifactDir = artifacts === undefined ? runDir : resolve(repoRoot, artifacts);

    let config = null;
    let companionSystemPrompt;
    if (companionName !== undefined) {
      const candidateDirs = [getBuiltinCompanionsDir(language)];
      const definition = loadCompanionDefinition(companionName, {
        candidateDirs,
        language,
        facetContext: { projectDir: runDir, lang: language },
      });
      companionSystemPrompt = [
        definition.personaContent,
        ...(definition.policyContents ?? []),
        ...(definition.knowledgeContents ?? []),
        definition.instruction,
      ].filter((content) => content !== undefined).join('\n\n');
      config = { name: companionName, maxSteps: 1, steps: [] };
    } else {
      config = loadWorkflowByIdentifier(workflowName, projectDir);
      if (!config) {
        throw new Error(`Workflow not found: ${workflowName}`);
      }
    }
    let workflowRules = mergeWorkflowWideRules(undefined, config.allStepsRules);

    let target = null;
    let stepIndex = -1;
    let effectiveWorkflowCallVars = workflowCallVars;
    if (companionSystemPrompt !== undefined) {
      target = {
        name: companionName,
        instruction: companionSystemPrompt,
        edit: false,
        rules: [],
      };
    } else if (monitorCycle) {
      const monitor = config.loopMonitors?.find(({ cycle }) =>
        cycle.length === monitorCycle.length
        && cycle.every((name, index) => name === monitorCycle[index]),
      );
      if (!monitor?.judge.instruction) {
        throw new Error(`Loop monitor [${monitorCycle.join(', ')}] not found in ${workflowName}`);
      }
      target = {
        name: `_loop_judge_${monitor.cycle.join('_')}`,
        persona: monitor.judge.persona,
        personaPath: monitor.judge.personaPath,
        edit: false,
        instruction: monitor.judge.instruction.replaceAll('{cycle_count}', String(monitor.threshold)),
        rules: monitor.judge.rules,
        passPreviousResponse: true,
      };
      stepIndex = config.steps.findIndex(({ name }) => name === monitor.cycle.at(-1));
    } else {
      const found = via === undefined
        ? findStepTarget(config, stepName, projectDir)
        : findStepThroughCall(config, via, stepName, projectDir);
      if (found) {
        config = found.workflow;
        target = found.target;
        stepIndex = found.stepIndex;
        workflowRules = found.workflowRules;
        effectiveWorkflowCallVars = {
          ...found.workflowCallVars,
          ...workflowCallVars,
        };
      }
    }
    if (!target) {
      const names = config.steps.flatMap((step) => [
        step.name,
        ...(step.parallel === undefined ? [] : getAllParallelSubSteps(step.parallel))
          .map((substep) => substep.name),
      ]);
      throw new Error(`Step "${stepName}" not found in ${workflowName}. Available: ${names.join(', ')}`);
    }

    target = composeConfiguredDynamicFacets(target, dynamicFacetSelection, id, stepName, projectDir);

    if (facetMode === 'none') {
      target = { ...target, policyContents: [], knowledgeContents: [] };
    } else if (facetMode === 'unrelated') {
      target = {
        ...target,
        policyContents: [{
          content: '# Documentation Link Policy\n\nWhen public documentation is edited, preserve externally published link targets.',
        }],
        knowledgeContents: [{
          content: '# Markdown Navigation Knowledge\n\nRelative links in Markdown are resolved from the directory containing the document.',
        }],
      };
    }

    // --- Facet snapshots + seeded reports (once per run directory) -----------
    const snapshotDir = join(artifactDir, '.takt', 'eval-snapshots');
    const reportDir = join(artifactDir, '.takt', 'runs', 'eval', 'reports');
    if (!preparedDirs.has(artifactDir)) {
      preparedDirs.add(artifactDir);
      rmSync(snapshotDir, { recursive: true, force: true });
      mkdirSync(snapshotDir, { recursive: true });
      rmSync(reportDir, { recursive: true, force: true });
      mkdirSync(reportDir, { recursive: true });
      const seedDir = reportsSeed === undefined ? join(runDir, 'reports-seed') : resolve(repoRoot, reportsSeed);
      if (existsSync(seedDir)) {
        cpSync(seedDir, reportDir, { recursive: true });
        console.log(`Report dir seeded: ${reportDir} (${readdirSync(seedDir).length} files)`);
      }
    }

    function writeFacetSnapshot(kind, contents) {
      if (!contents || contents.length === 0) return undefined;
      const path = join(snapshotDir, `${snapshotPrefix ?? id}-${kind}.md`);
      const text = contents.map((entry) => {
        if (entry === null || typeof entry !== 'object' || typeof entry.content !== 'string') {
          throw new Error(`Invalid ${kind} facet content for eval target "${id}"`);
        }
        return entry.content;
      }).join('\n\n---\n\n');
      writeFileSync(path, text);
      return path;
    }

    const policySourcePath = writeFacetSnapshot('policies', target.policyContents);
    const knowledgeSourcePath = writeFacetSnapshot('knowledge', target.knowledgeContents);
    assertRequiredFacetSnapshots(id, requiredFacetKinds, {
      policies: policySourcePath,
      knowledge: knowledgeSourcePath,
    });

    // --- Render the assembled Phase 1 prompt ---------------------------------
    const context = {
      task: TASK_MARKER,
      iteration: 1,
      maxSteps: config.maxSteps,
      stepIteration: 1,
      cwd: runDir,
      projectCwd: runDir,
      userInputs: [],
      previousOutput: { content: PREV_MARKER },
      workflowSteps: config.steps,
      currentStepIndex: stepIndex,
      reportDir,
      policySourcePath,
      knowledgeSourcePath,
      workflowCallVars: effectiveWorkflowCallVars,
      workflowRules,
      language,
      ...(carryForwardDecision === true ? { declaredReportInputs: [
        { declaredNames: ['coding-review.md'], reports: [{
          reference: 'coding-review.md', scope: 'declared-producer', producer: 'reviewers',
          content: readFileSync(join(reportDir, 'coding-review.md'), 'utf8'),
        }] },
        { declaredNames: ['review-resolution.md'], reports: [{
          reference: 'review-resolution.md', scope: 'declared-producer', producer: 'review-adjudication',
          content: `Previous completed report: 1 / 1; execution=eval-prior; path=\`${join(runDir, 'previous-decision.md')}\`\n\n${readFileSync(join(runDir, 'previous-decision.md'), 'utf8')}`,
        }] },
      ] } : {}),
    };

    const instruction = companionSystemPrompt !== undefined
      ? `${companionSystemPrompt}\n\n## Supplied work-in-progress context\n${TASK_MARKER}\n\n## Earlier call context\n${PREV_MARKER}`
      : resolvedPhase === 'phase2'
      ? new ReportInstructionBuilder(target, {
          cwd: runDir,
          task: TASK_MARKER,
          reportDir,
          stepIteration: 1,
          language,
          targetFile,
          lastResponse: PREV_MARKER,
        }).build()
      : resolvedPhase === 'phase3'
        ? new StatusJudgmentBuilder(target, {
          language,
          inputSource: 'response',
          lastResponse: `${target.instruction}\n\n## Scenario evidence\n${SCENARIO_MARKER}`,
          }).build()
        : new InstructionBuilder(target, context).build();

    // The codex provider concatenates system prompt (persona) and instruction.
    const persona = target.personaPath
      ? loadPersonaPromptFromPath(target.personaPath, projectDir).trim()
      : '';
    const assembled = (persona ? `${persona}\n\n${instruction}` : instruction)
      .replaceAll(TASK_MARKER, '{{task}}')
      .replaceAll(PREV_MARKER, '{{previous_response}}')
      .replaceAll(SCENARIO_MARKER, '{{scenario}}');

    const outDir = join(repoRoot, 'eval', 'prompts');
    mkdirSync(outDir, { recursive: true });
    const outPath = join(outDir, `${id}.${resolvedPhase}.${promptExtension ?? 'md'}`);
    writeFileSync(outPath, assembled);
    if (reportFile !== undefined) {
      const reportInstruction = new ReportInstructionBuilder(target, {
        cwd: runDir,
        task: TASK_MARKER,
        reportDir,
        stepIteration: 1,
        language,
        targetFile: reportFile,
        lastResponse: PREV_MARKER,
      }).build();
      const reportPrompt = (persona ? `${persona}\n\n${reportInstruction}` : reportInstruction)
        .replaceAll(TASK_MARKER, '{{task}}')
        .replaceAll(PREV_MARKER, '{{previous_response}}');
      writeFileSync(join(outDir, `${id}.phase2.md`), reportPrompt);
      if (promptExtension === 'j2') {
        writeFileSync(join(outDir, `${id}.phase2.j2`), reportPrompt);
      }
    }

    const targetName = companionName ?? (monitorCycle ? `[${monitorCycle.join(' -> ')}] monitor` : stepName);
    console.log(`[${id}] ${workflowName ?? 'companion'}/${targetName}${mutable ? ' (mutable copy)' : ''}`);
    console.log(`  Prompt:             ${outPath} (${assembled.length} chars, language: ${language})`);
    console.log(`  Run dir:            ${runDir}`);
    console.log(`  Policy snapshot:    ${policySourcePath ?? '(none)'}`);
    console.log(`  Knowledge snapshot: ${knowledgeSourcePath ?? '(none)'}`);
    if (dynamicFacetSelection !== undefined) {
      console.log(
        `  Dynamic selection:  ${dynamicFacetSelection.pool} -> ${dynamicFacetSelection.candidateIds.join(', ') || '(none)'}`,
      );
    }
  }

}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

export { composeConfiguredDynamicFacets, findStepTarget, findStepThroughCall };
