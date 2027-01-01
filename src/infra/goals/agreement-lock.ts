import { FileAsyncLock, type MeasureSaveWrite } from '../daemon/lock.js';
import { withDaemonStorageDiagnostics } from '../daemon/diagnostics.js';
import { getGlobalConfigDir } from '../config/paths.js';
import { assertGoalAgreementLockPath, assertGoalFilePath } from './goal-paths.js';

// 合意の保存と、その合意に基づく外部PR操作を同じ境界で直列化する。
export async function withGoalAgreementLock<T>(cwd: string, goalId: string, signal: AbortSignal | undefined,
  action: (measureWrite: MeasureSaveWrite) => Promise<T>, retryAcquisition?: true): Promise<T> {
  const path = await assertGoalAgreementLockPath(cwd, goalId);
  const lock = new FileAsyncLock();
  const lockSignal = signal ?? new AbortController().signal;
  const apply = async (measureWrite: MeasureSaveWrite) => {
    await assertGoalFilePath(cwd, goalId);
    lockSignal.throwIfAborted();
    return action(measureWrite);
  };
  if (retryAcquisition !== true) {
    return lock.exclusiveWithAcquisitionTimeout(path, apply, { signal: lockSignal, timeoutMs: 5000 });
  }
  return withDaemonStorageDiagnostics(getGlobalConfigDir, (diagnosticWriter) => lock.save([path], {
    signal: lockSignal, operation: 'goal-agreement', acquisitionOnly: true, recoverCommittedReleaseIo: true, diagnosticWriter,
  }, async (attempt) => {
    const value = await apply(attempt.measureWrite);
    attempt.markCommitted();
    return value;
  }));
}
