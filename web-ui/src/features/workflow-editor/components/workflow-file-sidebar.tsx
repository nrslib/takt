import { useRef } from 'react';
import type { SettingsProject } from '../../../../public/api.js';

import { BUILTIN_SCOPE } from '../workflow-editor-scope.js';

export function WorkflowFileSidebar({
  scopeValue, selectedProject, projects, projectUnavailable, projectRefresh, projectsError, listError,
  files, selectedFile, name, loadingSession, saving, onScopeChange, onNameChange, onCreate, onOpen, onRetry,
}: {
  scopeValue: string;
  selectedProject: SettingsProject | null;
  projects: readonly SettingsProject[] | undefined;
  projectUnavailable: boolean;
  projectRefresh: boolean;
  projectsError: string;
  listError: string;
  files: readonly string[] | undefined;
  selectedFile: string | undefined;
  name: string;
  loadingSession: boolean;
  saving: boolean;
  onScopeChange: (scope: string, label: string, trigger: HTMLSelectElement) => void;
  onNameChange: (name: string) => void;
  onCreate: (name: string, trigger: HTMLElement | null) => void;
  onOpen: (file: string, trigger: HTMLButtonElement) => void;
  onRetry: () => void;
}) {
  const createButton = useRef<HTMLButtonElement>(null);
  const confirmName = name.trim();
  const canCreate = !loadingSession && !saving && confirmName !== '' && !projectUnavailable;
  return <div className="workflow-editor-sidebar">
    <aside className="workflow-editor-files" aria-label="Workflow 一覧">
      <div className="workflow-editor-scope">
        <label htmlFor="workflow-scope">場所</label>
        <select id="workflow-scope" value={scopeValue} disabled={saving} onChange={(event) => {
          const picker = event.currentTarget;
          const next = picker.value;
          const label = picker.selectedOptions.item(0)?.label;
          picker.value = scopeValue;
          if (next !== scopeValue && label !== undefined) onScopeChange(next, label, picker);
        }}>
          <option value="">グローバル</option>
          <option value={BUILTIN_SCOPE}>同梱</option>
          {projectUnavailable && !projectRefresh && selectedProject !== null &&
            <option value={selectedProject.id} disabled>{selectedProject.name}（利用不可）</option>}
          {projects !== undefined && projects.length > 0 && <optgroup label="プロジェクト" disabled={projectRefresh}>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </optgroup>}
        </select>
      </div>
      {scopeValue !== BUILTIN_SCOPE && <form className="workflow-new" onSubmit={(event) => {
        event.preventDefault();
        if (!canCreate) return;
        const active = event.currentTarget.ownerDocument.activeElement;
        const trigger = active instanceof HTMLElement && event.currentTarget.contains(active) ? active : createButton.current;
        onCreate(confirmName, trigger);
      }}>
        <input aria-label="新しい Workflow の名前" placeholder="Workflow 名" value={name} disabled={saving}
          onChange={(event) => onNameChange(event.target.value)} />
        <button type="submit" ref={createButton} disabled={!canCreate}>新規作成</button>
      </form>}
      {projectUnavailable && (projectRefresh
        ? <p role="status">保存先を確認しています…</p>
        : <p role="alert">選んだ保存先は現在利用できません。</p>)}
      {(projectsError !== '' || listError !== '') ? <div className="workflow-inline-notice">
        {projectsError !== '' && <p role="alert">{projectsError}</p>}
        {listError !== '' && <p role="alert">{listError}</p>}
        <button type="button" onClick={onRetry}>再試行</button>
      </div>
        : files === undefined ? <p role="status">Workflow を読み込んでいます…</p>
          : files.length === 0 && <p>この保存先に Workflow はありません。</p>}
      {files !== undefined && files.length > 0 && <ul>
        {files.map((file) => {
          const selected = selectedFile === file;
          return <li key={file}>
            <button type="button" disabled={saving} aria-pressed={selected}
              onClick={(event) => { if (!selected) onOpen(file, event.currentTarget); }}>{file}</button>
          </li>;
        })}
      </ul>}
    </aside>
  </div>;
}
