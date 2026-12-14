import { useEffect, useMemo, useReducer, useRef, useState, type Ref } from 'react';
import { isMap, parseDocument } from 'yaml';
import {
  getDashboardSettingsProjects, getSession, listEditableWorkflows, openEditableWorkflow, saveEditableWorkflow,
  type EditableWorkflow, type SettingsProject, type WorkflowEditorScope,
} from '../../../public/api.js';
import { ModalDialog } from '../../shared/modal-dialog.js';
import { useWorkflowDraftSteps } from './use-workflow-draft-steps.js';
import { describeWorkflow, workflowStepKey, type WorkflowOutline } from './workflow-outline.js';
import { WorkflowCardDiagram } from './components/workflow-card-diagram.js';
import { WorkflowCallDialog } from './components/workflow-call-dialog.js';
import { WorkflowDetails } from './components/workflow-details.js';
import type { WorkflowCardOffset } from './workflow-card-layout.js';
import { WorkflowEditChat } from './components/workflow-edit-chat.js';
import { WorkflowYamlEditor } from './components/workflow-yaml-editor.js';

type WorkflowTarget = { file: string; draft: boolean };
type WorkflowChange = { kind: 'target'; target?: WorkflowTarget; scopeValue: string } | { kind: 'reload' };
type WorkflowConfirmation = { change: WorkflowChange; prompt: string; trigger: HTMLElement | null };
const BUILTIN_SCOPE = 'builtin';

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function toScope(value: string): WorkflowEditorScope {
  if (value === BUILTIN_SCOPE) return { scope: 'builtin' };
  return value === '' ? { scope: 'global' } : { scope: 'project', project: value };
}

function projectAtScope(scope: string, projects: readonly SettingsProject[] | undefined): SettingsProject | null | undefined {
  return scope === '' || scope === BUILTIN_SCOPE ? null : projects?.find(({ id }) => id === scope);
}

function destinationProject(change: WorkflowChange, scopeValue: string, projects: readonly SettingsProject[] | undefined) {
  const scope = change.kind === 'target' ? change.scopeValue : scopeValue;
  return projectAtScope(scope, projects);
}

