import type { MachineCheckEvidence } from '../../models/machine-check-types.js';

export interface MachineCheckEntry {
  readonly entrySequence: number;
  readonly stepName: string;
  readonly stepIdentity: string;
}

export interface MachineCheckAttempt {
  readonly attempt: number;
  readonly artifactSequence: number;
  readonly entrySequence: number;
}

export class MachineCheckAttemptTracker {
  private entrySequence = 0;
  private readonly attempts = new Map<string, number>();
  private readonly artifactSequences = new Map<string, number>();
  private readonly parallelEntries = new Map<string, MachineCheckEntry>();

  beginStep(stepName: string, stepIdentity: string): MachineCheckEntry {
    this.entrySequence++;
    return { entrySequence: this.entrySequence, stepName, stepIdentity };
  }

  beginParallelSubStep(
    parentEntry: MachineCheckEntry,
    stepName: string,
    qualityGateRetry: boolean,
  ): MachineCheckEntry {
    const stepIdentity = `${parentEntry.stepIdentity}\0${stepName}`;
    const key = `${parentEntry.entrySequence}\0${stepIdentity}`;
    const existing = this.parallelEntries.get(key);
    if (qualityGateRetry && existing !== undefined) return existing;
    const entry = this.beginStep(stepName, stepIdentity);
    this.parallelEntries.set(key, entry);
    return entry;
  }

  nextAttempt(entry: MachineCheckEntry, uses: string): MachineCheckAttempt {
    const key = `${entry.entrySequence}\0${entry.stepIdentity}\0${uses}`;
    const artifactKey = `${entry.stepName}\0${uses}`;
    const attempt = (this.attempts.get(key) ?? 0) + 1;
    const artifactSequence = (this.artifactSequences.get(artifactKey) ?? 0) + 1;
    this.attempts.set(key, attempt);
    this.artifactSequences.set(artifactKey, artifactSequence);
    return { attempt, artifactSequence, entrySequence: entry.entrySequence };
  }

  complete(entry: MachineCheckEntry, uses: string): void {
    this.attempts.delete(`${entry.entrySequence}\0${entry.stepIdentity}\0${uses}`);
  }

  restoreArtifactSequences(evidence: readonly MachineCheckEvidence[]): void {
    for (const attempt of evidence) {
      const key = `${attempt.stepName}\0${attempt.uses}`;
      this.artifactSequences.set(key, Math.max(this.artifactSequences.get(key) ?? 0, attempt.artifactSequence));
      this.entrySequence = Math.max(this.entrySequence, attempt.entrySequence);
    }
  }
}
