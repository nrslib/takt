import type { MachineCheckExecutor, MachineCheckFinding } from '../../models/machine-check-types.js';
import type { TaskReviewScope } from '../review-scope.js';
import { fingerprintMachineCheckSources, JAVASCRIPT_SOURCE_EXTENSIONS } from './source-fingerprint.js';

type BuiltinCheckId = Extract<MachineCheckExecutor, { type: 'builtin' }>['check'];

const builtinSourceChecks = {
  redundant_optional_call: {
    sourceExtensions: JAVASCRIPT_SOURCE_EXTENSIONS,
    load: () => import('../../../../builtins/checks/ai-antipattern/redundant-optional-call/scripts/js/check.mjs'),
  },
  empty_catch: {
    sourceExtensions: JAVASCRIPT_SOURCE_EXTENSIONS,
    load: () => import('../../../../builtins/checks/ai-antipattern/empty-catch/scripts/js/check.mjs'),
  },
};

export function builtinMachineCheckExtensions(check: BuiltinCheckId): ReadonlySet<string> {
  return builtinSourceChecks[check].sourceExtensions;
}

export async function runBuiltinMachineCheck(
  check: BuiltinCheckId,
  scope: Extract<TaskReviewScope, { kind: 'collected' }>,
  signal?: AbortSignal,
): Promise<{ readonly findings: MachineCheckFinding[]; readonly sourceFingerprint: string | undefined }> {
  const { load, sourceExtensions } = builtinSourceChecks[check];
  const { inspectSource } = await load();
  signal?.throwIfAborted();
  const findings: MachineCheckFinding[] = [];
  const sourceFingerprint = fingerprintMachineCheckSources(scope, sourceExtensions, (path, contents) => {
    findings.push(...inspectSource(path, contents));
  });
  return { findings, sourceFingerprint };
}
