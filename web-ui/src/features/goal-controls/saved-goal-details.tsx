import { useEffect, useState, type RefObject } from 'react';
import { getDirectorSavedGoalDetails } from '../../../public/api.js';
import type { SavedGoalDetails } from '../../../../src/features/web-ui/director-api.js';
import { pollWhileVisible } from '../../shared/poll-while-visible.js';
import { SpecificationButtons } from '../../shared/specification-buttons.js';

const SAVED_GOAL_DETAILS_REFRESH_MS = 15_000;
type ReadState = { kind: 'loading' } | { kind: 'loaded'; details: SavedGoalDetails } | { kind: 'failed' } | { kind: 'outdated' };

export function SavedGoalDetailsPanel({ goalId, acceptanceCriteriaVersion, fallbackFocus, refresh }: {
  goalId: string;
  acceptanceCriteriaVersion?: number;
  fallbackFocus: RefObject<HTMLElement | null>;
  refresh: () => void;
}) {
  const [state, setState] = useState<ReadState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => pollWhileVisible(async (signal) => {
    try {
      const details = await getDirectorSavedGoalDetails(goalId, signal, acceptanceCriteriaVersion);
      if (!signal.aborted) setState({ kind: 'loaded', details });
    } catch (error: unknown) {
      if (signal.aborted) return;
      const status = error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : undefined;
      if (status === 412) {
        setState({ kind: 'outdated' });
      } else if (status === undefined || status >= 500) {
        setState((current) => current.kind === 'loading' ? { kind: 'failed' } : current);
      } else {
        setState({ kind: 'failed' });
      }
    }
  }, SAVED_GOAL_DETAILS_REFRESH_MS), [goalId, acceptanceCriteriaVersion, attempt]);

  if (state.kind === 'loading') return <p className="small" role="status">仕様を読み込み中</p>;
  if (state.kind === 'outdated') return <div className="scope">
    <p className="small" role="status">最新のゴール情報を取得してから仕様を確認してください。</p>
    <button type="button" onClick={() => {
      fallbackFocus.current?.focus();
      refresh();
    }}>ゴール情報を再取得</button>
  </div>;
  if (state.kind === 'failed') return <div className="scope">
    <p className="small" role="status">ゴールの仕様を読み込めませんでした。</p>
    <button type="button" onClick={() => {
      fallbackFocus.current?.focus();
      setState({ kind: 'loading' });
      setAttempt((current) => current + 1);
    }}>仕様を再取得</button>
  </div>;
  const { specifications, pullRequest, trackingIssue } = state.details;
  return <>
    {(pullRequest !== undefined || trackingIssue !== undefined) && <div className="scope goal-reference-links">
      {pullRequest !== undefined && <a href={pullRequest.url} target="_blank" rel="noopener noreferrer">PR #{pullRequest.number}</a>}
      {trackingIssue !== undefined && <a href={trackingIssue.url} target="_blank" rel="noopener noreferrer">Issue #{trackingIssue.number}</a>}
    </div>}
    {specifications !== undefined && <SpecificationButtons specifications={specifications} fallbackFocus={fallbackFocus} />}
  </>;
}
