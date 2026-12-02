import { createHash } from 'node:crypto';
import type {
  MachineCheckBranch,
  MachineCheckBranchFingerprint,
  MachineCheckEvidence,
} from '../../models/machine-check-types.js';
import type { WorkflowResumePointEntry } from '../../models/workflow-types.js';

interface ParallelScope {
  readonly parallel: MachineCheckBranchFingerprint;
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

function fingerprint(value: string): MachineCheckBranchFingerprint {
  // Store numeric digests so redaction of workflow and branch names cannot change scope matching.
  const digest = createHash('sha256').update(value).digest();
  return [digest.readUInt32BE(0), digest.readUInt32BE(4), digest.readUInt32BE(8), digest.readUInt32BE(12)];
}

function sameFingerprint(left: MachineCheckBranchFingerprint, right: MachineCheckBranchFingerprint): boolean {
  return left.every((part, index) => part === right[index]);
}

export class MachineCheckAttemptTracker {
  private entrySequence = 0;
  private readonly attemptCounts = new Map<string, { attempts: number; failures: number }>();
  private readonly artifactSequences = new Map<string, number>();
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
        branchAncestry.push({ ...scope, branch: fingerprint(branch.step) });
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
        parallel: fingerprint(JSON.stringify([stack.slice(0, -1).map(frameIdentity), frame.workflow, frame.step])),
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
          branchAncestry: [...parentEntry.branchAncestry, { ...scope, branch: fingerprint(stepName) }],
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
    const artifactKey = `${entry.stepName}\0${uses}`;
    const artifactSequence = (this.artifactSequences.get(artifactKey) ?? 0) + 1;
    this.artifactSequences.set(artifactKey, artifactSequence);
    return artifactSequence;
  }

  restoreArtifactSequences(
    evidence: readonly MachineCheckEvidence[],
    allocations: readonly MachineCheckAttemptAllocation[],
  ): void {
    for (const attempt of [...evidence, ...allocations]) {
      const key = `${attempt.stepName}\0${attempt.uses}`;
      this.artifactSequences.set(key, Math.max(this.artifactSequences.get(key) ?? 0, attempt.artifactSequence));
      this.entrySequence = Math.max(this.entrySequence, attempt.entrySequence);
    }
  }
}
