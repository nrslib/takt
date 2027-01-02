import { extname } from 'node:path';
import { DEFAULT_EDIT_CHECK, type MachineCheckDefinition, type MachineCheckEvidence, type MachineCheckGuidance } from '../../models/machine-check-types.js';
import type { Language, WorkflowConfig, WorkflowStep } from '../../models/types.js';
import { getAllParallelSubSteps, type ResolvedFacetContent } from '../../models/workflow-types.js';
import { canonicalJson } from '../../../shared/utils/canonical-json.js';
import type { TaskReviewScope } from '../review-scope.js';
import { machineCheckFingerprint, machineCheckOpaqueId } from './attempts.js';

export function machineCheckDefinitionGuidance(definition: MachineCheckDefinition): MachineCheckEvidence['definitionGuidance'] {
  // The default edit check is the only ID that can select either a bundled or a custom definition.
  if (definition.name !== DEFAULT_EDIT_CHECK) return undefined;
  const content = definition.guidance;
  return {
    fingerprint: machineCheckFingerprint(canonicalJson([definition.name, definition.source, content ?? null])),
    ...(content === undefined ? {} : { content }),
  };
}

export function collectMachineCheckDefinitionGuidance(workflows: readonly WorkflowConfig[]): ReadonlyMap<string, MachineCheckGuidance> {
  const guidance = new Map<string, MachineCheckGuidance>();
  function visit(steps: readonly WorkflowStep[]): void {
    for (const step of steps) {
      for (const { definition } of step.machineChecks ?? []) {
        if (definition.guidance === undefined) continue;
        const selected = machineCheckDefinitionGuidance(definition);
        if (selected !== undefined) guidance.set(machineCheckOpaqueId(selected.fingerprint), definition.guidance);
      }
      if (step.parallel !== undefined) visit(getAllParallelSubSteps(step.parallel));
    }
  }
  for (const workflow of workflows) visit(workflow.steps);
  return guidance;
}

interface GuidanceInput {
  readonly step: WorkflowStep;
  readonly policyContents: readonly ResolvedFacetContent[] | undefined;
  readonly language: Language;
  readonly scope: TaskReviewScope | undefined;
  readonly verifiedExtensions: ReadonlyMap<string, readonly string[]>;
  readonly upstreamGuidance: ReadonlyMap<string, MachineCheckGuidance | undefined>;
  readonly upstreamCheckIds: ReadonlySet<string>;
  readonly displayCheckId: (uses: string) => string;
}

function displayGuidance(
  check: MachineCheckGuidance,
  extensions: readonly string[],
  input: GuidanceInput,
): string {
  const localized = check.localized[input.language] ?? check.localized.en ?? check.localized.ja;
  if (localized === undefined) return '';
  const verified = new Set(input.verifiedExtensions.get(check.uses));
  const checked = new Set<string>();
  const explanations = new Set<string>([localized.common]);
  for (const extension of extensions) {
    const language = check.languageByExtension[extension];
    if (language === undefined) continue;
    if (verified.has(extension)) {
      checked.add(extension);
      continue;
    }
    if (Object.hasOwn(localized.languages, language)) explanations.add(localized.languages[language]!);
  }
  if (checked.size > 0) {
    explanations.add(`Machine Checked（id: ${input.displayCheckId(check.uses)}） — ${[...checked].sort().join(', ')}`);
  }
  return [...explanations].join('\n\n');
}

export function renderMachineCheckGuidance(input: GuidanceInput): string {
  const referenced = new Map<string, MachineCheckGuidance>();
  for (const policy of input.policyContents ?? []) {
    for (const check of policy.machineCheckGuidance ?? []) referenced.set(check.uses, check);
  }
  for (const [uses, check] of input.upstreamGuidance) {
    if (check === undefined) referenced.delete(uses);
    else referenced.set(uses, check);
  }
  const current = new Map<string, MachineCheckGuidance>();
  const promptContext = input.step.internalPromptContext;
  if (promptContext?.kind === 'team_part') {
    for (const check of promptContext.parentMachineCheckGuidance ?? []) current.set(check.uses, check);
  }
  for (const { definition } of input.step.machineChecks ?? []) {
    if (definition.guidance !== undefined) current.set(definition.name, definition.guidance);
  }
  if (referenced.size === 0 && current.size === 0) return '';
  const extensions = input.scope?.kind === 'collected' ? [...new Set(input.scope.paths.map((path) => extname(path)))] : [];
  const labels = input.language === 'ja'
    ? {
        upstream_results: '先行検査のガイダンス',
        current_results: '現在の検査のガイダンス',
        policy_reference: 'ポリシーが参照する検査のガイダンス',
      }
    : {
        upstream_results: 'Upstream machine check guidance',
        current_results: 'Current machine check guidance',
        policy_reference: 'Policy-referenced machine check guidance',
      };
  const sections: string[] = [];
  function addSection(source: keyof typeof labels, check: MachineCheckGuidance): void {
    const body = displayGuidance(check, extensions, input);
    if (body.length === 0) return;
    const quote = body.split(/\r\n?|\n/).map((line) => line.length === 0 ? '>' : `> ${line}`).join('\n');
    sections.push(`### ${labels[source]} (${source}): ${input.displayCheckId(check.uses)}\n\n${quote}`);
  }

  for (const uses of new Set([...referenced.keys(), ...current.keys()])) {
    const referencedCheck = referenced.get(uses);
    const currentCheck = current.get(uses);
    const hasUpstreamResult = input.upstreamCheckIds.has(uses);
    if (referencedCheck !== undefined && (hasUpstreamResult || currentCheck === undefined)) {
      addSection(hasUpstreamResult ? 'upstream_results' : 'policy_reference', referencedCheck);
    }
    if (currentCheck !== undefined) addSection('current_results', currentCheck);
  }
  return sections.join('\n\n');
}
