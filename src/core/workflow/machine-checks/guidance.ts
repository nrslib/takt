import { extname } from 'node:path';
import type { MachineCheckGuidance } from '../../models/machine-check-types.js';
import type { Language, WorkflowStep } from '../../models/types.js';
import type { ResolvedFacetContent } from '../../models/workflow-types.js';
import type { TaskReviewScope } from '../review-scope.js';

interface GuidanceInput {
  readonly step: WorkflowStep;
  readonly policyContents: readonly ResolvedFacetContent[] | undefined;
  readonly language: Language;
  readonly scope: TaskReviewScope | undefined;
  readonly verifiedExtensions: ReadonlyMap<string, readonly string[]>;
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
  const guidance = new Map<string, MachineCheckGuidance>();
  for (const policy of input.policyContents ?? []) {
    for (const check of policy.machineCheckGuidance ?? []) guidance.set(check.uses, check);
  }
  const promptContext = input.step.internalPromptContext;
  if (promptContext?.kind === 'team_part') {
    for (const check of promptContext.parentMachineCheckGuidance ?? []) guidance.set(check.uses, check);
  }
  for (const { definition } of input.step.machineChecks ?? []) {
    if (definition.guidance !== undefined) guidance.set(definition.name, definition.guidance);
  }
  if (guidance.size === 0) return '';
  const extensions = input.scope?.kind === 'collected' ? [...new Set(input.scope.paths.map((path) => extname(path)))] : [];
  return [...guidance.values()].map((check) => displayGuidance(check, extensions, input)).filter(Boolean).join('\n\n');
}
