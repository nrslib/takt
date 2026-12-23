import { RELEASE_UNCONFIRMED_LABEL } from './acceptance.js';

export type PendingOperation = {
  key: string;
  label: string;
  message: string;
  recheck?: () => void;
  retry?: () => void;
  refreshList?: () => void;
  release?: () => void;
};

export function PendingOperations({ title, operations, resultLabel, retryLabel }: {
  title: string;
  operations: readonly PendingOperation[];
  resultLabel: string;
  retryLabel: string;
}) {
  if (operations.length === 0) return null;
  return <details className="pending-operations">
    <summary>{title} ({operations.length})</summary>
    <ul>
      {operations.map(({ key, label, message, recheck, retry, release, refreshList }) => <li key={key}>
        <p role="status">{label} · {message}</p>
        <div className="scope">
          {recheck !== undefined && <button type="button" aria-label={`${label} · ${resultLabel}`} onClick={recheck}>{resultLabel}</button>}
          {retry !== undefined && <button type="button" aria-label={`${label} · ${retryLabel}`} onClick={retry}>{retryLabel}</button>}
          {refreshList && <button type="button" onClick={refreshList}>登録案を再取得</button>}
          {release !== undefined && <button type="button" aria-label={`${label} · ${RELEASE_UNCONFIRMED_LABEL}`}
            onClick={release}>{RELEASE_UNCONFIRMED_LABEL}</button>}
        </div>
      </li>)}
    </ul>
  </details>;
}
