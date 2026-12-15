import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type Ref } from 'react';
import { isMap, parseDocument } from 'yaml';
import {
  listEditableWorkflows, openEditableWorkflow, saveEditableWorkflow, type EditableWorkflow, type SettingsProject,
} from '../../../public/api.js';
import { ModalDialog } from '../../shared/modal-dialog.js';
import { SideDrawer } from '../../shared/side-drawer.js';
import { useWorkflowDraftSteps } from './use-workflow-draft-steps.js';
import { describeWorkflow, workflowStepKey, type WorkflowOutline } from './workflow-outline.js';
import { WorkflowCallDialog } from './components/workflow-call-dialog.js';
import { WorkflowFlow, type WorkflowFlowHandle } from './components/workflow-flow.js';
import { WorkflowFilePicker } from './components/workflow-file-picker.js';
import { useWorkflowProjects } from './use-workflow-projects.js';
import { BUILTIN_SCOPE, projectAtScope, toScope } from './workflow-editor-scope.js';
import { WorkflowEditChat, WorkflowEditChatToggle } from './components/workflow-edit-chat.js';
import { WorkflowYamlEditor } from './components/workflow-yaml-editor.js';

type WorkflowTarget = { file: string; draft: boolean };
type WorkflowChange = { kind: 'target'; target?: WorkflowTarget; scopeValue: string } | { kind: 'reload' };
type WorkflowConfirmation = { change: WorkflowChange; prompt: string; trigger: HTMLElement | null };

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function destinationProject(change: WorkflowChange, scopeValue: string, projects: readonly SettingsProject[] | undefined) {
  const scope = change.kind === 'target' ? change.scopeValue : scopeValue;
  return projectAtScope(scope, projects);
}

