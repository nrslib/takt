import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Document } from 'yaml';
import type { WorkerWorkflow } from '../../../../../src/features/web-ui/director-api.js';
import { getDirectorWorkerWorkflow } from '../../../../public/api.js';
import { ModalDialog } from '../../../shared/modal-dialog.js';
import { describeWorkflow } from '../../workflow-editor/workflow-outline.js';
import { WorkflowFlow, type WorkflowFlowHandle } from '../../workflow-editor/components/workflow-flow.js';

type ReadState = { kind: 'loading' } | { kind: 'loaded'; workflow: WorkerWorkflow } | { kind: 'failed'; message: string };

export function WorkerWorkflowPreview({ task, name, fallbackFocus }: {
  task: string;
  name: string;
  fallbackFocus: RefObject<HTMLElement | null>;
}) {
  const [trigger, setTrigger] = useState<HTMLButtonElement>();
  return <>
    <button type="button" className="agent-workflow-link" aria-label={`${name} のフローを表示`} aria-haspopup="dialog"
      onClick={(event) => setTrigger(event.currentTarget)}>{name}</button>
    {trigger !== undefined && <WorkerWorkflowDialog task={task} name={name} trigger={trigger} fallbackFocus={fallbackFocus}
      onClose={() => setTrigger(undefined)} />}
  </>;
}

function WorkerWorkflowDialog({ task, name, trigger, fallbackFocus, onClose }: {
  task: string;
  name: string;
  trigger: HTMLButtonElement;
  fallbackFocus: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const [read, setRead] = useState<ReadState>({ kind: 'loading' });
  useEffect(() => {
    const controller = new AbortController();
    void getDirectorWorkerWorkflow(task, controller.signal).then((workflow) => {
      if (!controller.signal.aborted) setRead({ kind: 'loaded', workflow });
    }, (error: unknown) => {
      if (!controller.signal.aborted) setRead({ kind: 'failed',
        message: error instanceof Error ? error.message : '実行時のWorkflowを取得できません。' });
    });
    return () => controller.abort();
  }, [task]);

  return <ModalDialog title={`${name} のフロー`} className="workflow-call-dialog" restoreFocusTo={trigger}
    fallbackFocus={fallbackFocus} onCancel={onClose}>
    <div className="workflow-call-frame">
      <header className="workflow-call-heading">
        <h3>{name}</h3>
        <button type="button" className="workflow-call-yaml-toggle" data-initial-focus onClick={onClose}>閉じる</button>
      </header>
      {read.kind === 'loading' && <p role="status">実行時のWorkflowを読み込み中</p>}
      {read.kind === 'failed' && <p role="status">{read.message}</p>}
      {read.kind === 'loaded' && <WorkerWorkflowDiagram workflow={read.workflow} />}
    </div>
  </ModalDialog>;
}

function WorkerWorkflowDiagram({ workflow }: { workflow: WorkerWorkflow }) {
  const flow = useRef<WorkflowFlowHandle>(null);
  const [selection, setSelection] = useState<number>();
  const outline = useMemo(() => describeWorkflow(new Document({
    name: workflow.name, initial_step: workflow.initialStep, steps: workflow.steps.map(({ name }) => ({ name })),
  }), workflow.steps), [workflow]);
  const current = workflow.currentStep === undefined ? undefined : workflow.steps[workflow.currentStep]?.name;
  if (outline === undefined) return null;
  return <div onKeyDown={(event) => {
    if (event.key !== 'Escape' || flow.current?.closeDetails() !== true) return;
    event.preventDefault();
    event.stopPropagation();
  }}>
    {current !== undefined && <p className="small">現在のステップ {current}</p>}
    <WorkflowFlow ref={flow} outline={outline} visible selectedIndex={selection ?? workflow.currentStep} onSelectStep={setSelection} />
  </div>;
}
