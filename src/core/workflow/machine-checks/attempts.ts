import type { MachineCheckEvidence } from '../../models/machine-check-types.js';

export interface MachineCheckEntry {
  readonly entrySequence: number;
  readonly stepName: string;
  readonly stepIdentity: string;
  readonly continued: boolean;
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

export class MachineCheckAttemptTracker {
  private entrySequence = 0;
  private readonly attempts = new Map<string, number>();
  private readonly artifactSequences = new Map<string, number>();
  private readonly parallelEntries = new Map<string, MachineCheckEntry>();
  private readonly parallelParentSequences = new Map<number, number>();
  private readonly startedEntrySequences = new Set<number>();

  beginStep(stepName: string, stepIdentity: string): MachineCheckEntry {
    this.entrySequence++;
    return { entrySequence: this.entrySequence, stepName, stepIdentity, continued: false };
  }

  beginParallelSubStep(
    parentEntry: MachineCheckEntry,
    stepName: string,
    qualityGateRetry: boolean,
  ): MachineCheckEntry {
    const stepIdentity = `${parentEntry.stepIdentity}\0${stepName}`;
    const key = `${parentEntry.entrySequence}\0${stepIdentity}`;
    const existing = this.parallelEntries.get(key);
    const entry = qualityGateRetry && existing !== undefined
      ? { ...existing, continued: true }
      : this.beginStep(stepName, stepIdentity);
    this.parallelEntries.set(key, entry);
    this.parallelParentSequences.set(entry.entrySequence, parentEntry.entrySequence);
    return entry;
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
    const key = `${entry.entrySequence}\0${entry.stepIdentity}\0${uses}`;
    const attempt = (this.attempts.get(key) ?? 0) + 1;
    const artifactSequence = this.nextArtifactSequence(entry, uses);
    this.attempts.set(key, attempt);
    return { attempt, artifactSequence, entrySequence: entry.entrySequence };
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
