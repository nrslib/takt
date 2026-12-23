import { FileAsyncLock, type MeasureSaveWrite } from '../daemon/lock.js';
import { assertGoalAgreementLockPath, assertGoalFilePath } from './goal-paths.js';

// 合意の保存と、その合意に基づく外部PR操作を同じ境界で直列化する。
export async function withGoalAgreementLock<T>(cwd: string, goalId: string, signal: AbortSignal | undefined,
  action: (measureWrite: MeasureSaveWrite) => Promise<T>): Promise<T> {
  const path = await assertGoalAgreementLockPath(cwd, goalId);
  return new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, async (measureWrite) => {
    await assertGoalFilePath(cwd, goalId);
    signal?.throwIfAborted();
    return action(measureWrite);
  }, {
    signal: signal ?? new AbortController().signal, timeoutMs: 5000,
  });
}