export function WorkflowEditorPage({ headingRef, visible }: {
  headingRef: Ref<HTMLHeadingElement>;
  visible: boolean;
}) {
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
  const [flowVersion, resetFlow] = useReducer((version: number) => version + 1, 0);
  const [settingsTrigger, setSettingsTrigger] = useState<HTMLButtonElement>();
  const [expanded, setExpanded] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(true);
  const [chatOpen, setChatOpen] = useState(false);
  const [fileError, setFileError] = useState('');
  const [listError, setListError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirmation, setConfirmation] = useState<WorkflowConfirmation>();
  const flow = useRef<WorkflowFlowHandle>(null);
  const pickerTrigger = useRef<HTMLButtonElement>(null);
  const chatTrigger = useRef<HTMLButtonElement>(null);
  const chatInput = useRef<HTMLTextAreaElement>(null);
  const chatClose = useRef<HTMLButtonElement>(null);
  const requestedChatFocus = useRef<'input' | 'trigger'>(undefined);
  const [listVersion, reloadList] = useReducer((version: number) => version + 1, 0);
  const [fileVersion, reloadFile] = useReducer((version: number) => version + 1, 0);
  const { sessionReady, projects, refreshing: projectRefresh, error: projectError, validated: latestProjects } =
    useWorkflowProjects(visible, listVersion);
  const editingYaml = yamlEditStart !== undefined;
  const dirty = saved !== undefined && (content !== saved.content || saved.revision === 'missing');
  const validatedProjects = projectRefresh ? undefined : projects;
  const destinationUnavailable = confirmation !== undefined && destinationProject(confirmation.change, scopeValue, validatedProjects) === undefined;
  const selectedProjectUnavailable = selectedProject !== null && projectAtScope(scopeValue, validatedProjects) === undefined;
  const document = useMemo(() => parseDocument(content), [content]);
  const canUseFields = document.errors.length === 0 && isMap(document.contents);
  const draftSteps = useWorkflowDraftSteps(document, content, scope, saved?.file,
    visible && canUseFields && !selectedProjectUnavailable);
  const outline = useMemo(() => describeWorkflow(document, draftSteps.steps), [document, draftSteps.steps]);
  const flowOutline = outline ?? yamlEditStart?.outline;
  const selectedStep = flowOutline?.steps.find((item) => workflowStepKey(item, flowOutline.bySource) === stepSelection);
  const activeStep = selectedStep ?? flowOutline?.initial ?? flowOutline?.steps[0];
  const showFlow = !editingYaml && !showBuiltinYaml && outline !== undefined;
  const showDiagram = showFlow && outline.steps.length > 0;
  const canShowChat = saved !== undefined && !builtin;
  const chatVisible = visible && canShowChat && chatOpen && !expanded;

  const focusChat = useCallback(() => {
    const composer = chatInput.current;
    const destination = composer === null || composer.disabled ? chatClose.current : composer;
    destination?.focus({ preventScroll: true });
    destination?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, []);

  useLayoutEffect(() => {
    if (chatVisible && requestedChatFocus.current === 'input') {
      requestedChatFocus.current = undefined;
      focusChat();
    } else if (!chatVisible && requestedChatFocus.current === 'trigger') {
      requestedChatFocus.current = undefined;
      chatTrigger.current?.focus();
    }
  }, [chatVisible, focusChat]);

  useEffect(() => {
    if (!visible || !sessionReady) return;
    const controller = new AbortController();
    void listEditableWorkflows(scope, controller.signal).then(({ files }) => {
      if (!controller.signal.aborted) { setFiles(files); setListError(''); }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setListError(errorMessage(error, 'Workflow を一覧表示できませんでした。'));
    });
    return () => controller.abort();
  }, [scope, sessionReady, visible, listVersion]);

  useEffect(() => {
    if (!visible || target === undefined || saved !== undefined) return;
    const controller = new AbortController();
    void openEditableWorkflow(scope, target.file, target.draft, controller.signal).then((source) => {
      if (!controller.signal.aborted) { setSaved(source); setContent(source.content); setFileError(''); setConflict(false); }
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setConflict(target.draft && error instanceof Error && 'status' in error && error.status === 409);
      setFileError(errorMessage(error, 'Workflow を開けませんでした。'));
    });
    return () => controller.abort();
  }, [target, scope, saved, fileVersion, visible]);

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
    setSettingsTrigger(undefined);
    setExpanded(false);
    setChatOpen(false);
    requestedChatFocus.current = undefined;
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
    if (change.target === undefined) setPickerOpen(true);
    else closePicker();
  }

  function changeContent(next: string) {
    setStep(undefined);
    if (next !== content) {
      resetFlow();
      setSettingsTrigger(undefined);
    }
    setContent(next);
    if (!conflict) setFileError('');
    setSavedNotice(false);
  }

  function toggleYamlEditing() {
    setYamlJump(undefined);
    setSettingsTrigger(undefined);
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

  function toggleExpansion() {
    setPickerOpen(false);
    setExpanded(!expanded);
  }

  function closePicker() {
    setPickerOpen(false);
    pickerTrigger.current?.focus({ preventScroll: true });
  }

  function openChat() {
    if (chatVisible) focusChat();
    else {
      requestedChatFocus.current = 'input';
      setExpanded(false);
      setChatOpen(true);
    }
  }

  function closeChat() {
    requestedChatFocus.current = 'trigger';
    setChatOpen(false);
  }

  function consultFromDetails(name: string) {
    setStep(name);
    openChat();
  }

  function selectDiagramStep(index: number) {
    const item = flowOutline?.steps[index];
    if (item === undefined || flowOutline === undefined) return;
    setStepSelection(workflowStepKey(item, flowOutline.bySource));
  }

  function jumpToStep(offset: number | undefined) {
    if (offset !== undefined && outline !== undefined) setYamlJump({ offset: content.slice(0, offset).replace(/\r\n?/gu, '\n').length });
  }

  function openCall(name: string, trigger: HTMLButtonElement) {
    setCall({ name, trigger });
  }

  async function save() {
    if (saved === undefined || !dirty || saving || conflict || projectAtScope(scopeValue, latestProjects.current) === undefined) return;
    setSaving(true);
    setFileError('');
    try {
      const result = await saveEditableWorkflow(scope, saved.file, { content, revision: saved.revision });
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

  const chatToggle = canShowChat && !chatVisible
    ? <WorkflowEditChatToggle ref={chatTrigger} canvas={showDiagram} onOpen={openChat} />
    : undefined;

  return <section className="workflow-editor-page" hidden={!visible} aria-labelledby="workflow-editor-heading">
    <h1 className="sr-only" id="workflow-editor-heading" ref={visible ? headingRef : null} tabIndex={-1}>Workflow</h1>
    <div className="workflow-editor-layout" data-expanded={expanded || undefined}>
      <div className="workflow-editor-body" onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        if (!expanded && pickerOpen) closePicker();
        else if (flow.current?.closeDetails() !== true) {
          if (!expanded) return;
          setExpanded(false);
        }
        event.preventDefault();
        event.stopPropagation();
      }}>
        <header className="workflow-editor-heading" hidden={expanded}>
          <div className="scope workflow-editor-toolbar">
            <WorkflowFilePicker open={pickerOpen} dismissible={visible && confirmation === undefined}
              triggerRef={pickerTrigger} currentFile={target?.file} onOpenChange={setPickerOpen}
              scopeValue={scopeValue} selectedProject={selectedProject} projects={projects} projectRefresh={projectRefresh}
              projectUnavailable={selectedProjectUnavailable} projectsError={projectError} listError={listError} files={files}
              selectedFile={target?.draft === false ? target.file : undefined}
              name={name} loadingSession={!sessionReady} saving={saving} onNameChange={setName} onRetry={reloadList}
              onScopeChange={(next, label, trigger) => {
                requestChange({ kind: 'target', scopeValue: next }, `${label} の Workflow に切り替えますか？`, trigger);
              }}
              onCreate={(name, trigger) => {
                const file = `${name}.yaml`;
                requestChange({ kind: 'target', scopeValue, target: { file, draft: true } }, `${file} を新規作成しますか？`, trigger);
              }}
              onOpen={(file, trigger) => {
                if (target?.file === file && !target.draft) closePicker();
                else requestChange({ kind: 'target', scopeValue, target: { file, draft: false } }, `${file} を開きますか？`, trigger);
              }} />
            {saved !== undefined && <div className="scope">
              {outline !== undefined && !editingYaml && !showBuiltinYaml && <button type="button" aria-haspopup="dialog"
                onClick={(event) => setSettingsTrigger(event.currentTarget)}>Workflow の設定</button>}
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
              {builtin ? <button type="button" onClick={() => { setShowBuiltinYaml(!showBuiltinYaml); setExpanded(false); setSettingsTrigger(undefined); }}>
                {showBuiltinYaml ? 'フローを表示' : 'YAML を表示'}
              </button> : <button type="button" disabled={saving} onClick={toggleYamlEditing}>
                {editingYaml ? '編集を取り消す' : 'YAML を編集'}
              </button>}
              {(dirty || editingYaml) && <button type="button" className="primary" disabled={!dirty || saving || conflict || selectedProjectUnavailable}
                onClick={() => { void save(); }}>{saving ? '保存中…' : '保存'}</button>}
              {!showDiagram && chatToggle}
            </div>}
          </div>
          {fileError !== '' && <p role="alert">{fileError}</p>}
          {savedNotice && <p role="status">保存しました。</p>}
          {target !== undefined && fileError !== '' && (saved === undefined || conflict) && <button type="button" disabled={selectedProjectUnavailable}
            onClick={(event) => {
              requestChange({ kind: 'reload' }, `${target.file} を読み直しますか？`, event.currentTarget);
            }}>読み直す</button>}
        </header>
        {target === undefined ? <p className="workflow-editor-placeholder">
          {builtin ? '同梱の Workflow を選んでください。' : 'Workflow を選ぶか、新規作成してください。'}
        </p> : <>
          {saved === undefined && fileError === '' && <p role="status">読み込んでいます…</p>}
          {saved !== undefined && <>
            {flowOutline !== undefined && <div className="workflow-editor-stage" hidden={!showFlow}>
              {draftSteps.error !== undefined && <p role="alert">{draftSteps.error}</p>}
              <WorkflowFlow ref={flow} key={flowVersion} outline={flowOutline} visible={showFlow} selectedIndex={activeStep?.index}
                onSelectStep={selectDiagramStep} onOpenCall={openCall} onConsult={builtin ? undefined : consultFromDetails}
                expansion={{ expanded, onToggle: toggleExpansion }} chatToggle={showDiagram ? chatToggle : undefined}
                settings={settingsTrigger === undefined ? undefined : {
                  file: target.file, trigger: settingsTrigger, onClose: () => setSettingsTrigger(undefined),
                }} />
            </div>}
            {!showFlow && <>
              {!editingYaml && outline === undefined && <p role="status">{builtin ? 'フローを表示できません。' : 'YAML を修正すると概要を表示できます。'}</p>}
              <WorkflowYamlEditor content={content} disabled={saving} readOnly={!editingYaml} jump={yamlJump} onChange={changeContent} />
            </>}
          </>}
        </>}
      </div>
      {canShowChat && <SideDrawer className="workflow-chat-drawer" open={chatVisible}>
        <WorkflowEditChat key={JSON.stringify([scopeValue, saved.file, fileVersion])}
          scope={scope} file={saved.file} content={content} step={step} inputRef={chatInput} closeRef={chatClose}
          open={chatVisible} onClose={closeChat} onRemoveStep={() => { setStep(undefined); openChat(); }}
          disabled={saving || conflict || selectedProjectUnavailable} onApply={applyChatProposal} />
      </SideDrawer>}
    </div>
    {call !== undefined && saved !== undefined && <WorkflowCallDialog scope={scope} file={saved.file} content={content}
      firstCall={call} builtinRevision={builtin ? saved.revision : undefined} onClose={() => setCall(undefined)} />}
    {confirmation !== undefined && <ModalDialog title="未保存の変更があります" restoreFocusTo={confirmation.trigger}
      fallbackFocus={pickerTrigger} onCancel={() => setConfirmation(undefined)}>
      <p>{confirmation.prompt}</p>
      {destinationUnavailable && (projectRefresh ? <p role="status">保存先を確認しています…</p>
        : <p role="alert">選んだ保存先は現在利用できません。</p>)}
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
