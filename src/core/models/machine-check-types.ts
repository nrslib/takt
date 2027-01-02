export const MACHINE_CHECK_STATUSES = ['PASS', 'FAIL', 'NOT_APPLICABLE', 'ERROR'] as const;
export type MachineCheckStatus = typeof MACHINE_CHECK_STATUSES[number];
export type MachineCheckEnforcement = 'required' | 'advisory';
export type MachineCheckOnExhausted = 'abort' | 'continue';

export const DEFAULT_MACHINE_CHECK_MAX_ATTEMPTS = 3;
export const DEFAULT_MACHINE_CHECK_ON_EXHAUSTED: MachineCheckOnExhausted = 'abort';
export const DEFAULT_EDIT_CHECK = 'ai-antipattern/empty-catch';

export interface MachineCheckReference {
  readonly uses: string;
  readonly enforcement?: MachineCheckEnforcement;
  readonly maxAttempts?: number;
  readonly onExhausted?: MachineCheckOnExhausted;
}

export interface StagedQuintReplay {
  readonly model: { readonly path: string; readonly sha256: string };
  readonly trace: { readonly path: string; readonly sha256: string };
}

export const BUILTIN_MACHINE_CHECK_EXECUTORS = ['redundant_optional_call', 'empty_catch'] as const;

export type MachineCheckExecutor =
  | {
    readonly type: 'builtin';
    readonly check: (typeof BUILTIN_MACHINE_CHECK_EXECUTORS)[number];
  }
  | {
    readonly type: 'command';
    readonly command: string;
    readonly script?: string;
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly quintReplay?: boolean;
  };

export interface MachineCheckApplicability {
  readonly changedFiles?: { readonly any: readonly string[] };
  readonly projectFiles?: { readonly any: readonly string[] };
  readonly tools?: { readonly all: readonly string[] };
}

export interface MachineCheckImplementation {
  readonly languages: readonly string[];
  readonly extensions: readonly string[];
  readonly executor: MachineCheckExecutor;
}

export interface MachineCheckGuidance {
  readonly uses: string;
  readonly languageByExtension: Readonly<Record<string, string>>;
  readonly localized: Readonly<Partial<Record<'ja' | 'en', {
    readonly common: string;
    readonly languages: Readonly<Record<string, string>>;
  }>>>;
}

interface MachineCheckDefinitionBase {
  readonly name: string;
  readonly source: 'builtin' | 'global' | 'project';
  readonly sourcePath: string;
  readonly applicability: MachineCheckApplicability;
  readonly defaults: {
    readonly scope: 'task_diff';
    readonly enforcement: MachineCheckEnforcement;
    readonly maxAttempts: number;
    readonly onExhausted: MachineCheckOnExhausted;
  };
}

export type MachineCheckDefinition = MachineCheckDefinitionBase & (
  | { readonly executor: MachineCheckExecutor; readonly implementations?: never; readonly guidance?: never }
  | {
    readonly executor?: never;
    readonly implementations: readonly MachineCheckImplementation[];
    readonly guidance?: MachineCheckGuidance;
  }
);

export interface ResolvedMachineCheck extends MachineCheckReference {
  readonly appliedByDefault?: true;
  readonly enforcement: MachineCheckEnforcement;
  readonly maxAttempts: number;
  readonly onExhausted: MachineCheckOnExhausted;
  readonly definition: MachineCheckDefinition;
}

export interface MachineCheckFinding {
  readonly message: string;
  readonly path?: string;
  readonly line?: number;
}

export type MachineCheckFingerprint = readonly [number, number, number, number];
export type MachineCheckIdFingerprint = MachineCheckFingerprint
  | readonly [...MachineCheckFingerprint, ...MachineCheckFingerprint];

export interface MachineCheckBranch {
  readonly parallel: MachineCheckFingerprint;
  readonly occurrence: number;
  readonly branch: MachineCheckFingerprint;
}

export interface MachineCheckEvidence {
  readonly uses: string;
  /** Public alias when the original check ID is sensitive. */
  readonly displayUses?: string;
  /** Identity of a saved attempt whose private check ID could not be recovered. */
  readonly artifactCheckId?: MachineCheckIdFingerprint;
  readonly stepName: string;
  readonly artifactStepId?: MachineCheckFingerprint;
  readonly entrySequence: number;
  readonly branchAncestry?: readonly MachineCheckBranch[];
  /** Internal origin of a check added by the default edit policy. */
  readonly appliedByDefault?: true;
  readonly enforcement: MachineCheckEnforcement;
  readonly onExhausted: MachineCheckOnExhausted;
  readonly status: MachineCheckStatus;
  readonly attempt: number;
  readonly artifactSequence: number;
  readonly maxAttempts: number;
  readonly exhausted: boolean;
  readonly continuedAfterExhaustion: boolean;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly findings: readonly MachineCheckFinding[];
  /** Internal link to the guidance of the definition that produced this attempt. */
  readonly definitionGuidance?: {
    readonly fingerprint: MachineCheckFingerprint;
    readonly content?: MachineCheckGuidance;
  };
  /** Internal fingerprint of the sources read for a required builtin PASS. */
  readonly sourceFingerprint?: string;
  /** The fingerprint also binds the comparison tree used by a diff-sensitive builtin. */
  readonly sourceFingerprintUsesTaskDiff?: true;
  /** File extensions bound to the executor that produced this fingerprint. */
  readonly sourceExtensions?: readonly string[];
  readonly reason?: string;
  readonly exitCode?: number | null;
  readonly resultPath?: string;
  readonly inputPath?: string;
  readonly stdoutPath?: string;
  readonly stderrPath?: string;
  readonly summaryPath?: string;
}
