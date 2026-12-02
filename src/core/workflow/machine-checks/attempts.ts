import { createHash } from 'node:crypto';
import type {
  MachineCheckBranch,
  MachineCheckEvidence,
  MachineCheckFingerprint,
} from '../../models/machine-check-types.js';
import type { WorkflowResumePointEntry } from '../../models/workflow-types.js';

interface ParallelScope {
  readonly parallel: MachineCheckFingerprint;
  readonly occurrence: number;
}

export interface MachineCheckEntry {
  readonly entrySequence: number;
  readonly stepName: string;
  readonly stepIdentity: string;
  readonly continued: boolean;
  readonly branchAncestry: readonly MachineCheckBranch[];
}

export interface MachineCheckAttempt {
  readonly attempt: number;
  readonly artifactSequence: number;
  readonly entrySequence: number;
}

export interface MachineCheckAttemptAllocation {
  readonly stepName: string;
  readonly artifactStepId: MachineCheckFingerprint;
  readonly uses: string;
  readonly artifactSequence: number;
  readonly entrySequence: number;
}

function entryCheckKey(entry: MachineCheckEntry, uses: string): string {
  return `${entry.entrySequence}\0${entry.stepIdentity}\0${uses}`;
}

function frameIdentity({ workflow, step, kind, occurrence, call_instance }: WorkflowResumePointEntry) {
  return [workflow, step, kind, kind === 'workflow_call' ? call_instance ?? occurrence : occurrence];
}

function parallelInvocationKey(stack: readonly WorkflowResumePointEntry[]): string {
  return JSON.stringify(stack.map(frameIdentity));
}

export function machineCheckFingerprint(value: string): MachineCheckFingerprint {
  // Store numeric digests so text redaction cannot change identities.
  const digest = createHash('sha256').update(value).digest();
  return [digest.readUInt32BE(0), digest.readUInt32BE(4), digest.readUInt32BE(8), digest.readUInt32BE(12)];
}

function sameFingerprint(left: MachineCheckFingerprint, right: MachineCheckFingerprint): boolean {
  return left.every((part, index) => part === right[index]);
}

function artifactHashPrefix(stepId: MachineCheckFingerprint): number {
  return stepId[0] * 0x1_0000 + (stepId[1] >>> 16);
}

export function machineCheckArtifactStepHash(stepName: string): string {
  return artifactHashPrefix(machineCheckFingerprint(stepName)).toString(16).padStart(12, '0');
}

function legacyArtifactHashPrefix(attempt: MachineCheckEvidence): number | undefined {
  // Before step IDs were saved, artifact references retained the original step's hash prefix.
  const checkSegments = attempt.uses.split('/');
  for (const reference of [attempt.resultPath, attempt.inputPath, attempt.stdoutPath, attempt.stderrPath]) {
    if (reference === undefined) continue;
    const segments = reference.split(/[/\\]/);
    const stepIndex = segments.length - checkSegments.length - 4;
    const hash = segments[stepIndex]?.match(/-([a-f0-9]{12})$/)?.[1];
    if (hash !== undefined
      && segments[stepIndex - 1] === 'steps'
      && checkSegments.every((segment, index) => segments[stepIndex + index + 1] === segment)
      && segments.at(-3) === 'attempts') {
      return Number.parseInt(hash, 16);
    }
  }
  return undefined;
}

export class MachineCheckAttemptTracker {
  private entrySequence = 0;
  private readonly attemptCounts = new Map<string, { attempts: number; failures: number }>();
  private readonly artifactSequences = new Map<string, number>();
  private readonly legacyArtifactSequences = new Map<string, number>();
  private readonly parallelEntries = new Map<string, MachineCheckEntry>();
  private readonly parallelParentSequences = new Map<number, number>();
  private readonly parallelScopesByEntry = new Map<number, ParallelScope>();
  private readonly parallelScopesByInvocation = new Map<string, ParallelScope>();
  private readonly startedEntrySequences = new Set<number>();

  beginStep(stepName: string, stepIdentity: string, stack?: readonly WorkflowResumePointEntry[]): MachineCheckEntry {
    const branchAncestry: MachineCheckBranch[] = [];
    if (stack !== undefined) {
      for (const [index, frame] of stack.entries()) {
        const branch = stack[index + 1];
        if (frame.kind !== 'parallel' || branch === undefined) continue;
        const scope = this.parallelScopesByInvocation.get(parallelInvocationKey(stack.slice(0, index + 1)));
        if (scope === undefined) throw new Error('Missing machine check scope for active parallel ancestor');
        branchAncestry.push({ ...scope, branch: machineCheckFingerprint(branch.step) });
      }
    }
    return { entrySequence: ++this.entrySequence, stepName, stepIdentity, continued: false, branchAncestry };
  }

