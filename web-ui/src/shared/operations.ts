import { useEffect, useRef, useState } from 'react';
import { getDirectorOperation, sendDirectorCommand } from '../../public/api.js';
import type { DirectorCommand, OperationReceipt } from '../../../src/features/web-ui/director-api.js';
import { REFRESH_INTERVAL_MS } from './poll-while-visible.js';

type OperationCommand = Exclude<DirectorCommand, { kind: 'message' | 'interrupt-response' }>;
type Result = { phase: 'failed' | 'completed' | 'rejected'; message: string }
  | { phase: 'unconfirmed'; message: string; receipt: OperationReceipt };
export type Submission = { phase: 'sending'; message: string }
  | { phase: 'checking'; message: string; receipt: OperationReceipt } | Result;
type Request = { command: OperationCommand } | { receipt: OperationReceipt };

const CONFIRMATION_TIMEOUT_MS = 60_000;
const CHECKING = '処理結果を確認しています。';

function waitForNextCheck(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    function done() {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    const timer = window.setTimeout(done, REFRESH_INTERVAL_MS);
    signal.addEventListener('abort', done, { once: true });
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTerminalLookupError(error: unknown): boolean {
  if (!(error instanceof Error) || !('status' in error) || typeof error.status !== 'number') return false;
  return error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

async function confirm(receipt: OperationReceipt, immediately: boolean, lifetime: AbortSignal,
  report: (message: string) => void): Promise<Result> {
  report(CHECKING);
  const deadline = new AbortController();
  const signal = AbortSignal.any([lifetime, deadline.signal]);
  const timeout = window.setTimeout(() => deadline.abort(), CONFIRMATION_TIMEOUT_MS);
  try {
    while (!signal.aborted) {
      if (!immediately) await waitForNextCheck(signal);
      immediately = false;
      if (signal.aborted) break;
      try {
        const result = await getDirectorOperation(receipt, signal);
        if (signal.aborted) break;
        switch (result.status) {
          case 'pending': report(CHECKING); break;
          case 'unconfirmed': return { phase: 'unconfirmed', message: result.message ?? '処理結果を確認できませんでした。', receipt };
          case 'failed': return { phase: 'failed', message: result.message || '処理に失敗しました。' };
          case 'saved':
          case 'completed': return { phase: 'completed', message: result.message || '完了しました。' };
        }
      } catch (error) {
        if (signal.aborted) break;
        if (isTerminalLookupError(error)) {
          return { phase: 'unconfirmed', message: `処理結果を確認できませんでした。 ${errorMessage(error)}`, receipt };
        }
        report('処理結果を取得できません。確認を続けています。');
      }
    }
    return { phase: 'unconfirmed', message: '制限時間内に処理結果を確認できませんでした。', receipt };
  } finally {
    window.clearTimeout(timeout);
  }
}

export function useDirectorOperations(refresh: () => void) {
  const [submissions, setSubmissions] = useState<ReadonlyMap<string, Submission>>(() => new Map());
  const active = useRef(new Map<string, AbortController>());

  useEffect(() => {
    const requests = active.current;
    return () => requests.forEach((request) => request.abort());
  }, []);

  function record(key: string, submission: Submission): void {
    setSubmissions((current) => new Map(current).set(key, submission));
  }

  async function settle(key: string, request: Request): Promise<Result | undefined> {
    if (active.current.has(key)) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    active.current.set(key, controller);
    let receipt = 'receipt' in request ? request.receipt : undefined;
    try {
      if ('command' in request) {
        record(key, { phase: 'sending', message: '送信中' });
        const received = await sendDirectorCommand(request.command);
        if (received.status !== 'pending') throw new Error('処理の受付を確認できません。');
        receipt = received;
      }
      if (receipt === undefined || signal.aborted) return undefined;
      const accepted = receipt;
      const result = await confirm(accepted, 'receipt' in request, signal, (message) => {
        if (!signal.aborted) record(key, { phase: 'checking', receipt: accepted, message });
      });
      if (signal.aborted) return undefined;
      record(key, result);
      refresh();
      return result;
    } catch (error) {
      if (signal.aborted) return undefined;
      const message = errorMessage(error);
      const result: Result = receipt === undefined ? { phase: 'rejected', message } : { phase: 'unconfirmed', message, receipt };
      record(key, result);
      return result;
    } finally {
      active.current.delete(key);
    }
  }

  function submit(key: string, command: OperationCommand): Promise<Result | undefined> {
    const previous = submissions.get(key);
    if (!canSubmit(previous)) return Promise.resolve(undefined);
    return settle(key, { command });
  }

  function recheck(key: string): Promise<Result | undefined> {
    const submission = submissions.get(key);
    return submission?.phase === 'unconfirmed' ? settle(key, { receipt: submission.receipt }) : Promise.resolve(undefined);
  }

  return { submissions, submit, recheck };
}

export function canSubmit(submission: Submission | undefined): boolean {
  return submission === undefined || submission.phase === 'failed' || submission.phase === 'rejected';
}
