import { useEffect, useReducer, useState, type Ref } from 'react';
import {
  getDashboardConcurrency,
  getDashboardSettingsProjects,
  getSession,
  restartDashboardDaemon,
  saveDashboardConcurrency,
  type SettingsProject,
} from '../../../public/api.js';
import { SettingsYamlEditor } from './settings-yaml-editor.js';
import { TooltipHint } from '../../shared/tooltip-hint.js';

type Feedback = { kind: 'error' | 'success'; message: string };

export function DashboardSettings({ headingRef, onRestarted }: {
  headingRef: Ref<HTMLHeadingElement>;
  onRestarted: () => void;
}) {
  const [version, reload] = useReducer((current: number) => current + 1, 0);
  const [projects, setProjects] = useState<readonly SettingsProject[]>();
  const [project, setProject] = useState('');
  const [listError, setListError] = useState<string>();
  const [restarting, setRestarting] = useState(false);
  const [restartFeedback, setRestartFeedback] = useState<Feedback>();
  const [saving, setSaving] = useState(false);
  const [configVersion, reloadConfig] = useReducer((current: number) => current + 1, 0);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        await getSession(controller.signal);
        const { projects } = await getDashboardSettingsProjects(controller.signal);
        if (controller.signal.aborted) return;
        setProjects(projects);
        setProject(projects[0]?.id ?? '');
      } catch (error) {
        if (!controller.signal.aborted) setListError(errorMessage(error, 'プロジェクト一覧を読み込めませんでした。'));
      }
    })();
    return () => controller.abort();
  }, [version]);

  const projectName = projects?.find(({ id }) => id === project)?.name;

  async function restart() {
    if (restarting || saving) return;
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

  return <section className="dashboard-settings" aria-labelledby="settings-heading">
    <header className="heading"><h1 id="settings-heading" tabIndex={-1} ref={headingRef}>設定</h1></header>
    <div className="settings-content">
      <section className="settings-group" aria-labelledby="settings-global-heading">
        <h2 id="settings-global-heading">グローバル</h2>
        <div className="scope settings-yaml-actions">
          <SettingsYamlEditor file="config.yaml" project={null} scopeLabel="グローバル" disabled={saving || restarting} onSaved={reloadConfig} />
          <SettingsYamlEditor file="runtime.yaml" project={null} scopeLabel="グローバル" disabled={saving || restarting} />
        </div>
      </section>
      <section className="settings-group" aria-labelledby="settings-projects-heading">
        <h2 id="settings-projects-heading">プロジェクト</h2>
        {projects === undefined
          ? listError === undefined ? <p role="status">プロジェクトを読み込んでいます…</p> : <>
            <p role="alert">{listError}</p>
            <div><button type="button" onClick={() => { setListError(undefined); reload(); }}>再試行</button></div>
          </>
          : projects.length === 0 ? <p>登録済みのプロジェクトはありません。</p> : <>
            <select className="settings-project-picker" aria-labelledby="settings-projects-heading" value={project}
              disabled={saving || restarting} onChange={(event) => setProject(event.target.value)}>
              {projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
            {projectName !== undefined && <>
              <ProjectConcurrency key={`${project}:${configVersion}`} project={project} disabled={saving || restarting} onSaving={setSaving} />
              <div className="scope settings-yaml-actions" key={project}>
                <SettingsYamlEditor file="config.yaml" project={project} scopeLabel={projectName} disabled={saving || restarting} onSaved={reloadConfig} />
                <SettingsYamlEditor file="runtime.yaml" project={project} scopeLabel={projectName} disabled={saving || restarting} />
              </div>
            </>}
          </>}
      </section>
      <section className="settings-group" aria-labelledby="settings-daemon-heading">
        <div className="scope settings-hinted-heading">
          <h2 id="settings-daemon-heading">バックグラウンド処理</h2>
          <TooltipHint label="バックグラウンド処理の説明">
            TAKT の会話やタスクの割り当てを担当します。Web 画面を閉じても動き続けます。
          </TooltipHint>
        </div>
        <p id="settings-restart-description">起動時の設定を読み直します。再起動中はチャットの送信や進捗の更新が一時停止し、完了後にまた使えます。並列実行数は保存だけで反映されます。</p>
        <div><button type="button" aria-describedby="settings-restart-description" disabled={saving || restarting} onClick={() => { void restart(); }}>
          {restarting ? '再起動中…' : 'バックグラウンド処理を再起動'}
        </button></div>
        {restartFeedback !== undefined && <SettingsFeedback feedback={restartFeedback} />}
      </section>
    </div>
  </section>;
}

function ProjectConcurrency({ project, disabled, onSaving }: { project: string; disabled: boolean; onSaving: (saving: boolean) => void }) {
  const [version, reload] = useReducer((current: number) => current + 1, 0);
  const [settings, setSettings] = useState<{ concurrency: number | null; inputConcurrency: number }>();
  const saved = settings?.concurrency;
  const [draft, setDraft] = useState('');
  const [feedback, setFeedback] = useState<Feedback>();
  const concurrency = Number(draft);
  const canSave = saved !== undefined && concurrency !== saved && Number.isInteger(concurrency)
    && concurrency >= 1 && concurrency <= 10 && !disabled;

  useEffect(() => {
    const controller = new AbortController();
    void getDashboardConcurrency(project, controller.signal).then((settings) => {
      if (controller.signal.aborted) return;
      setSettings(settings);
      setDraft(String(settings.inputConcurrency));
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setFeedback({ kind: 'error', message: errorMessage(error, '設定を読み込めませんでした。') });
    });
    return () => controller.abort();
  }, [project, version]);

  async function save() {
    if (!canSave) return;
    onSaving(true);
    setFeedback(undefined);
    try {
      const result = await saveDashboardConcurrency(project, concurrency);
      setSettings({ concurrency: result.concurrency, inputConcurrency: result.concurrency });
      setDraft(String(result.concurrency));
      setFeedback({ kind: 'success', message: '保存しました。' });
    } catch (error) {
      setFeedback({ kind: 'error', message: errorMessage(error, '設定を保存できませんでした。') });
    } finally { onSaving(false); }
  }

  return <form className="settings-concurrency" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <label htmlFor="settings-concurrency">並列実行数</label>
    <p id="settings-concurrency-description">
      <code>.takt/config.yaml</code>{saved === null ? ` に未設定（適用値 ${settings?.inputConcurrency}）` : ''}
    </p>
    {saved === undefined
      ? feedback === undefined ? <p role="status">設定を読み込んでいます…</p>
        : <div><button type="button" onClick={() => { setFeedback(undefined); reload(); }}>再試行</button></div>
      : <div className="scope">
        <input id="settings-concurrency" type="number" required min={1} max={10} step={1} value={draft}
          disabled={disabled} aria-describedby="settings-concurrency-description"
          onChange={(event) => { setDraft(event.target.value); setFeedback(undefined); }} />
        <button className="primary" type="submit" disabled={!canSave}>保存</button>
      </div>}
    {feedback !== undefined && <SettingsFeedback feedback={feedback} />}
  </form>;
}

function SettingsFeedback({ feedback }: { feedback: Feedback }) {
  return <p className="settings-feedback" data-error={feedback.kind === 'error' ? '' : undefined}
    role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.message}</p>;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
