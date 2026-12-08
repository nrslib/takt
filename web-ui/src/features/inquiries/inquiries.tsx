import { useId, useMemo, useRef, useState, type Ref } from 'react';
import type { Inquiry } from '../../../../src/features/web-ui/director-api.js';
import { MarkdownView, markdownPreview } from '../../shared/markdown-view.js';
import { canSubmit, useDirectorOperations, type Submission } from '../../shared/operations.js';

type Report = '' | 'completed' | 'unable';
type Answer = { text: string; report: Report };
type Notice = { id: string; message: string };

const EMPTY_ANSWER: Answer = { text: '', report: '' };
const GROUPS = [['question', '質問'], ['operation', '操作依頼']] as const;

export function Inquiries({ inquiries, visible, headingRef, refresh }: {
  inquiries: readonly Inquiry[];
  visible: boolean;
  headingRef: Ref<HTMLHeadingElement>;
  refresh: () => void;
}) {
  const [answers, setAnswers] = useState<ReadonlyMap<string, Answer>>(() => new Map());
  const [openCards, setOpenCards] = useState<ReadonlySet<string>>(() => new Set());
  const [lastResult, setLastResult] = useState<Notice | null>(null);
  const { submissions, submit, recheck } = useDirectorOperations(refresh);
  const visibleIds = new Set(inquiries.map(({ id }) => id));
  const offList = [...submissions].filter(([id, submission]) => !visibleIds.has(id)
    && (submission.phase === 'unconfirmed' || submission.phase === 'checking'));
  const notice = lastResult !== null && !visibleIds.has(lastResult.id) ? lastResult.message : '';

  function changeAnswer(id: string, answer: Answer): void {
    setAnswers((current) => new Map(current).set(id, answer));
  }

  function toggleCard(id: string, open: boolean): void {
    setOpenCards((current) => {
      if (current.has(id) === open) return current;
      const next = new Set(current);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function submitAnswer(inquiry: Inquiry, answer: Answer): Promise<void> {
    if (!visible || !visibleIds.has(inquiry.id) || !canSubmit(submissions.get(inquiry.id))) return;
    const text = answer.text.trim();
    if (inquiry.kind === 'question' ? text === '' : answer.report === '') return;
    setLastResult(null);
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

  function recordResult(id: string, phase: Submission['phase'] | undefined): void {
    if (phase === 'completed') {
      setAnswers((current) => {
        const next = new Map(current);
        next.delete(id);
        return next;
      });
      setLastResult({ id, message: '回答が保存されました。' });
    } else if (phase === 'failed') {
      setLastResult({ id, message: '回答は保存されませんでした。' });
    }
  }

  return (
    <section id="inbox" aria-labelledby="inbox-title" hidden={!visible}>
      <header className="heading"><h1 id="inbox-title" tabIndex={-1} ref={headingRef}>Inbox</h1></header>
      <section className="inbox" id="inquiry-results" aria-label="送信した回答" hidden={offList.length === 0 && notice === ''}>
        {offList.map(([id, submission]) => (
          <div key={id} className="actions">
            <p className="small" role="status">{submission.phase === 'checking' ? '回答の結果を確認しています。' : '回答の結果を確認できませんでした。'}</p>
            <button type="button" disabled={submission.phase === 'checking'} onClick={() => void recheckAnswer(id)}>結果を確認</button>
          </div>
        ))}
        {notice !== '' && <p className="small" role="status">{notice}</p>}
      </section>
      <div className="inbox" id="inquiry-list">
        {inquiries.length === 0 && <p className="small">回答待ちの問い合わせはありません。</p>}
        {GROUPS.map(([kind, title]) => {
          const members = inquiries.filter((inquiry) => inquiry.kind === kind);
          return members.length > 0 && (
            <section key={kind} className="inquiry-section">
              <h2>{title}</h2>
              {members.map((inquiry) => (
                <InquiryCard key={inquiry.id} inquiry={inquiry} answer={answers.get(inquiry.id) ?? EMPTY_ANSWER}
                  open={openCards.has(inquiry.id)} onToggle={(open) => toggleCard(inquiry.id, open)}
                  submission={submissions.get(inquiry.id)} onChange={(answer) => changeAnswer(inquiry.id, answer)}
                  onAnswer={(answer) => void submitAnswer(inquiry, answer)} onRecheck={() => void recheckAnswer(inquiry.id)} />
              ))}
            </section>
          );
        })}
      </div>
    </section>
  );
}

function InquiryCard({ inquiry, open, answer, submission, onToggle, onChange, onAnswer, onRecheck }: {
  inquiry: Inquiry;
  open: boolean;
  answer: Answer;
  submission: Submission | undefined;
  onToggle: (open: boolean) => void;
  onChange: (answer: Answer) => void;
  onAnswer: (answer: Answer) => void;
  onRecheck: () => void;
}) {
  const reply = useRef<HTMLTextAreaElement>(null);
  const answerId = useId();
  const reportId = useId();
  const operation = inquiry.kind === 'operation';
  const title = useMemo(() => markdownPreview(inquiry.body), [inquiry.body]);
  return (
    <details className="inquiry" data-inquiry={inquiry.id} open={open} onToggle={(event) => onToggle(event.currentTarget.open)}>
      <summary><span>{title || (operation ? '操作依頼' : '質問')}</span></summary>
      {open && <div className="inquiry-body">
        <MarkdownView text={inquiry.body} />
        {inquiry.objective !== undefined && <section><h3>対象ゴール</h3><MarkdownView text={inquiry.objective} /></section>}
        {inquiry.recommendation !== undefined && <section><h3>推奨回答</h3><MarkdownView text={inquiry.recommendation} /></section>}
        {inquiry.operation !== undefined && <section><h3>{inquiry.operation.toolName}</h3><pre>{inquiry.operation.args}</pre></section>}
      </div>}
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
        <button type="submit" className="primary" disabled={!canSubmit(submission)}>回答を送信</button>
        {submission?.phase === 'unconfirmed' && <button type="button" onClick={onRecheck}>結果を確認</button>}
        <p className="small" role="status">{submission?.message}</p>
      </form>
    </details>
  );
}
