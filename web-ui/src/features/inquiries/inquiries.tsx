import { RELEASE_UNCONFIRMED_LABEL } from '../../shared/acceptance.js';
import { useId, useRef, useState } from 'react';
import type { Inquiry } from '../../../../src/features/web-ui/director-api.js';
import { DrawerCard } from '../../shared/drawer-card.js';
import { MarkdownView, markdownPreview } from '../../shared/markdown-view.js';
import { canRecheck, canRelease, canRetry, canSubmit, isUnresolved, useDirectorOperations, type Submission } from '../../shared/operations.js';

type Report = '' | 'completed' | 'unable';
type Answer = { text: string; report: Report };
type SentAnswer = { number: number; time: number };
type Notice = { id: string; message: string; answer: SentAnswer };
type AnswerResults = { nextNumber: number; pending: ReadonlyMap<string, SentAnswer>; notices: readonly Notice[] };

const EMPTY_ANSWER: Answer = { text: '', report: '' };
const INQUIRY_KINDS = ['question', 'operation'] as const;
const SEND_TIME = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit' });

function answerLabel(answer: SentAnswer): string {
  return `回答 #${answer.number} · ${SEND_TIME.format(answer.time)}`;
}

export function useInquiryAnswers({ inquiries, visible, refresh, operationIds }: {
  inquiries: readonly Inquiry[];
  visible: boolean;
  refresh: () => void;
  operationIds: boolean;
}) {
  const [answers, setAnswers] = useState<ReadonlyMap<string, Answer>>(() => new Map());
  const [results, setResults] = useState<AnswerResults>(() => ({ nextNumber: 1, pending: new Map(), notices: [] }));
  const { submissions, submit, recheck, retry, release } = useDirectorOperations(refresh, operationIds);
  const visibleIds = new Set(inquiries.map(({ id }) => id));
  const offList = [...submissions].filter(([id, submission]) => !visibleIds.has(id) && isUnresolved(submission));
  const notices = results.notices.filter(({ id }) => !visibleIds.has(id));
  const lastNotices = new Map(results.notices.map((notice) => [notice.id, notice]));

  function changeAnswer(id: string, answer: Answer): void {
    setAnswers((current) => new Map(current).set(id, answer));
  }

  async function submitAnswer(inquiry: Inquiry, answer: Answer): Promise<void> {
    if (!visible || !visibleIds.has(inquiry.id) || !canSubmit(submissions.get(inquiry.id))) return;
    const text = answer.text.trim();
    if (inquiry.kind === 'question' ? text === '' : answer.report === '') return;
    const time = Date.now();
    setResults((current) => current.pending.has(inquiry.id) ? current : {
      nextNumber: current.nextNumber + 1,
      pending: new Map(current.pending).set(inquiry.id, { number: current.nextNumber, time }),
      notices: current.notices,
    });
    const result = await submit(inquiry.id, {
      kind: 'inquiry', inquiry: inquiry.id, text: text === '' ? undefined : text,
      report: inquiry.kind === 'operation' && answer.report !== '' ? answer.report : undefined,
    });
    recordResult(inquiry.id, result?.phase);
  }

  async function recheckAnswer(id: string): Promise<void> {
    if (!visible) return;
    const result = await recheck(id);
    recordResult(id, result?.phase);
  }

  async function retryAnswer(id: string): Promise<void> {
    if (!visible) return;
    recordResult(id, (await retry(id))?.phase);
  }

  function releaseAnswer(id: string): void {
    if (visible && release(id)) recordResult(id, 'released');
  }

  function recordResult(id: string, phase: Submission['phase'] | 'released' | undefined): void {
    if (phase === 'completed') {
      setAnswers((current) => {
        const next = new Map(current);
        next.delete(id);
        return next;
      });
    }
    if (phase !== 'completed' && phase !== 'failed' && phase !== 'rejected' && phase !== 'released') return;
    setResults((current) => {
      const answer = current.pending.get(id);
      if (answer === undefined) return current;
      const pending = new Map(current.pending);
      pending.delete(id);
      const notices = phase === 'rejected' || phase === 'released' ? current.notices : [...current.notices, {
        id, answer, message: phase === 'completed' ? '回答が保存されました。' : '回答は保存されませんでした。',
      }];
      return { ...current, pending, notices };
    });
  }

  return {
    completedNotices: notices,
    offList,
    pending: results.pending,
    recheckAnswer,
    retryAnswer,
    releaseAnswer,
    detail(inquiry: Inquiry) {
      const listed = visibleIds.has(inquiry.id);
      const submission = submissions.get(inquiry.id);
      const pending = results.pending.get(inquiry.id);
      const recorded = lastNotices.get(inquiry.id);
      const settled = submission?.phase === 'completed' || submission?.phase === 'failed';
      return {
        listed,
        available: listed || submission !== undefined && isUnresolved(submission),
        status: recorded?.message,
        props: {
          inquiry,
          answer: answers.get(inquiry.id) ?? EMPTY_ANSWER,
          answerNumber: pending?.number ?? (settled ? recorded?.answer.number : undefined) ?? results.nextNumber,
          submission,
          onChange: (answer: Answer) => changeAnswer(inquiry.id, answer),
          onAnswer: (answer: Answer) => void submitAnswer(inquiry, answer),
          onRecheck: () => void recheckAnswer(inquiry.id),
          onRetry: operationIds && canRetry(submission) ? () => void retryAnswer(inquiry.id) : undefined,
          onRelease: canRelease(submission) ? () => releaseAnswer(inquiry.id) : undefined,
        },
      };
    },
    operationIds,
  };
}

