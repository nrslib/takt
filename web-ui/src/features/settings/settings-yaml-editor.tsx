import { useEffect, useEffectEvent, useReducer, useRef, useState } from 'react';
import {
  getDashboardConcurrency, getDashboardSettingsYaml, saveDashboardSettingsYaml,
  type SettingsProject, type SettingsYamlFile, type SettingsYamlSnapshot,
} from '../../../public/api.js';
import { YamlFieldEditor } from './yaml-field-editor.js';

const FILES = ['config.yaml', 'runtime.yaml'] as const;

export function SettingsYamlEditor({ visible, projects, sessionReady, sessionError, disabled, onSaving }: {
  visible: boolean;
  projects: readonly SettingsProject[] | undefined;
  sessionReady: boolean;
  sessionError: boolean;
  disabled: boolean;
  onSaving: (saving: boolean) => void;
}) {
  const [file, setFile] = useState<SettingsYamlFile>('config.yaml');
  const [project, setProject] = useState<SettingsProject | null>(null);
  const [raw, setRaw] = useState(false);
  const [activeId, setActiveId] = useState<string>();
  const [version, reload] = useReducer((current: number) => current + 1, 0);
  const [{ snapshot, draft }, setDocument] = useState<{ snapshot?: SettingsYamlSnapshot; draft: string }>({ draft: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState(false);
  const [concurrency, setConcurrency] = useState<{ value: number } | { error: string }>();
  const readRequest = useRef<AbortController>(null);
  const projectId = project?.id ?? null;
  const projectUnavailable = project !== null && projects !== undefined && !projects.some(({ id }) => id === project.id);
  const dirty = snapshot !== undefined && draft !== snapshot.content;
  const locked = disabled || saving;
  const isClean = useEffectEvent(() => !dirty && !saving);

  useEffect(() => {
    if (!visible || !sessionReady || projectUnavailable || !isClean()) return;
    const controller = new AbortController();
    readRequest.current = controller;
    setError(undefined);
    setSaved(false);
    void getDashboardSettingsYaml(file, projectId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setDocument({ snapshot: result, draft: result.content });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setError(errorMessage(error, 'YAML を開けませんでした。'));
    });
    return () => controller.abort();
  }, [file, projectId, projectUnavailable, sessionReady, version, visible]);

  useEffect(() => {
    if (projectId === null || projectUnavailable || file !== 'config.yaml' || snapshot === undefined) return;
    const controller = new AbortController();
    setConcurrency(undefined);
    void getDashboardConcurrency(projectId, controller.signal).then(({ concurrency, inputConcurrency }) => {
      if (!controller.signal.aborted) setConcurrency(concurrency === null ? { value: inputConcurrency } : undefined);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setConcurrency({ error: errorMessage(error, '並列実行数を読み込めませんでした。') });
    });
    return () => controller.abort();
  }, [file, projectId, projectUnavailable, snapshot]);

  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty]);

  function reset() {
    readRequest.current?.abort();
    setDocument({ draft: '' });
    setError(undefined);
    setConflict(false);
    setSaved(false);
    setActiveId(undefined);
    setConcurrency(undefined);
    setRaw(false);
  }

  function changeTarget(nextFile: SettingsYamlFile, nextProject: SettingsProject | null) {
    if (locked || (nextFile === file && nextProject?.id === project?.id)) return;
    if (dirty && !window.confirm('保存していない変更を破棄して切り替えますか？')) return;
    reset();
    setFile(nextFile);
    setProject(nextProject);
  }

  async function save() {
    if (snapshot === undefined || !dirty || locked || conflict || projectUnavailable) return;
    setSaving(true);
    onSaving(true);
    setError(undefined);
    setSaved(false);
    try {
      const result = await saveDashboardSettingsYaml(file, projectId, { revision: snapshot.revision, content: draft });
      setDocument({ snapshot: result, draft: result.content });
      setSaved(true);
    } catch (error) {
      setConflict(error instanceof Error && 'status' in error && error.status === 409);
      setError(errorMessage(error, 'YAML を保存できませんでした。'));
    } finally {
      setSaving(false);
      onSaving(false);
    }
  }

  function edit(content: string) {
    readRequest.current?.abort();
    setDocument({ snapshot, draft: content });
    if (!conflict) setError(undefined);
    setSaved(false);
  }

  return <form className="settings-yaml-editor" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <div className="settings-yaml-toolbar">
      <div className="scope settings-yaml-target">
        <label className="sr-only" htmlFor="settings-yaml-target">設定の対象</label>
        <select id="settings-yaml-target" value={projectId ?? ''} disabled={locked} onChange={(event) => {
          const id = event.target.value;
          const target = projects?.find((candidate) => candidate.id === id);
          if (id === '' || target !== undefined) changeTarget(file, target ?? null);
        }}>
          <option value="">グローバル</option>
          {projectUnavailable && <option value={project.id} disabled>{project.name}（利用不可）</option>}
          {projects !== undefined && projects.length > 0 && <optgroup label="プロジェクト">
            {projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </optgroup>}
        </select>
        <div className="scope settings-yaml-files" role="group" aria-label="設定ファイル">
          {FILES.map((candidate) => <button key={candidate} type="button" aria-pressed={candidate === file}
            disabled={locked || projectUnavailable} onClick={() => changeTarget(candidate, project)}>{candidate}</button>)}
        </div>
      </div>
      <div className="scope settings-yaml-actions">
        <button type="button" disabled={snapshot === undefined || locked}
          onClick={() => setRaw(!raw)}>{raw ? '項目で編集' : 'YAML を直接編集'}</button>
        <button type="submit" className="primary" disabled={!dirty || locked || conflict || projectUnavailable}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
    </div>
    {snapshot === undefined
      ? <div className="settings-yaml-split">
          <section className="settings-yaml-pane" aria-label="設定項目">
            <h2>設定項目</h2>
            {error === undefined && !sessionError && !projectUnavailable && <p className="settings-yaml-loading" role="status">YAML を読み込んでいます…</p>}
          </section>
          <section className="settings-yaml-pane" aria-label="YAML"><h2>YAML</h2></section>
        </div>
      : <YamlFieldEditor source={draft} original={snapshot.content} activeId={activeId} disabled={locked || projectUnavailable}
          raw={raw} concurrency={concurrency} onSelect={setActiveId} onChange={edit} onEditRaw={() => setRaw(true)} />}
    {projectUnavailable && <p className="settings-feedback" data-error="" role="alert">このプロジェクトの設定は現在保存できません。</p>}
    {!projectUnavailable && (error !== undefined || saved) && <div className="scope">
      {error !== undefined && <p className="settings-feedback" data-error="" role="alert">{error}</p>}
      {saved && <p className="settings-feedback" role="status">保存しました。</p>}
      {(conflict || snapshot === undefined) && <button type="button" disabled={locked}
        onClick={() => { reset(); reload(); }}>{dirty ? '変更を破棄して読み直す' : '読み直す'}</button>}
    </div>}
  </form>;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
