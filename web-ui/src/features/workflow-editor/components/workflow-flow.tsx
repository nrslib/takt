import { useImperativeHandle, useMemo, useRef, useState, type ReactElement, type Ref } from 'react';
import { layoutWorkflowCards, type WorkflowCardOffset, type WorkflowDiagramCard } from '../workflow-card-layout.js';
import type { WorkflowOutline } from '../workflow-outline.js';
import { WorkflowCardDiagram, type WorkflowRouteSelection } from './workflow-card-diagram.js';
import { WorkflowSettingsDetails, WorkflowStepDetails } from './workflow-details.js';

export interface WorkflowFlowHandle {
  closeDetails: () => boolean;
}

function hitsCanvasBackground(target: EventTarget): boolean {
  return target instanceof Element
    && target.closest('.workflow-editor-details, .workflow-card-actions, [data-card-id], [data-workflow-call]') === null;
}

interface WorkflowFlowProps {
  ref: Ref<WorkflowFlowHandle>;
  outline: WorkflowOutline;
  visible: boolean;
  selectedIndex: number | undefined;
  execution?: { stepIndex: number | undefined };
  onSelectStep: (index: number) => void;
  onOpenCall?: (name: string, trigger: HTMLButtonElement) => void;
  onConsult?: (name: string) => void;
  expansion?: { expanded: boolean; onToggle: () => void };
  chatToggle?: ReactElement;
  settings?: { file: string; trigger: HTMLButtonElement; onClose: () => void };
}

export function WorkflowFlow({ visible, ...props }: WorkflowFlowProps) {
  const [offsets, setOffsets] = useState<ReadonlyMap<string, WorkflowCardOffset>>(new Map());
  if (!visible) return null;
  return <WorkflowFlowView {...props} offsets={offsets} onChangeOffsets={setOffsets} />;
}

function WorkflowFlowView({ ref, outline, selectedIndex, execution, onSelectStep, onOpenCall, onConsult, expansion, chatToggle, settings, offsets, onChangeOffsets }: Omit<WorkflowFlowProps, 'visible'> & {
  offsets: ReadonlyMap<string, WorkflowCardOffset>;
  onChangeOffsets: (offsets: ReadonlyMap<string, WorkflowCardOffset>) => void;
}) {
  const { steps, byName, initial } = outline;
  const arrangement = useMemo(() => layoutWorkflowCards(steps, byName, initial), [steps, byName, initial]);
  const [stepTrigger, setStepTrigger] = useState<HTMLButtonElement>();
  const [route, setRoute] = useState<WorkflowRouteSelection>();
  const backgroundPress = useRef<{ x: number; y: number }>(undefined);
  const selectedStep = selectedIndex === undefined ? undefined : arrangement.nodes.get(selectedIndex);
  const selectedId = route !== undefined && arrangement.cards.some(({ id }) => id === route.toId)
    ? route.toId : selectedStep?.id;
  const executionIndex = execution?.stepIndex;
  const executionStep = executionIndex === undefined ? undefined : arrangement.nodes.get(executionIndex);
  const currentId = execution === undefined ? selectedId : executionStep?.id;

  function closeStep() {
    setStepTrigger(undefined);
    stepTrigger?.focus({ preventScroll: true });
  }

  function follow(to: WorkflowDiagramCard) {
    if (selectedStep === undefined) return;
    setStepTrigger(undefined);
    setRoute({ fromId: selectedStep.id, toId: to.id });
    if (to.step !== undefined) onSelectStep(to.step.index);
  }

  function closeDetails() {
    if (settings === undefined) {
      closeStep();
    } else {
      setStepTrigger(undefined);
      settings.onClose();
      settings.trigger.focus({ preventScroll: true });
    }
  }

  let details: ReactElement | undefined;
  if (settings !== undefined) {
    details = <WorkflowSettingsDetails outline={outline} file={settings.file} onClose={closeDetails} />;
  } else if (stepTrigger !== undefined && selectedStep?.step !== undefined) {
    details = <WorkflowStepDetails key={selectedStep.id} step={selectedStep.step} onClose={closeDetails} onOpenCall={onOpenCall}
      onConsult={onConsult === undefined ? undefined : (name) => { setStepTrigger(undefined); onConsult(name); }}
      transitions={arrangement.outgoing.get(selectedStep) ?? []} onFollow={follow} />;
  }

  useImperativeHandle(ref, () => ({
    closeDetails() {
      if (details === undefined) return false;
      closeDetails();
      return true;
    },
  }));

  return <div className="workflow-flow" onPointerDownCapture={(event) => {
    backgroundPress.current = details !== undefined && event.isPrimary && event.button === 0 && hitsCanvasBackground(event.target)
      ? { x: event.clientX, y: event.clientY } : undefined;
  }} onPointerMoveCapture={(event) => {
    const start = backgroundPress.current;
    if (start !== undefined && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 5) backgroundPress.current = undefined;
  }} onPointerCancelCapture={() => { backgroundPress.current = undefined; }} onClick={(event) => {
    const shouldClose = backgroundPress.current !== undefined && event.detail > 0 && hitsCanvasBackground(event.target);
    backgroundPress.current = undefined;
    if (details !== undefined && shouldClose) closeDetails();
  }}>
    {steps.length === 0 ? <div className="workflow-editor-empty">
      <p className="small">ステップはありません。</p>
      {details}
    </div> : <WorkflowCardDiagram arrangement={arrangement} selectedId={selectedId} currentId={currentId} route={route} offsets={offsets}
      chatToggle={chatToggle} expansion={expansion === undefined ? undefined : {
        expanded: expansion.expanded,
        onToggle: () => {
          if (settings !== undefined) {
            setStepTrigger(undefined);
            settings.onClose();
          }
          expansion.onToggle();
        },
      }}
      onOpenStep={(index, trigger) => {
        settings?.onClose();
        setStepTrigger(trigger);
        setRoute(undefined);
        onSelectStep(index);
      }} onOpenCall={onOpenCall} onMove={({ id, offset }) => onChangeOffsets(new Map(offsets).set(id, offset))}
      onReset={() => onChangeOffsets(new Map())}>
      {details}
    </WorkflowCardDiagram>}
  </div>;
}