export function inquiryKindLabel(kind: Inquiry['kind']): string {
  return kind === 'operation' ? '操作依頼' : '質問';
}

export function Inquiries({ inquiries, inventoryAvailable, onOpen }: {
  inquiries: readonly Inquiry[];
  inventoryAvailable: boolean;
  onOpen: (inquiry: Inquiry, opener: HTMLButtonElement) => void;
}) {
  return <section className="inbox-section" aria-labelledby="inquiry-list-title">
    <h3 id="inquiry-list-title">回答待ち</h3>
    {inventoryAvailable && inquiries.length === 0 && <p className="small">回答待ちの問い合わせはありません。</p>}
    {INQUIRY_KINDS.map((kind) => {
      const members = inquiries.filter((inquiry) => inquiry.kind === kind);
      return members.length > 0 && <section key={kind}>
        <h4>{inquiryKindLabel(kind)}</h4>
        <ul className="drawer-cards">
          {members.map((inquiry) => <DrawerCard key={inquiry.id} title={markdownPreview(inquiry.body) || inquiryKindLabel(kind)}
            onOpen={(opener) => onOpen(inquiry, opener)}>
            {inquiry.source !== undefined && <span className="small">{inquiry.source}</span>}
          </DrawerCard>)}
        </ul>
      </section>;
    })}
  </section>;
}

export function InquiryResults({ answers }: { answers: ReturnType<typeof useInquiryAnswers> }) {
  const { offList, completedNotices, pending, operationIds, recheckAnswer, retryAnswer, releaseAnswer } = answers;
  if (offList.length === 0 && completedNotices.length === 0) return null;
  return <section className="inbox-section" aria-label="送信した回答">
    {offList.map(([id, submission]) => {
      const answer = pending.get(id);
      const label = answer === undefined ? undefined : answerLabel(answer);
      return (
        <div key={id} className="actions" role="group" aria-label={label}>
          <div>
            {label !== undefined && <p className="small">{label}</p>}
            <p className="small" role="status">{submission.message}</p>
          </div>
          {canRecheck(submission) && <button type="button" onClick={() => void recheckAnswer(id)}>結果を確認</button>}
          {operationIds && canRetry(submission) && <button type="button" onClick={() => void retryAnswer(id)}>同じ回答を再試行</button>}
          {canRelease(submission) && <button type="button" onClick={() => releaseAnswer(id)}>{RELEASE_UNCONFIRMED_LABEL}</button>}
        </div>
      );
    })}
    {completedNotices.map(({ answer, message }) => <p key={answer.number} className="small" role="status">
      {answerLabel(answer)} · {message}
    </p>)}
  </section>;
}

