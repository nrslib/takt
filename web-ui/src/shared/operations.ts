import { useEffect, useRef, useState } from 'react';
import { getDirectorOperation, sendDirectorCommand } from '../../public/api.js';
import type { DirectorCommand, OperationReceipt } from '../../../src/features/web-ui/director-api.js';
import { acceptanceReference, checkAcceptance, confirmReleaseWithoutReceipt, isDefinitiveRejection, prepareSubmission, UNCONFIRMED_ACCEPTANCE, type AcceptanceReference } from './acceptance.js';
import { REFRESH_INTERVAL_MS } from './poll-while-visible.js';

type OperationCommand = Exclude<DirectorCommand, { kind: 'message' | 'create-proposal' | 'interrupt-response' }>;
type Result = { phase: 'failed' | 'completed' | 'rejected'; message: string }
  | { phase: 'unconfirmed'; message: string; receipt: OperationReceipt }
  | { phase: 'acceptance-unconfirmed'; message: string; command: OperationCommand };
export type Submission = { phase: 'sending' | 'checking-acceptance'; message: string }
  | { phase: 'checking'; message: string; receipt: OperationReceipt } | Result;
type Request = { kind: 'send'; command: OperationCommand; retry?: true }
  | { kind: 'check-acceptance'; command: OperationCommand; reference: AcceptanceReference }
  | { kind: 'check-result'; receipt: OperationReceipt };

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

export function useDirectorOperations(refresh: () => void, operationIds: boolean) {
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
    let receipt = request.kind === 'check-result' ? request.receipt : undefined;
    try {
      if (request.kind === 'send') {
        record(key, { phase: 'sending', message: '送信中' });
        const received = await sendDirectorCommand(request.command);
        if (received.status !== 'pending') throw new Error('処理の受付を確認できません。');
        receipt = received;
      } else if (request.kind === 'check-acceptance') {
        record(key, { phase: 'checking-acceptance', message: '送信の受付を確認しています。' });
        const verified = await checkAcceptance(request.reference, signal);
        if (verified?.status !== 'pending') throw new Error(UNCONFIRMED_ACCEPTANCE);
        receipt = verified;
      }
      if (receipt === undefined || signal.aborted) return undefined;
      const accepted = receipt;
      const result = await confirm(accepted, request.kind !== 'send', signal, (message) => {
        if (!signal.aborted) record(key, { phase: 'checking', receipt: accepted, message });
      });
      if (signal.aborted) return undefined;
      record(key, result);
      refresh();
      return result;
    } catch (error) {
      if (signal.aborted) return undefined;
      const message = errorMessage(error);
      const result: Result = receipt !== undefined ? { phase: 'unconfirmed', message, receipt }
        : request.kind === 'check-result' || request.kind === 'send' && !request.retry && isDefinitiveRejection(error)
          ? { phase: 'rejected', message }
          : { phase: 'acceptance-unconfirmed', message: UNCONFIRMED_ACCEPTANCE, command: request.command };
      record(key, result);
      return result;
    } finally {
      active.current.delete(key);
    }
  }

  function submit(key: string, command: OperationCommand): Promise<Result | undefined> {
    const previous = submissions.get(key);
    if (!canSubmit(previous)) return Promise.resolve(undefined);
    return settle(key, { kind: 'send', command: prepareSubmission(command, operationIds) });
  }

  function recheck(key: string): Promise<Result | undefined> {
    const submission = submissions.get(key);
    if (submission?.phase === 'unconfirmed') return settle(key, { kind: 'check-result', receipt: submission.receipt });
    if (submission?.phase === 'acceptance-unconfirmed') {
      const reference = acceptanceReference(submission.command);
      if (reference !== undefined) return settle(key, { kind: 'check-acceptance', command: submission.command, reference });
    }
    return Promise.resolve(undefined);
  }

  function retry(key: string): Promise<Result | undefined> {
    const submission = submissions.get(key);
    return operationIds && submission?.phase === 'acceptance-unconfirmed' && submission.command.clientOperationId !== undefined
      ? settle(key, { kind: 'send', command: submission.command, retry: true }) : Promise.resolve(undefined);
  }

  function release(key: string): boolean {
    const submission = submissions.get(key);
    if (active.current.has(key) || !canRelease(submission) || !confirmReleaseWithoutReceipt()) return false;
    setSubmissions((current) => {
      if (current.get(key) !== submission) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
    return true;
  }

  return { submissions, submit, recheck, retry, release };
}

export function canSubmit(submission: Submission | undefined): boolean {
  return submission === undefined || submission.phase === 'failed' || submission.phase === 'rejected';
}

export function canRecheck(submission: Submission | undefined): boolean {
  return submission?.phase === 'unconfirmed' || canRetry(submission);
}

export function canRetry(submission: Submission | undefined): boolean {
  return submission?.phase === 'acceptance-unconfirmed' && submission.command.clientOperationId !== undefined;
}

export function canRelease(submission: Submission | undefined): boolean {
  return submission?.phase === 'acceptance-unconfirmed' && submission.command.clientOperationId === undefined;
}

export function isUnresolved(submission: Submission): boolean {
  return submission.phase === 'unconfirmed' || submission.phase === 'checking' || submission.phase === 'acceptance-unconfirmed'
    || submission.phase === 'checking-acceptance' || submission.phase === 'sending';
}
