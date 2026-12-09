import { getOwnValue, isPlainObject, type RawRecord } from './workflowStepFragmentReader.js';

export interface WorkflowStepFragmentProvenance {
  stepPath: readonly PropertyKey[];
  ref: string;
  sourcePath: string;
}

interface OverriddenProvenancePaths {
  exact: readonly (readonly PropertyKey[])[];
  descendants: readonly (readonly PropertyKey[])[];
}

export function isPathWithin(path: readonly PropertyKey[], parentPath: readonly PropertyKey[]): boolean {
  return parentPath.every((part, index) => path[index] === part);
}

function pathsMatch(left: readonly PropertyKey[], right: readonly PropertyKey[]): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

export function findFragmentProvenanceAtExactPath(
  provenance: readonly WorkflowStepFragmentProvenance[],
  sourcePath: readonly PropertyKey[],
): WorkflowStepFragmentProvenance | undefined {
  return provenance.find((entry) => pathsMatch(entry.stepPath, sourcePath));
}

export function findFragmentProvenanceForStep(
  provenance: readonly WorkflowStepFragmentProvenance[],
  sourcePath: readonly PropertyKey[],
): WorkflowStepFragmentProvenance | undefined {
  for (let index = sourcePath.length; index >= 2; index -= 1) {
    const candidate = sourcePath.slice(0, index);
    const source = findFragmentProvenanceAtExactPath(provenance, candidate);
    if (source !== undefined) {
      return source;
    }
  }
  return undefined;
}

function collectOverriddenPaths(
  base: RawRecord,
  override: RawRecord,
  stepPath: readonly PropertyKey[],
  appendedField?: string,
): OverriddenProvenancePaths {
  const exact: Array<readonly PropertyKey[]> = [];
  const descendants: Array<readonly PropertyKey[]> = [];
  for (const [key, overrideValue] of Object.entries(override)) {
    const baseValue = getOwnValue(base, key);
    const overriddenPath = [...stepPath, key];
    if (key === appendedField) {
      exact.push(overriddenPath);
      continue;
    }
    if (isPlainObject(baseValue) && isPlainObject(overrideValue)) {
      exact.push(overriddenPath);
      const nested = collectOverriddenPaths(baseValue, overrideValue, overriddenPath);
      exact.push(...nested.exact);
      descendants.push(...nested.descendants);
      continue;
    }
    descendants.push(overriddenPath);
  }
  return { exact, descendants };
}

export function withoutOverriddenProvenance(
  provenance: readonly WorkflowStepFragmentProvenance[],
  base: RawRecord,
  override: RawRecord,
  stepPath: readonly PropertyKey[],
  appendedField?: string,
): WorkflowStepFragmentProvenance[] {
  const paths = collectOverriddenPaths(base, override, stepPath, appendedField);
  return provenance
    .filter((entry) => !paths.exact.some((path) => pathsMatch(entry.stepPath, path)))
    .filter((entry) => !paths.descendants.some((path) => isPathWithin(entry.stepPath, path)));
}

export function collectFragmentProvenance(
  fragment: RawRecord,
  ref: string,
  sourcePath: string,
  stepPath: readonly PropertyKey[],
  machineCheckItemOffset: (owner: RawRecord, key: string) => number | undefined,
): WorkflowStepFragmentProvenance[] {
  const provenance: WorkflowStepFragmentProvenance[] = [];
  function collect(
    value: unknown,
    path: readonly PropertyKey[],
    inMachineCheck = false,
    offset = 0,
  ): void {
    provenance.push({ stepPath: path, ref, sourcePath });
    if (Array.isArray(value)) {
      value.forEach((item, index) => collect(item, [...path, offset + index], inMachineCheck));
    } else if (isPlainObject(value)) {
      for (const key of Object.keys(value)) {
        if (key === 'uses' && !inMachineCheck) continue;
        const checkOffset = machineCheckItemOffset(value, key);
        collect(getOwnValue(value, key), [...path, key], inMachineCheck || checkOffset !== undefined, checkOffset);
      }
    }
  }
  collect(fragment, stepPath);
  return provenance;
}