export function InquiryDetail({ inquiry, listed, answer, answerNumber, submission, onChange, onAnswer, onRecheck, onRetry, onRelease, onConsult }: {
  inquiry: Inquiry;
  listed: boolean;
  answer: Answer;
  answerNumber: number;
  submission: Submission | undefined;
  onChange: (answer: Answer) => void;
  onAnswer: (answer: Answer) => void;
  onConsult?: () => void;
  onRecheck: () => void;
  onRetry?: () => void;
  onRelease?: () => void;
}) {
  const reply = useRef<HTMLTextAreaElement>(null);
  const answerId = useId();
  const reportId = useId();
  const operation = inquiry.kind === 'operation';
  return (
    <div className="inquiry-detail">
      {inquiry.source !== undefined && <p className="small">{inquiry.source}</p>}
      <div className="inquiry-body">
        <MarkdownView text={inquiry.body} copyCodeBlocks={operation} />
        {onConsult !== undefined && <button type="button" className="inquiry-consult" onClick={onConsult}>担当Managerに相談</button>}
      </div>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!operation && answer.text.trim() === '') reply.current?.focus();
        else onAnswer(answer);
      }}>
        {operation ? (
          <div>
            <label htmlFor={reportId}>結果 </label>
            <select id={reportId} required value={answer.report} onChange={({ currentTarget: { value } }) => {
              if (value === '' || value === 'completed' || value === 'unable') onChange({ ...answer, report: value });
            }}>
              <option value="">選択してください</option><option value="completed">完了</option><option value="unable">実施できない</option>
            </select>
          </div>
        ) : (inquiry.options?.length ?? 0) > 0 && (
          <div className="scope">{inquiry.options?.map((option, index) => (
            <button type="button" key={`${index}:${option}`} onClick={() => {
              onChange({ ...answer, text: option });
              reply.current?.focus();
            }}>{option}</button>
          ))}</div>
        )}
        <div>
          <label htmlFor={answerId}>{operation ? '補足' : '回答'}</label>
          <textarea id={answerId} ref={reply} rows={2} required={!operation} value={answer.text}
            onChange={(event) => onChange({ ...answer, text: event.currentTarget.value })} />
        </div>
        <div className="actions">
          <button type="submit" className="primary" disabled={!listed || !canSubmit(submission)}>回答を送信</button>
          <span className="small">回答 #{answerNumber}</span>
        </div>
        {canRecheck(submission) && <button type="button" onClick={onRecheck}>結果を確認</button>}
        {onRetry !== undefined && <button type="button" onClick={onRetry}>同じ回答を再試行</button>}
        {onRelease !== undefined && <button type="button" onClick={onRelease}>{RELEASE_UNCONFIRMED_LABEL}</button>}
        <p className="small" role="status">{submission?.message}</p>
      </form>
      <div className="inquiry-body">
        {inquiry.recommendation !== undefined && <section><h3>推奨回答</h3><MarkdownView text={inquiry.recommendation} /></section>}
        {inquiry.operation !== undefined && <details>
          <summary>依頼の詳細</summary>
          <section><h3>{inquiry.operation.toolName}</h3><pre>{inquiry.operation.args}</pre></section>
        </details>}
        {inquiry.objective !== undefined && <details>
          <summary>対象ゴール</summary><MarkdownView text={inquiry.objective} />
        </details>}
      </div>
    </div>
  );
}
