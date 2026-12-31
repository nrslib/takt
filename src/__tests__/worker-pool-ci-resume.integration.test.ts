import { expect, it, vi } from 'vitest';
import { doubles, prepareMergeRetry } from './helpers/worker-pool-runtime-fixture.js';
import { TaskDispatcher } from '../features/daemon/taskDispatcher.js';
import { BuiltinWorkerAdapter } from '../infra/worker-pool/builtinWorkerAdapter.js';
import { BuiltinProjectRuntime } from '../features/workerPool/builtinProjectRuntime.js';
import { deferred } from './helpers/controlledDaemon.js';
import { TaskExecutionSupersededError } from '../infra/task/taskExecutionOwnership.js';

it('旧実行の終了通知が再開予約の直後に届いても1枠で別プロジェクトと再試行を同時実行しない', async () => {
  const { pending, running } = prepareMergeRetry();
  const stop = new AbortController();
  const finished = deferred<void>();
  const current = deferred<{ runSlug: string; completion: { success: boolean; interrupted: boolean } }>();
  doubles.execute.mockImplementationOnce(async (_task, _runner, _cwd, _options, { ciSlot, abortSignal }) => {
    ciSlot.release();
    await ciSlot.acquire(AbortSignal.any([abortSignal, stop.signal]));
    throw new TaskExecutionSupersededError('old');
  }).mockReturnValueOnce(current.promise);
  const other = vi.fn(async () => ({ kind: 'started' as const }));
  let finishOther!: () => void;
  let interruptResume = false;
  const errors = vi.fn();
  const pool = new TaskDispatcher({
    projects: async () => ['/project', '/other'], wake: vi.fn(), onError: errors,
    workers: [new BuiltinWorkerAdapter({ name: 'builtin', kind: 'builtin', concurrency: 1 })],
    factory: { create(cwd, done) {
      if (cwd === '/other') {
        finishOther = () => done('b');
        return {
          inspect: async () => ({ available: true, concurrency: 1, tasks: [{ taskName: 'b', mergeTask: false }] }),
          start: other, setWaitingReasons: async () => ({ kind: 'updated' }), close: async () => {},
        };
      }
      const runtime = new BuiltinProjectRuntime(cwd, name => { done(name); finished.resolve(); }, errors);
      return {
        inspect: () => runtime.inspect(), close: () => runtime.close(),
        setWaitingReasons: reasons => runtime.setWaitingReasons(reasons),
        start: async (name, worker) => {
          if (interruptResume) {
            interruptResume = false;
            doubles.records.mockReturnValue([pending]);
            stop.abort();
            await finished.promise;
          }
          return runtime.start(name, worker);
        },
      };
    } },
  });
  try {
    await pool.dispatch();
    doubles.records.mockReturnValue([running('old')]);
    interruptResume = true;
    await pool.dispatch();
    expect(other).toHaveBeenCalledExactlyOnceWith('b', 'builtin');
    expect(doubles.execute).toHaveBeenCalledOnce();
    expect(errors).not.toHaveBeenCalled();
    finishOther();
    await pool.dispatch();
    expect(doubles.execute).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledOnce();
  } finally {
    current.resolve({ runSlug: 'retry', completion: { success: true, interrupted: false } });
    await pool.close();
  }
});
