import { useEffect, useReducer, useState, type Ref } from 'react';
import { getDashboardSettingsProjects, getSession, restartDashboardDaemon, type SettingsProject } from '../../../public/api.js';
import { SettingsYamlEditor } from './settings-yaml-editor.js';
import { TooltipHint } from '../../shared/tooltip-hint.js';

type Feedback = { kind: 'error' | 'success'; message: string };

export function DashboardSettings({ visible, headingRef, onRestarted }: {
  visible: boolean;
  headingRef: Ref<HTMLHeadingElement>;
  onRestarted: () => void;
}) {
  const [version, reload] = useReducer((current: number) => current + 1, 0);
  const [projects, setProjects] = useState<readonly SettingsProject[]>();
  const [sessionReady, setSessionReady] = useState(false);
  const [listError, setListError] = useState<string>();
  const [restarting, setRestarting] = useState(false);
  const [restartFeedback, setRestartFeedback] = useState<Feedback>();
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    void (async () => {
      try {
        await getSession(controller.signal);
        if (controller.signal.aborted) return;
        setSessionReady(true);
        const { projects } = await getDashboardSettingsProjects(controller.signal);
        if (controller.signal.aborted) return;
        setProjects(projects);
        setListError(undefined);
      } catch (error) {
        if (!controller.signal.aborted) setListError(errorMessage(error, 'プロジェクト一覧を読み込めませんでした。'));
      }
    })();
    return () => controller.abort();
  }, [visible, version]);

  async function restart() {
    if (!sessionReady || restarting || saving) return;
    setRestarting(true);
    setRestartFeedback(undefined);
    try {
      await restartDashboardDaemon();
      onRestarted();
      setRestartFeedback({ kind: 'success', message: 'バックグラウンド処理を再起動しました。' });
    } catch (error) {
      setRestartFeedback({ kind: 'error', message: errorMessage(error, 'バックグラウンド処理を再起動できませんでした。') });
    } finally { setRestarting(false); }
  }

  return <section className="dashboard-settings" aria-labelledby="settings-heading" hidden={!visible}>
    <header className="heading"><h1 id="settings-heading" tabIndex={-1} ref={headingRef}>設定</h1></header>
    <div className="settings-content">
      {listError !== undefined && <div className="scope">
        <SettingsFeedback feedback={{ kind: 'error', message: listError }} />
        <button type="button" onClick={() => { setListError(undefined); reload(); }}>再試行</button>
      </div>}
      <SettingsYamlEditor visible={visible} projects={projects} sessionReady={sessionReady}
        sessionError={!sessionReady && listError !== undefined} disabled={restarting} onSaving={setSaving} />
      <section className="settings-group" aria-labelledby="settings-daemon-heading">
        <div className="scope settings-hinted-heading">
          <h2 id="settings-daemon-heading">バックグラウンド処理</h2>
          <TooltipHint label="バックグラウンド処理の説明">
            TAKT の会話やタスクの割り当てを担当します。Web 画面を閉じても動き続けます。
          </TooltipHint>
        </div>
        <p id="settings-restart-description">起動時の設定を読み直します。再起動中はチャットの送信や進捗の更新が一時停止し、完了後にまた使えます。並列実行数は保存だけで反映されます。</p>
        <div><button type="button" aria-describedby="settings-restart-description" disabled={!sessionReady || saving || restarting} onClick={() => { void restart(); }}>
          {restarting ? '再起動中…' : 'バックグラウンド処理を再起動'}
        </button></div>
        {restartFeedback !== undefined && <SettingsFeedback feedback={restartFeedback} />}
      </section>
    </div>
  </section>;
}

function SettingsFeedback({ feedback }: { feedback: Feedback }) {
  return <p className="settings-feedback" data-error={feedback.kind === 'error' ? '' : undefined}
    role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.message}</p>;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
