import type { ResolvedFacetContent } from '../../models/workflow-types.js';
import type { MachineCheckGuidance } from '../../models/machine-check-types.js';

const CHECK_ID = '[a-z0-9][a-z0-9-]*(?:/[a-z0-9][a-z0-9-]*)+';
const MARKER_PREFIX = '{{machine_check:';
const MARKER_LINE = new RegExp(
  `^[ \\t]*\\{\\{machine_check:(${CHECK_ID})\\}\\}[ \\t]*(?=\\r?$)`,
  'gm',
);
const REVIEW_HEADINGS = ['### Machine check coordination: ', '### 機械検査連携: '];

export function hasMachineCheckDirectives(content: string): boolean {
  return content.includes(MARKER_PREFIX);
}

export function resolveMachineCheckDirectives(input: {
  readonly content: string;
  readonly sourceLabel: string;
  readonly assertKnown: (uses: string) => MachineCheckGuidance | undefined;
}): { readonly content: string; readonly machineCheckIds: readonly string[]; readonly machineCheckGuidance?: readonly MachineCheckGuidance[] } {
  const markers = [...input.content.matchAll(MARKER_LINE)];
  if (markers.length !== input.content.split(MARKER_PREFIX).length - 1) {
    throw new Error(`Machine check directives in ${input.sourceLabel} must use {{machine_check:<id>}} on their own line`);
  }
  const machineCheckIds = new Set<string>();
  const guidance: MachineCheckGuidance[] = [];
  for (const marker of markers) {
    const uses = marker[1]!;
    if (machineCheckIds.has(uses)) continue;
    const entry = input.assertKnown(uses);
    if (entry !== undefined) guidance.push(entry);
    machineCheckIds.add(uses);
  }

  return {
    content: input.content.replace(MARKER_LINE, ''),
    machineCheckIds: [...machineCheckIds],
    ...(guidance.length === 0 ? {} : { machineCheckGuidance: guidance }),
  };
}

export function maskMachineCheckPolicyIds(
  policy: ResolvedFacetContent,
  displayCheckId: (uses: string) => string,
): ResolvedFacetContent {
  if (policy.machineCheckIds === undefined) return policy;
  const headings = new Map<string, string>();
  for (const uses of policy.machineCheckIds) {
    const displayed = displayCheckId(uses);
    if (displayed === uses) continue;
    for (const heading of REVIEW_HEADINGS) headings.set(heading + uses, heading + displayed);
  }
  if (headings.size === 0) return policy;
  return { ...policy, content: policy.content.replace(/^[^\r\n]+/gm, (line) => headings.get(line) ?? line) };
}
