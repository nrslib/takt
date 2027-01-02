import { FileAsyncLock, type MeasureSaveWrite } from '../daemon/lock.js';
import { withDaemonStorageDiagnostics } from '../daemon/diagnostics.js';
import { getGlobalConfigDir } from '../config/paths.js';
import { assertGoalAgreementLockPath, assertGoalFilePath } from './goal-paths.js';

const SUMMARY_PUBLICATION = 'summary-publication';

// 合意の保存と、その合意に基づく外部PR操作を同じ境界で直列化する。
export async function withGoalAgreementLock<T>(cwd: string, goalId: string, signal: AbortSignal | undefined,
  action: (measureWrite: MeasureSaveWrite) => Promise<T>, mode?: true | typeof SUMMARY_PUBLICATION): Promise<T> {
  const path = await assertGoalAgreementLockPath(cwd, goalId);
  const lock = new FileAsyncLock();
  const lockSignal = signal ?? new AbortController().signal;
  const apply = async (measureWrite: MeasureSaveWrite) => {
    await assertGoalFilePath(cwd, goalId);
    lockSignal.throwIfAborted();
    return action(measureWrite);
  };
  if (mode !== true) {
    const ownership = mode === SUMMARY_PUBLICATION ? { ownerPurpose: mode } : { pauseAcquisitionTimeoutFor: SUMMARY_PUBLICATION };
    return lock.exclusiveWithAcquisitionTimeout(path, apply, { signal: lockSignal, timeoutMs: 5000, ...ownership });
  }
  return withDaemonStorageDiagnostics(getGlobalConfigDir, (diagnosticWriter) => lock.save([path], {
    signal: lockSignal, operation: 'goal-agreement', pauseAcquisitionTimeoutFor: SUMMARY_PUBLICATION, acquisitionOnly: true, recoverCommittedReleaseIo: true, diagnosticWriter,
  }, async (attempt) => {
    const value = await apply(attempt.measureWrite);
    attempt.markCommitted();
    return value;
  }));
}
