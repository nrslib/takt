import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

const SLOW_REQUEST_MS = 2_000;
const PENDING_REQUEST_MS = 4_500;
const MAX_ACTIVE_TIMINGS = 256;
const requestTiming = new AsyncLocalStorage<IpcRequestTiming | undefined>();
let activeTimings = 0;

export type IpcTimingOutput = (line: string) => void;

type TimingStage =
  | 'dispatcherQueued' | 'dispatcherReadStarted' | 'conversationQueued' | 'conversationStarted' | 'conversationStateRead'
  | 'projectionStarted' | 'projectionFinished' | 'notificationHistoryRead' | 'turnHistoryRead' | 'snapshotCaptured'
  | 'eventStoreLockRequested' | 'eventStoreLockAcquired' | 'eventStoreIndexUpdated'
  | 'operationFailed' | 'responseQueued' | 'responseWriteStarted' | 'responseWritten' | 'transferQueued' | 'transferWriteStarted';

type CompletionEvent = 'request_disconnected' | 'response_sent' | 'response_failed' | 'response_dropped'
  | 'transfer_finished' | 'transfer_failed' | 'transfer_dropped';

type TimingRecord = { event: 'enabled'; pid: number; slowMs: number; pendingMs: number }
  | { event: 'pending' | CompletionEvent; method: string; requestIdHash: string; elapsedMs: number; stagesMs: Partial<Record<TimingStage, number>> };

function timingLine(data: TimingRecord): string {
  return `${JSON.stringify({ at: new Date().toISOString(), ...data })}\n`;
}

export function announceIpcTiming(output: IpcTimingOutput): void {
  output(timingLine({ event: 'enabled', pid: process.pid, slowMs: SLOW_REQUEST_MS, pendingMs: PENDING_REQUEST_MS }));
}

export function currentIpcTiming(): IpcRequestTiming | undefined {
  return requestTiming.getStore();
}

export class IpcRequestTiming {
  private readonly stagesMs: Partial<Record<TimingStage, number>> = {};
  private readonly pending: ReturnType<typeof setTimeout>;
  private readonly requestIdHash: string;
  private finished = false;

  static start(method: string, requestId: string, dispatchStartedAt: number,
    output: IpcTimingOutput, onFinish: (timing: IpcRequestTiming) => void): IpcRequestTiming | undefined {
    if (activeTimings >= MAX_ACTIVE_TIMINGS) return undefined;
    const timing = new IpcRequestTiming(method, requestId, dispatchStartedAt, output, onFinish);
    activeTimings++;
    return timing;
  }

  private constructor(private readonly method: string, requestId: string, private readonly dispatchStartedAt: number,
    private readonly output: IpcTimingOutput, private readonly onFinish: (timing: IpcRequestTiming) => void) {
    this.requestIdHash = createHash('sha256').update(requestId).digest('hex').slice(0, 16);
    this.pending = setTimeout(() => this.report('pending'), Math.max(0, PENDING_REQUEST_MS - this.elapsed())).unref();
  }

  run<T>(action: () => T): T {
    return requestTiming.run(this, action);
  }

  runWithoutTracking<T>(action: () => T): T {
    return requestTiming.run(undefined, action);
  }

  mark(stage: TimingStage): void {
    if (!this.finished) this.stagesMs[stage] = Math.round(this.elapsed());
  }

  finish(event: CompletionEvent): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.pending);
    activeTimings--;
    this.onFinish(this);
    if (this.elapsed() >= SLOW_REQUEST_MS) this.report(event);
  }

  private elapsed(): number {
    return performance.now() - this.dispatchStartedAt;
  }

  private report(event: 'pending' | CompletionEvent): void {
    this.output(timingLine({ event, method: this.method, requestIdHash: this.requestIdHash,
      elapsedMs: Math.round(this.elapsed()), stagesMs: this.stagesMs }));
  }
}
