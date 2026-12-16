import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { parseDocument } from 'yaml';
import { getWorkflowCallPreview, type WorkflowEditorScope } from '../../../../public/api.js';
import type { WorkflowCallPreview } from '../../../../../src/features/web-ui/workflow-draft-step.js';
import { ModalDialog } from '../../../shared/modal-dialog.js';
import { describeWorkflow } from '../workflow-outline.js';
import { WorkflowFlow, type WorkflowFlowHandle } from './workflow-flow.js';
import { WorkflowYamlEditor } from './workflow-yaml-editor.js';

type Call = { name: string; trigger: HTMLButtonElement };
type Frame = Call & { preview: WorkflowCallPreview };

export function WorkflowCallDialog({ scope, file, content, builtinRevision, firstCall, onClose }: {
  scope: WorkflowEditorScope;
  file: string;
  content: string;
  builtinRevision?: string;
  firstCall: Call;
  onClose: () => void;
}) {
  const [frames, setFrames] = useState<readonly Frame[]>([]);
  const [pending, setPending] = useState<Call | undefined>(firstCall);
  const [error, setError] = useState('');
  const frame = frames.at(-1);
  const activeBack = useRef<HTMLButtonElement>(null);
  const previousDepth = useRef(0);

  useLayoutEffect(() => {
    if (frames.length > previousDepth.current) activeBack.current?.focus({ preventScroll: true });
    previousDepth.current = frames.length;
  }, [frames.length]);

  useEffect(() => {
    if (pending === undefined) return;
    const controller = new AbortController();
    const calls = [...frames.map(({ name }) => name), pending.name];
    const ancestorRevisions = frames.map(({ preview }) => preview.revision);
    void getWorkflowCallPreview(scope, file, { content, builtinRevision, calls, ancestorRevisions }, controller.signal).then((preview) => {
      if (controller.signal.aborted) return;
      setFrames([...frames, { ...pending, preview }]);
      setPending(undefined);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : '呼び出し先を読み込めませんでした。');
      setPending(undefined);
    });
    return () => controller.abort();
  }, [scope, file, content, builtinRevision, frames, pending]);

  function openCall(name: string, trigger: HTMLButtonElement) {
    if (pending !== undefined) return;
    setError('');
    setPending({ name, trigger });
  }

  function goBack() {
    if (frames.length < 2) { onClose(); return; }
    setPending(undefined);
    setError('');
    setFrames(frames.slice(0, -1));
    requestAnimationFrame(() => frame?.trigger.focus({ preventScroll: true }));
  }

  return <ModalDialog title="サブ Workflow" className="workflow-call-dialog" restoreFocusTo={firstCall.trigger}
    onCancel={goBack} onBackdropDismiss={onClose}>
    {frame === undefined && <div className="workflow-call-heading">
      <button type="button" data-initial-focus onClick={goBack}>‹ {file} に戻る</button>
    </div>}
    {pending !== undefined && <p role="status">サブ Workflow を読み込んでいます…</p>}
    {error !== '' && <p role="alert">{error}</p>}
    {frames.map((entry, index) => <WorkflowCallFrame key={index} visible={entry === frame}
      preview={entry.preview} backLabel={frames[index - 1]?.preview.name ?? file}
      backRef={entry === frame ? activeBack : undefined} onBack={goBack} onOpenCall={openCall} />)}
  </ModalDialog>;
}

function WorkflowCallFrame({ visible, preview, backLabel, backRef, onBack, onOpenCall }: {
  visible: boolean;
  preview: WorkflowCallPreview;
  backLabel: string;
  backRef: Ref<HTMLButtonElement> | undefined;
  onBack: () => void;
  onOpenCall: (name: string, trigger: HTMLButtonElement) => void;
}) {
  const flow = useRef<WorkflowFlowHandle>(null);
  const outline = useMemo(() => describeWorkflow(parseDocument(preview.content), preview.steps), [preview]);
  const [showYaml, setShowYaml] = useState(false);
  const [selection, setSelection] = useState<number>();
  const step = selection === undefined ? outline?.initial : outline?.steps[selection];

  return <div className="workflow-call-frame" hidden={!visible} onKeyDown={(event) => {
    if (event.key !== 'Escape' || flow.current?.closeDetails() !== true) return;
    event.preventDefault();
    event.stopPropagation();
  }}>
    <header className="workflow-call-heading">
      <button type="button" ref={backRef} onClick={onBack}>‹ {backLabel} に戻る</button>
      <h3>{preview.name}</h3>
      {outline !== undefined && <button type="button" className="workflow-call-yaml-toggle" onClick={() => setShowYaml(!showYaml)}>
        {showYaml ? 'フローを表示' : 'YAML を表示'}
      </button>}
    </header>
    {outline !== undefined && <WorkflowFlow ref={flow} outline={outline} visible={!showYaml}
      selectedIndex={step?.index} onSelectStep={setSelection} onOpenCall={onOpenCall} />}
    {(showYaml || outline === undefined) &&
      <WorkflowYamlEditor content={preview.content} readOnly disabled={false} jump={undefined} />}
  </div>;
}
