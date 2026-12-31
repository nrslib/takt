import { FileAsyncLock } from '../daemon/lock.js';
import { assertGoalAgreementLockPath, assertGoalFilePath } from './goal-paths.js';

const SUMMARY_PUBLICATION = 'summary-publication';

// 合意の保存と、その合意に基づく外部PR操作を同じ境界で直列化する。
export async function withGoalAgreementLock<T>(
  cwd: string, goalId: string, signal: AbortSignal | undefined, action: () => Promise<T>, purpose?: typeof SUMMARY_PUBLICATION,
): Promise<T> {
  const path = await assertGoalAgreementLockPath(cwd, goalId);
  const ownership = purpose === undefined ? { pauseAcquisitionTimeoutFor: SUMMARY_PUBLICATION } : { ownerPurpose: purpose };
  return new FileAsyncLock().exclusiveWithAcquisitionTimeout(path, async () => {
    await assertGoalFilePath(cwd, goalId);
    signal?.throwIfAborted();
    return action();
  }, {
    signal: signal ?? new AbortController().signal, timeoutMs: 5000, ...ownership,
  });
}
