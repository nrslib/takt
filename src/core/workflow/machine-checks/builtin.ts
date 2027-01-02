import type { MachineCheckExecutor, MachineCheckFinding } from '../../models/machine-check-types.js';
import { resolveTaskReviewComparison, type TaskReviewScope } from '../review-scope.js';
import { fingerprintMachineCheckSources, JAVASCRIPT_SOURCE_EXTENSIONS } from './source-fingerprint.js';
import { diffSourceLines } from './source-diff.js';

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
): Promise<{
  readonly findings: MachineCheckFinding[];
  readonly sourceFingerprint: string | undefined;
  readonly sourceFingerprintUsesTaskDiff?: true;
}> {
  const { load, sourceExtensions } = builtinSourceChecks[check];
  const { inspectSource } = await load();
  signal?.throwIfAborted();
  const comparison = check === 'empty_catch' ? resolveTaskReviewComparison(scope) : undefined;
  const decoder = comparison === undefined ? undefined : await import('../../../../builtins/checks/javascript-source.mjs');
  const findings: MachineCheckFinding[] = [];
  const sourceFingerprint = fingerprintMachineCheckSources(scope, sourceExtensions, {
    comparisonBase: comparison?.baseCommit,
    inspect(path, contents) {
      const compareSource = comparison === undefined || decoder === undefined ? undefined : (text: string) => {
        const base = comparison.readBaseFile(path);
        if (base === undefined) return undefined;
        const before = decoder.decodeSource(base);
        const hunks = diffSourceLines(
          decoder.normalizeJavaScriptLineBreaks(before),
          decoder.normalizeJavaScriptLineBreaks(text),
        );
        return { before, hunks };
      };
      findings.push(...inspectSource(path, contents, compareSource));
    },
  });
  return { findings, sourceFingerprint, ...(comparison === undefined ? {} : { sourceFingerprintUsesTaskDiff: true }) };
}
