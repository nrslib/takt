import { useEffect, useState, type RefObject } from 'react';
import { getDirectorGoalSpecifications } from '../../../public/api.js';
import type { DisplaySpecifications } from '../../../../src/features/web-ui/director-api.js';
import { SpecificationButtons } from '../../shared/specification-buttons.js';

type ReadState = { kind: 'loading' } | { kind: 'loaded'; specifications?: DisplaySpecifications } | { kind: 'failed' } | { kind: 'outdated' };

export function SavedGoalSpecifications({ goalId, acceptanceCriteriaVersion, fallbackFocus, refresh }: {
  goalId: string;
  acceptanceCriteriaVersion?: number;
  fallbackFocus: RefObject<HTMLElement | null>;
  refresh: () => void;
}) {
  const [state, setState] = useState<ReadState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void getDirectorGoalSpecifications(goalId, controller.signal, acceptanceCriteriaVersion).then(({ specifications }) => {
      if (!controller.signal.aborted) setState({ kind: 'loaded', specifications });
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      const outdated = error instanceof Error && 'status' in error && error.status === 412;
      setState({ kind: outdated ? 'outdated' : 'failed' });
    });
    return () => controller.abort();
  }, [goalId, acceptanceCriteriaVersion, attempt]);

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
  return state.specifications === undefined ? null : <SpecificationButtons specifications={state.specifications} fallbackFocus={fallbackFocus} />;
}
