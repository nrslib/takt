import { useEffect, useMemo, useReducer, useState, type Ref } from 'react';
import { isMap, parseDocument, type Document } from 'yaml';
import {
  getDashboardSettingsProjects, getSession, listEditableWorkflows, openEditableWorkflow, saveEditableWorkflow,
  type EditableWorkflow, type SettingsProject, type WorkflowEditorScope,
} from '../../../public/api.js';
import { WorkflowTree } from './components/workflow-tree.js';

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function toScope(value: string): WorkflowEditorScope {
  return value === '' ? { scope: 'global' } : { scope: 'project', project: value };
}

export function WorkflowEditorPage({ headingRef, visible }: {
  headingRef: Ref<HTMLHeadingElement>;
  visible: boolean;
}) {
  const [projects, setProjects] = useState<readonly SettingsProject[]>();
  const [scopeValue, setScopeValue] = useState('');
  const [target, setTarget] = useState<{ file: string; draft: boolean }>();
  const [saved, setSaved] = useState<EditableWorkflow>();
  const [content, setContent] = useState('');
  const [files, setFiles] = useState<readonly string[]>();
  const [name, setName] = useState('');
  const [mode, setMode] = useState<'fields' | 'yaml'>('fields');
  const [fileError, setFileError] = useState('');
  const [listError, setListError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [listVersion, reloadList] = useReducer((version: number) => version + 1, 0);
  const [fileVersion, reloadFile] = useReducer((version: number) => version + 1, 0);
  const ready = projects !== undefined;
  const dirty = saved !== undefined && (content !== saved.content || saved.revision === 'missing');
  const document = useMemo(() => parseDocument(content), [content]);
  const canUseFields = document.errors.length === 0 && isMap(document.contents);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    void (async () => {
      try {
        await getSession(controller.signal);
        const { projects } = await getDashboardSettingsProjects(controller.signal);
        if (!controller.signal.aborted) setProjects(projects);
      } catch (error) {
        if (!controller.signal.aborted) setListError(errorMessage(error, 'プロジェクトを読み込めませんでした。'));
      }
    })();
    return () => controller.abort();
  }, [visible, listVersion]);

  useEffect(() => {
    if (!visible || !ready) return;
    const controller = new AbortController();
    void listEditableWorkflows(toScope(scopeValue), controller.signal).then(({ files }) => {
      if (!controller.signal.aborted) { setFiles(files); setListError(''); }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setListError(errorMessage(error, 'Workflow を一覧表示できませんでした。'));
    });
    return () => controller.abort();
  }, [scopeValue, ready, visible, listVersion]);

  useEffect(() => {
    if (!visible || target === undefined || saved !== undefined) return;
    const controller = new AbortController();
    void openEditableWorkflow(toScope(scopeValue), target.file, target.draft, controller.signal).then((source) => {
      if (!controller.signal.aborted) { setSaved(source); setContent(source.content); }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setFileError(errorMessage(error, 'Workflow を開けませんでした。'));
    });
    return () => controller.abort();
  }, [target, scopeValue, saved, fileVersion, visible]);

  function changeTarget(next: typeof target, nextScope = scopeValue) {
    if (saving || (dirty && !window.confirm('保存していない変更を破棄しますか？'))) return;
    if (scopeValue !== nextScope) { setFiles(undefined); setListError(''); }
    setSaved(undefined);
    setSavedNotice(false);
    setConflict(false);
    setFileError('');
    setContent('');
    setScopeValue(nextScope);
    setTarget(next);
    setName('');
    setMode('fields');
  }

  function changeContent(next: string) {
    setContent(next);
    if (!conflict) setFileError('');
    setSavedNotice(false);
  }

  async function save() {
    if (saved === undefined || !dirty || saving || conflict) return;
    setSaving(true);
    setFileError('');
    try {
      const result = await saveEditableWorkflow(toScope(scopeValue), saved.file, { content, revision: saved.revision });
      setSaved(result);
      setContent(result.content);
      setSavedNotice(true);
      if (saved.revision === 'missing') {
        setTarget({ file: saved.file, draft: false });
        reloadList();
      }
    } catch (error) {
      setConflict(error instanceof Error && 'status' in error && error.status === 409);
      setFileError(errorMessage(error, 'Workflow を保存できませんでした。'));
    } finally {
      setSaving(false);
    }
  }

  function updateDocument(edit: (draft: Document) => void) {
    const draft = document.clone();
    edit(draft);
    changeContent(draft.toString());
  }

  return <section className="workflow-editor-page" hidden={!visible} aria-labelledby="workflow-editor-heading">
    <header className="heading"><h1 id="workflow-editor-heading" ref={visible ? headingRef : null} tabIndex={-1}>Workflow</h1></header>
    <div className="workflow-editor-layout">
      <aside className="workflow-editor-files" aria-label="Workflow 一覧">
        <label htmlFor="workflow-scope">保存先</label>
        <select id="workflow-scope" value={scopeValue} disabled={saving}
          onChange={(event) => changeTarget(undefined, event.target.value)}>
          <option value="">グローバル</option>
          {projects !== undefined && projects.length > 0 && <optgroup label="プロジェクト">
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </optgroup>}
        </select>
        <form className="workflow-new" onSubmit={(event) => {
          event.preventDefault();
          const workflowName = name.trim();
          if (workflowName !== '') changeTarget({ file: `${workflowName}.yaml`, draft: true });
        }}>
          <input aria-label="新しい Workflow の名前" placeholder="新しい Workflow の名前" value={name} disabled={saving}
            onChange={(event) => setName(event.target.value)} />
          <button disabled={!ready || saving || name.trim() === ''}>新規作成</button>
        </form>
        {listError !== '' ? <div className="workflow-inline-notice"><p role="alert">{listError}</p><button type="button"
          onClick={() => { setListError(''); reloadList(); }}>再試行</button></div>
          : files === undefined ? <p role="status">Workflow を読み込んでいます…</p>
            : files.length === 0 && <p>この保存先に Workflow はありません。</p>}
        {files !== undefined && files.length > 0 && <ul>
          {files.map((file) => <li key={file}><button type="button" disabled={saving} aria-pressed={target?.file === file}
            onClick={() => { if (target?.file !== file) changeTarget({ file, draft: false }); }}>{file}</button></li>)}
        </ul>}
      </aside>
      <div className="workflow-editor-body">
        {target === undefined ? <p>Workflow を選ぶか、新規作成してください。</p> : <>
          <header className="workflow-editor-heading">
            <div className="scope workflow-editor-toolbar">
              <h2>{target.file}</h2>
              {saved !== undefined && <div className="scope">
                <div className="scope" role="group" aria-label="編集方法">
                  <button type="button" aria-pressed={mode === 'fields'} onClick={() => setMode('fields')}>設定項目</button>
                  <button type="button" aria-pressed={mode === 'yaml'} onClick={() => setMode('yaml')}>YAML</button>
                </div>
                <button type="button" className="primary" disabled={!dirty || saving || conflict}
                  onClick={() => { void save(); }}>{saving ? '保存中…' : '保存'}</button>
              </div>}
            </div>
            {fileError !== '' && <p role="alert">{fileError}</p>}
            {savedNotice && <p role="status">保存しました。</p>}
            {fileError !== '' && (saved === undefined || conflict) && <button type="button" onClick={() => {
              if (dirty && !window.confirm('保存していない変更を破棄して読み直しますか？')) return;
              setSaved(undefined); setConflict(false); setFileError(''); reloadFile();
            }}>読み直す</button>}
          </header>
          {saved === undefined && fileError === '' && <p role="status">読み込んでいます…</p>}
          {saved !== undefined && (mode === 'fields' && canUseFields
            ? <WorkflowTree document={document} change={updateDocument} disabled={saving} />
            : <>
              {mode === 'fields' && <p role="status">YAML を修正すると設定項目で編集できます。</p>}
              <textarea className="workflow-editor-yaml" aria-label="Workflow YAML" spellCheck={false} value={content}
                disabled={saving} onChange={(event) => changeContent(event.target.value)} />
            </>)}
        </>}
      </div>
    </div>
  </section>;
}