  registerParallelInvocation(
    entry: MachineCheckEntry,
    stack: readonly WorkflowResumePointEntry[],
  ): void {
    const key = parallelInvocationKey(stack);
    let scope = this.parallelScopesByEntry.get(entry.entrySequence);
    if (scope === undefined) {
      const frame = stack.at(-1)!;
      scope = {
        parallel: machineCheckFingerprint(JSON.stringify([stack.slice(0, -1).map(frameIdentity), frame.workflow, frame.step])),
        occurrence: frame.occurrence,
      };
      this.parallelScopesByEntry.set(entry.entrySequence, scope);
    }
    this.parallelScopesByInvocation.set(key, scope);
  }

  beginParallelSubStep(
    parentEntry: MachineCheckEntry,
    stepName: string,
    qualityGateRetry: boolean,
  ): MachineCheckEntry {
    const stepIdentity = `${parentEntry.stepIdentity}\0${stepName}`;
    const key = `${parentEntry.entrySequence}\0${stepIdentity}`;
    const existing = this.parallelEntries.get(key);
    const scope = this.parallelScopesByEntry.get(parentEntry.entrySequence);
    if (scope === undefined) throw new Error('Missing machine check scope for active parallel step');
    const entry = qualityGateRetry && existing !== undefined
      ? { ...existing, continued: true }
      : {
          ...this.beginStep(stepName, stepIdentity),
          branchAncestry: [...parentEntry.branchAncestry, { ...scope, branch: machineCheckFingerprint(stepName) }],
        };
    this.parallelEntries.set(key, entry);
    this.parallelParentSequences.set(entry.entrySequence, parentEntry.entrySequence);
    return entry;
  }

  promptEvidence(
    entry: MachineCheckEntry | undefined,
    evidence: readonly MachineCheckEvidence[] | undefined,
  ): readonly MachineCheckEvidence[] | undefined {
    const branches = entry?.branchAncestry;
    if (branches === undefined || branches.length === 0) return evidence;

    return evidence?.filter((attempt) => {
      // Legacy evidence does not establish whether it belongs to an active sibling.
      if (attempt.branchAncestry === undefined) return false;
      return !attempt.branchAncestry.some((source) => branches.some((current) => (
        sameFingerprint(source.parallel, current.parallel)
        && source.occurrence === current.occurrence
        && !sameFingerprint(source.branch, current.branch)
      )));
    });
  }

  hasStartedCheck(entry: MachineCheckEntry): boolean {
    return this.startedEntrySequences.has(entry.entrySequence);
  }

  nextAttempt(entry: MachineCheckEntry, uses: string): MachineCheckAttempt {
    let entrySequence: number | undefined = entry.entrySequence;
    while (entrySequence !== undefined) {
      this.startedEntrySequences.add(entrySequence);
      entrySequence = this.parallelParentSequences.get(entrySequence);
    }
    const key = entryCheckKey(entry, uses);
    const counts = this.attemptCounts.get(key) ?? { attempts: 0, failures: 0 };
    counts.attempts++;
    this.attemptCounts.set(key, counts);
    const artifactSequence = this.nextArtifactSequence(entry, uses);
    return { attempt: counts.attempts, artifactSequence, entrySequence: entry.entrySequence };
  }

  recordFailure(entry: MachineCheckEntry, uses: string): number {
    const counts = this.attemptCounts.get(entryCheckKey(entry, uses));
    if (counts === undefined) {
      throw new Error('Machine check failure requires an allocated attempt');
    }
    return ++counts.failures;
  }

  nextArtifactSequence(entry: MachineCheckEntry, uses: string): number {
    const stepId = machineCheckFingerprint(entry.stepName);
    const artifactKey = `${stepId.join(',')}\0${uses}`;
    const legacyKey = `${artifactHashPrefix(stepId)}\0${uses}`;
    const artifactSequence = Math.max(
      this.artifactSequences.get(artifactKey) ?? 0,
      this.legacyArtifactSequences.get(legacyKey) ?? 0,
    ) + 1;
    this.artifactSequences.set(artifactKey, artifactSequence);
    return artifactSequence;
  }

  restoreArtifactSequences(
    evidence: readonly MachineCheckEvidence[],
    allocations: readonly MachineCheckAttemptAllocation[],
  ): void {
    for (const attempt of [...evidence, ...allocations]) {
      this.entrySequence = Math.max(this.entrySequence, attempt.entrySequence);
      if ('status' in attempt && attempt.artifactStepId === undefined) {
        const prefix = legacyArtifactHashPrefix(attempt);
        if (prefix !== undefined) {
          const key = `${prefix}\0${attempt.uses}`;
          this.legacyArtifactSequences.set(key, Math.max(this.legacyArtifactSequences.get(key) ?? 0, attempt.artifactSequence));
          continue;
        }
      }
      const stepId = attempt.artifactStepId ?? machineCheckFingerprint(attempt.stepName);
      const key = `${stepId.join(',')}\0${attempt.uses}`;
      this.artifactSequences.set(key, Math.max(this.artifactSequences.get(key) ?? 0, attempt.artifactSequence));
    }
  }
}