export function WorkflowEditorPage({ headingRef, visible }: {
  headingRef: Ref<HTMLHeadingElement>;
  visible: boolean;
}) {
  const [sessionReady, setSessionReady] = useState(false);
  const [projects, setProjects] = useState<readonly SettingsProject[]>();
  const latestProjects = useRef<readonly SettingsProject[]>(undefined);
  const [location, setLocation] = useState<SettingsProject | typeof BUILTIN_SCOPE | null>(null);
  const builtin = location === BUILTIN_SCOPE;
  const selectedProject = builtin ? null : location;
  const scopeValue = builtin ? BUILTIN_SCOPE : selectedProject?.id ?? '';
  const scope = useMemo(() => toScope(scopeValue), [scopeValue]);
  const [target, setTarget] = useState<WorkflowTarget>();
  const [saved, setSaved] = useState<EditableWorkflow>();
  const [content, setContent] = useState('');
  const [files, setFiles] = useState<readonly string[]>();
  const [name, setName] = useState('');
  const [yamlEditStart, setYamlEditStart] = useState<{ content: string; outline: WorkflowOutline | undefined }>();
  const [showBuiltinYaml, setShowBuiltinYaml] = useState(false);
  const [call, setCall] = useState<{ name: string; trigger: HTMLButtonElement }>();
  const [step, setStep] = useState<string>();
  const [stepSelection, setStepSelection] = useState<string>();
  const [yamlJump, setYamlJump] = useState<{ offset: number }>();
  const [cardOffsets, setCardOffsets] = useState<ReadonlyMap<string, WorkflowCardOffset>>(new Map());
  const [detail, setDetail] = useState<'workflow' | 'step'>();
  const [expanded, setExpanded] = useState(false);
  const detailTrigger = useRef<HTMLElement>(null);
  const [fileError, setFileError] = useState('');
  const [projectError, setProjectError] = useState('');
  const [listError, setListError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirmation, setConfirmation] = useState<WorkflowConfirmation>();
  const targetHeading = useRef<HTMLHeadingElement>(null);
  const chatInput = useRef<HTMLTextAreaElement>(null);
  const newWorkflowButton = useRef<HTMLButtonElement>(null);
  const [listVersion, reloadList] = useReducer((version: number) => version + 1, 0);
  const [fileVersion, reloadFile] = useReducer((version: number) => version + 1, 0);
  const editingYaml = yamlEditStart !== undefined;
  const dirty = saved !== undefined && (content !== saved.content || saved.revision === 'missing');
  const destinationUnavailable = confirmation !== undefined && destinationProject(confirmation.change, scopeValue, projects) === undefined;
  const selectedProjectUnavailable = selectedProject !== null && projectAtScope(scopeValue, projects) === undefined;
  const document = useMemo(() => parseDocument(content), [content]);
  const canUseFields = document.errors.length === 0 && isMap(document.contents);
  const draftSteps = useWorkflowDraftSteps(document, content, scope, saved?.file,
    visible && canUseFields && !selectedProjectUnavailable);
  const outline = useMemo(() => describeWorkflow(document, draftSteps.steps), [document, draftSteps.steps]);
  const flowOutline = outline ?? yamlEditStart?.outline;
  const selectedStep = flowOutline?.steps.find((item) => workflowStepKey(item, flowOutline.bySource) === stepSelection);
  const activeStep = selectedStep ?? flowOutline?.initial ?? flowOutline?.steps[0];
  const showDiagram = saved !== undefined && !editingYaml && !showBuiltinYaml && outline !== undefined && outline.steps.length > 0;
  const showChat = saved !== undefined && !builtin;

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
        // A confirmation can arrive before React renders the refreshed list.
        latestProjects.current = projects;
        setProjects(projects);
        setProjectError('');
      } catch (error) {
        if (!controller.signal.aborted) setProjectError(errorMessage(error, 'プロジェクトを読み込めませんでした。'));
      }
    })();
    return () => controller.abort();
  }, [visible, listVersion]);

  useEffect(() => {
    if (!visible || !sessionReady) return;
    const controller = new AbortController();
    void listEditableWorkflows(toScope(scopeValue), controller.signal).then(({ files }) => {
      if (!controller.signal.aborted) { setFiles(files); setListError(''); }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setListError(errorMessage(error, 'Workflow を一覧表示できませんでした。'));
    });
    return () => controller.abort();
  }, [scopeValue, sessionReady, visible, listVersion]);

  useEffect(() => {
    if (!visible || target === undefined || saved !== undefined) return;
    const controller = new AbortController();
    void openEditableWorkflow(toScope(scopeValue), target.file, target.draft, controller.signal).then((source) => {
      if (!controller.signal.aborted) { setSaved(source); setContent(source.content); setFileError(''); setConflict(false); }
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setConflict(target.draft && error instanceof Error && 'status' in error && error.status === 409);
      setFileError(errorMessage(error, 'Workflow を開けませんでした。'));
    });
    return () => controller.abort();
  }, [target, scopeValue, saved, fileVersion, visible]);

  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty]);

  function requestChange(change: WorkflowChange, prompt: string, trigger: HTMLElement | null) {
    if (saving) return;
    if (dirty) setConfirmation({ change, prompt, trigger });
    else applyChange(change);
  }

  function applyChange(change: WorkflowChange) {
    const project = destinationProject(change, scopeValue, latestProjects.current);
    if (saving || project === undefined) return;
    setConfirmation(undefined);
    setSaved(undefined);
    setSavedNotice(false);
    setConflict(false);
    setFileError('');
    setContent('');
    setStep(undefined);
    setStepSelection(undefined);
    setYamlJump(undefined);
    setYamlEditStart(undefined);
    setShowBuiltinYaml(false);
    setCardOffsets(new Map());
    setDetail(undefined);
    setExpanded(false);
    detailTrigger.current = null;
    if (change.kind === 'reload') {
      if (conflict && target?.draft === true) {
        setTarget({ file: target.file, draft: false });
        reloadList();
      }
      reloadFile();
      return;
    }
    if (scopeValue !== change.scopeValue) { setFiles(undefined); setListError(''); }
    setLocation(change.scopeValue === BUILTIN_SCOPE ? BUILTIN_SCOPE : project);
    setTarget(change.target);
    setName('');
  }

  function changeContent(next: string) {
    setStep(undefined);
    if (next !== content) {
      if (cardOffsets.size > 0) setCardOffsets(new Map());
      setDetail(undefined);
      detailTrigger.current = null;
    }
    setContent(next);
    if (!conflict) setFileError('');
    setSavedNotice(false);
  }

  function toggleYamlEditing() {
    setYamlJump(undefined);
    setDetail(undefined);
    setExpanded(false);
    if (yamlEditStart === undefined) {
      setYamlEditStart({ content, outline });
      jumpToStep(selectedStep?.sourceOffset);
    } else {
      if (content !== yamlEditStart.content) changeContent(yamlEditStart.content);
      setYamlEditStart(undefined);
    }
  }

  function applyChatProposal(next: string) {
    changeContent(next);
    if (editingYaml) setYamlEditStart({ content: next, outline: describeWorkflow(parseDocument(next), undefined) });
    chatInput.current?.focus({ preventScroll: true });
  }

  function consultStep(next: string | undefined) {
    setStep(next);
    chatInput.current?.focus();
  }

  function selectDiagramStep(index: number) {
    const item = flowOutline?.steps[index];
    if (item === undefined || flowOutline === undefined) return;
    setStepSelection(workflowStepKey(item, flowOutline.bySource));
  }

  function jumpToStep(offset: number | undefined) {
    if (offset !== undefined && outline !== undefined) setYamlJump({ offset: content.slice(0, offset).replace(/\r\n?/gu, '\n').length });
  }

  function openDetails(next: 'workflow' | 'step', trigger: HTMLElement) {
    detailTrigger.current = trigger;
    setDetail(next);
  }

  function closeDetails() {
    setDetail(undefined);
    detailTrigger.current?.focus({ preventScroll: true });
  }

  function consultFromDetails(name: string) {
    setDetail(undefined);
    setExpanded(false);
    consultStep(name);
    if (expanded) requestAnimationFrame(() => chatInput.current?.focus());
  }

  function openCall(name: string, trigger: HTMLButtonElement) {
    setCall({ name, trigger });
  }

  async function save() {
    if (saved === undefined || !dirty || saving || conflict) return;
    setSaving(true);
    setFileError('');
    try {
      const result = await saveEditableWorkflow(toScope(scopeValue), saved.file, { content, revision: saved.revision });
      setSaved(result);
      setContent(result.content);
      setYamlEditStart(undefined);
      setSavedNotice(result.warning === undefined);
      if (result.warning !== undefined) setFileError(result.warning);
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

  const detailPanel = detail !== undefined && target !== undefined && outline !== undefined
    ? <WorkflowDetails key={detail === 'workflow' ? 'workflow' : activeStep?.index} outline={outline} file={target.file}
      step={detail === 'step' ? activeStep : undefined} onClose={closeDetails} onConsult={builtin ? undefined : consultFromDetails}
      onOpenCall={openCall} />
    : null;

  return <section className="workflow-editor-page" hidden={!visible} aria-labelledby="workflow-editor-heading">
    <h1 className="sr-only" id="workflow-editor-heading" ref={visible ? headingRef : null} tabIndex={-1}>Workflow</h1>
    <div className="workflow-editor-layout" data-chat={showChat ? '' : undefined} data-expanded={expanded || undefined}>
      <div className="workflow-editor-sidebar">
        <aside className="workflow-editor-files" aria-label="Workflow 一覧">
          <div className="workflow-editor-scope">
            <label htmlFor="workflow-scope">場所</label>
            <select id="workflow-scope" value={scopeValue} disabled={saving} onChange={(event) => {
              const picker = event.currentTarget;
              const nextScope = picker.value;
              const label = picker.selectedOptions.item(0)?.label;
              picker.value = scopeValue;
              if (nextScope !== scopeValue && label !== undefined) {
                requestChange({ kind: 'target', scopeValue: nextScope }, `${label} の Workflow に切り替えますか？`, picker);
              }
            }}>
              <option value="">グローバル</option>
              <option value={BUILTIN_SCOPE}>同梱</option>
              {selectedProjectUnavailable && <option value={selectedProject.id} disabled>{selectedProject.name}（利用不可）</option>}
              {projects !== undefined && projects.length > 0 && <optgroup label="プロジェクト">
                {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
              </optgroup>}
            </select>
          </div>
          {!builtin && <form className="workflow-new" onSubmit={(event) => {
            event.preventDefault();
            const workflowName = name.trim();
            if (!sessionReady || saving || workflowName === '') return;
            if (projectAtScope(scopeValue, latestProjects.current) === undefined) return;
            const file = `${workflowName}.yaml`;
            const active = event.currentTarget.ownerDocument.activeElement;
            const trigger = active instanceof HTMLElement && event.currentTarget.contains(active) ? active : newWorkflowButton.current;
            requestChange({ kind: 'target', target: { file, draft: true }, scopeValue }, `${file} を新規作成しますか？`, trigger);
          }}>
            <input aria-label="新しい Workflow の名前" placeholder="Workflow 名" value={name} disabled={saving}
              onChange={(event) => setName(event.target.value)} />
            <button type="submit" ref={newWorkflowButton} disabled={!sessionReady || saving || name.trim() === '' || selectedProjectUnavailable}>新規作成</button>
          </form>}
          {selectedProjectUnavailable && <p role="alert">選んだ保存先は現在利用できません。</p>}
          {(projectError !== '' || listError !== '') ? <div className="workflow-inline-notice">
            {projectError !== '' && <p role="alert">{projectError}</p>}
            {listError !== '' && <p role="alert">{listError}</p>}
            <button type="button" onClick={reloadList}>再試行</button>
          </div>
            : files === undefined ? <p role="status">Workflow を読み込んでいます…</p>
              : files.length === 0 && <p>この保存先に Workflow はありません。</p>}
          {files !== undefined && files.length > 0 && <ul>
            {files.map((file) => {
              const selected = target?.file === file && !target.draft;
              return <li key={file}><button type="button" disabled={saving} aria-pressed={selected} onClick={(event) => {
                if (!selected) {
                  requestChange({ kind: 'target', target: { file, draft: false }, scopeValue }, `${file} を開きますか？`, event.currentTarget);
                }
              }}>{file}</button></li>;
            })}
          </ul>}
        </aside>
      </div>
      <div className="workflow-editor-body" onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        if (detail !== undefined) { event.stopPropagation(); closeDetails(); }
        else if (expanded) { event.stopPropagation(); setExpanded(false); }
      }}>
        {target === undefined ? <p>{builtin ? '同梱の Workflow を選んでください。' : 'Workflow を選ぶか、新規作成してください。'}</p> : <>
          <header className="workflow-editor-heading">
            <div className="scope workflow-editor-toolbar">
              <h2 ref={targetHeading} tabIndex={-1}>{target.file}</h2>
              {saved !== undefined && <div className="scope">
                {outline !== undefined && !editingYaml && !showBuiltinYaml && <button type="button" aria-haspopup="dialog"
                  onClick={(event) => openDetails('workflow', event.currentTarget)}>Workflow の設定</button>}
                {showDiagram && <button type="button" onClick={() => setExpanded(!expanded)}>
                  {expanded ? '元の表示' : 'フローを拡大'}
                </button>}
                {editingYaml && flowOutline !== undefined && flowOutline.steps.length > 0 && <select
                  aria-label="YAML でステップへ移動" value="" disabled={outline === undefined || saving}
                  onChange={(event) => {
                    const index = Number(event.currentTarget.value);
                    selectDiagramStep(index);
                    jumpToStep(outline?.steps[index]?.sourceOffset);
                  }}>
                  <option value="" disabled>ステップへ移動</option>
                  {flowOutline.steps.map((item) => <option key={item.index} value={item.index}>{item.title}</option>)}
                </select>}
                {builtin ? <button type="button" onClick={() => { setShowBuiltinYaml(!showBuiltinYaml); setExpanded(false); setDetail(undefined); }}>
                  {showBuiltinYaml ? 'フローを表示' : 'YAML を表示'}
                </button> : <button type="button" disabled={saving} onClick={toggleYamlEditing}>
                  {editingYaml ? '編集を取り消す' : 'YAML を編集'}
                </button>}
                {(dirty || editingYaml) && <button type="button" className="primary" disabled={!dirty || saving || conflict}
                  onClick={() => { void save(); }}>{saving ? '保存中…' : '保存'}</button>}
              </div>}
            </div>
            {fileError !== '' && <p role="alert">{fileError}</p>}
            {savedNotice && <p role="status">保存しました。</p>}
            {fileError !== '' && (saved === undefined || conflict) && <button type="button" disabled={selectedProjectUnavailable}
              onClick={(event) => {
                requestChange({ kind: 'reload' }, `${target.file} を読み直しますか？`, event.currentTarget);
              }}>読み直す</button>}
          </header>
          {saved === undefined && fileError === '' && <p role="status">読み込んでいます…</p>}
          {saved !== undefined && (!editingYaml && !showBuiltinYaml && outline !== undefined
            ? <div className="workflow-editor-stage">
              {draftSteps.error !== undefined && <p role="alert">{draftSteps.error}</p>}
              {showDiagram ? <WorkflowCardDiagram steps={outline.steps} byName={outline.byName} initial={outline.initial}
                selectedIndex={activeStep?.index} offsets={cardOffsets}
                onOpenStep={(index, trigger) => { selectDiagramStep(index); openDetails('step', trigger); }}
                onOpenCall={openCall}
                onFollowStep={(index) => { selectDiagramStep(index); setDetail(undefined); }}
                onMove={({ id, offset }) => setCardOffsets((positions) => new Map(positions).set(id, offset))}
                onReset={() => setCardOffsets(new Map())}>
                {detailPanel}
              </WorkflowCardDiagram> : <div className="workflow-editor-empty">
                <p className="small">ステップはありません。</p>
                {detailPanel}
              </div>}
            </div>
            : <>
              {!editingYaml && outline === undefined && <p role="status">{builtin ? 'フローを表示できません。' : 'YAML を修正すると概要を表示できます。'}</p>}
              <WorkflowYamlEditor content={content} disabled={saving} readOnly={!editingYaml} jump={yamlJump} onChange={changeContent} />
            </>)}
        </>}
      </div>
      {showChat && <WorkflowEditChat key={JSON.stringify([scopeValue, saved.file, fileVersion])}
        scope={toScope(scopeValue)} file={saved.file} content={content} step={step} inputRef={chatInput} onRemoveStep={() => consultStep(undefined)}
        disabled={saving || conflict || selectedProjectUnavailable} onApply={applyChatProposal} />}
    </div>
    {call !== undefined && saved !== undefined && <WorkflowCallDialog scope={scope} file={saved.file} content={content}
      firstCall={call} onClose={() => setCall(undefined)} />}
    {confirmation !== undefined && <ModalDialog title="未保存の変更があります" restoreFocusTo={confirmation.trigger}
      fallbackFocus={targetHeading} onCancel={() => setConfirmation(undefined)}>
      <p>{confirmation.prompt}</p>
      {destinationUnavailable && <p role="alert">選んだ保存先は現在利用できません。</p>}
      <div className="scope modal-dialog-actions">
        <button type="button" data-initial-focus onClick={() => setConfirmation(undefined)}>キャンセル</button>
        <button type="button" disabled={destinationUnavailable} onClick={() => applyChange(confirmation.change)}>
          {confirmation.change.kind === 'reload' ? '破棄して読み直す'
            : confirmation.change.target?.draft === true ? '破棄して作成' : '破棄して切り替える'}
        </button>
      </div>
    </ModalDialog>}
  </section>;
}
