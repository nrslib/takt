import { createHash } from 'node:crypto';
import type {
  MachineCheckBranch,
  MachineCheckEvidence,
  MachineCheckFingerprint,
  MachineCheckIdFingerprint,
} from '../../models/machine-check-types.js';
import type { WorkflowResumePointEntry } from '../../models/workflow-types.js';
import { sanitizeSensitiveText } from '../../../shared/utils/sensitiveText.js';

const LEGACY_OPAQUE_CHECK_ID_LENGTH = 33;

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
  readonly displayUses?: string;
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

function fingerprintWords(digest: Buffer, offset: number): MachineCheckFingerprint {
  // Store numeric digests so text redaction cannot change identities.
  return [digest.readUInt32BE(offset), digest.readUInt32BE(offset + 4),
    digest.readUInt32BE(offset + 8), digest.readUInt32BE(offset + 12)];
}

export function machineCheckFingerprint(value: string): MachineCheckFingerprint {
  return fingerprintWords(createHash('sha256').update(value).digest(), 0);
}

export function machineCheckIdFingerprint(uses: string): MachineCheckIdFingerprint {
  const digest = createHash('sha256').update(uses).digest();
  return [...fingerprintWords(digest, 0), ...fingerprintWords(digest, 16)];
}

export function machineCheckOpaqueId(fingerprint: MachineCheckIdFingerprint): string {
  // The prefix is outside the namespace of configured check IDs.
  return `~${fingerprint.map((part) => part.toString(16).padStart(8, '0')).join('').toUpperCase()}`;
}

export function legacyMachineCheckOpaqueId([a, b, c, d]: MachineCheckIdFingerprint): string {
  return machineCheckOpaqueId([a, b, c, d]);
}

export function isMachineCheckOpaqueId(id: string): boolean {
  return /^~(?:[A-F0-9]{32}|[A-F0-9]{64})$/.test(id);
}

function machineCheckIdAliases(uses: string): readonly [full: string, legacy: string] {
  const fingerprint = machineCheckIdFingerprint(uses);
  return [machineCheckOpaqueId(fingerprint), legacyMachineCheckOpaqueId(fingerprint)];
}

export function indexMachineCheckIdsByFullFingerprint(usesValues: ReadonlySet<string>): ReadonlyMap<string, string | null> {
  const idsByAlias = new Map<string, string | null>();
  for (const uses of usesValues) {
    const alias = machineCheckOpaqueId(machineCheckIdFingerprint(uses));
    idsByAlias.set(alias, idsByAlias.has(alias) ? null : uses);
  }
  return idsByAlias;
}

export function machineCheckEvidenceId({ uses, artifactCheckId }: Pick<MachineCheckEvidence, 'uses' | 'artifactCheckId'>): string {
  if (artifactCheckId !== undefined) return machineCheckOpaqueId(artifactCheckId);
  return isMachineCheckOpaqueId(uses) ? uses : machineCheckOpaqueId(machineCheckIdFingerprint(uses));
}

export function machineCheckDisplayId(uses: string, maskedCheckIds?: ReadonlySet<string>): string {
  const [alias, legacyAlias] = machineCheckIdAliases(uses);
  return maskedCheckIds?.has(alias) === true || maskedCheckIds?.has(legacyAlias) === true
    || sanitizeSensitiveText(uses) !== uses ? alias : uses;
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
  private readonly maskedCheckIds = new Set<string>();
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
    const checkId = machineCheckOpaqueId(machineCheckIdFingerprint(uses));
    const artifactKey = `${stepId.join(',')}\0${checkId}`;
    const legacyKey = `${artifactHashPrefix(stepId)}\0${uses}`;
    const artifactSequence = Math.max(
      this.artifactSequences.get(artifactKey) ?? 0,
      this.legacyArtifactSequences.get(legacyKey) ?? 0,
    ) + 1;
    this.artifactSequences.set(artifactKey, artifactSequence);
    return artifactSequence;
  }

  displayCheckId(uses: string): string {
    const id = machineCheckDisplayId(uses, this.maskedCheckIds);
    if (id !== uses) this.maskedCheckIds.add(id);
    return id;
  }

  restoreArtifactSequences(
    evidence: readonly MachineCheckEvidence[],
    allocations: readonly MachineCheckAttemptAllocation[],
  ): void {
    for (const attempt of [...evidence, ...allocations]) {
      this.entrySequence = Math.max(this.entrySequence, attempt.entrySequence);
      const checkId = machineCheckEvidenceId(attempt);
      if (attempt.displayUses !== undefined || 'artifactCheckId' in attempt || isMachineCheckOpaqueId(attempt.uses)) {
        this.maskedCheckIds.add(checkId);
      }
      // A short alias alone cannot identify which check owns the attempt sequence.
      if (checkId.length === LEGACY_OPAQUE_CHECK_ID_LENGTH) continue;
      if ('status' in attempt && attempt.artifactStepId === undefined) {
        const prefix = legacyArtifactHashPrefix(attempt);
        if (prefix !== undefined) {
          const key = `${prefix}\0${attempt.uses}`;
          this.legacyArtifactSequences.set(key, Math.max(this.legacyArtifactSequences.get(key) ?? 0, attempt.artifactSequence));
          continue;
        }
      }
      const stepId = attempt.artifactStepId ?? machineCheckFingerprint(attempt.stepName);
      const key = `${stepId.join(',')}\0${checkId}`;
      this.artifactSequences.set(key, Math.max(this.artifactSequences.get(key) ?? 0, attempt.artifactSequence));
    }
  }
}
