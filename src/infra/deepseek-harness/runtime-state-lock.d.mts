export interface DeepSeekRuntimeStateFileLock {
  retain(): void;
}
export const DEEPSEEK_RUNTIME_BUSY_MESSAGE: string;
export const DEEPSEEK_CLEANUP_BLOCKED_MESSAGE: string;

export function withDeepSeekRuntimeStateFileLock<T>(
  stateDirectory: string,
  operation: (lock: DeepSeekRuntimeStateFileLock) => Promise<T>,
  options?: { deadline?: number },
): Promise<T>;

export function assertDeepSeekRuntimeCreationAllowedLocked(
  stateDirectory: string,
  ownerDirectory: string,
  parentPid: number,
  lock: DeepSeekRuntimeStateFileLock,
): Promise<void>;

export function validateDeepSeekRuntimeCleanup(
  stateDirectory: string,
  cleanupPaths: string[],
  cleanupConfirmationPath?: string,
  cleanupRoot?: string,
): { cleanupPaths: string[]; cleanupConfirmationPath?: string; cleanupRoot?: string };

export function cleanupDeepSeekRuntimeResources(
  stateDirectory: string,
  cleanupPaths: string[],
  cleanupConfirmationPath?: string,
  cleanupRoot?: string,
): Promise<void>;

/**
 * Acknowledge cleanup (`true`), report a live owned group (`false`), an unowned blocking barrier (`null`),
 * or the absence of both owner and receipt (`undefined`).
 */
export function acknowledgeDeepSeekRuntimeCleanup(
  stateDirectory: string,
  ownerDirectory: string,
  cleanupConfirmationPath: string,
): Promise<boolean | undefined | null>;

export function markDeepSeekCleanupBarrierLocked(
  stateDirectory: string,
  ownerDirectory: string,
  unregisteredRuntimePid?: number,
  unregisteredRuntimeCreatedAt?: number,
): Promise<void>;

export function publishDeepSeekStartupBarrierLocked(stateDirectory: string): Promise<void>;
export function releaseDeepSeekStartupBarrierLocked(stateDirectory: string): Promise<void>;

export function listWindowsProcesses(timeoutMs?: number): { pid: number; ppid: number; createdAt: number }[] | undefined;

export function collectWindowsDescendantPids(
  processes: { pid: number; ppid: number; createdAt: number }[],
  rootPid: number,
  rootCreatedAt: number,
): number[] | undefined;

export function isWindowsProcessTreeAlive(
  processes: { pid: number; ppid: number; createdAt: number }[],
  rootPid: number,
  rootCreatedAt: number,
): boolean | undefined;

export function classifyWindowsProcessWithoutCreationTime(
  processes: { pid: number; ppid: number; createdAt: number }[] | undefined,
  rootPid: number,
): boolean | undefined;

export function resolveWindowsProcessCreatedAt(pid: number, timeoutMs?: number): Promise<number | undefined>;

export function waitForDeepSeekRuntimeTreeExit(options: {
  probe: (remainingMs: number) => boolean | undefined;
  timeoutMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<boolean>;

export function planWindowsProcessTreeTermination(
  pid: number,
  runtime: { exitCode: number | null; signalCode: string | null } | null | undefined,
  runtimeCreatedAt: number | undefined,
  processes: { pid: number; ppid: number; createdAt: number }[] | undefined,
): { targets: number[]; alreadyDone: boolean } | null;
