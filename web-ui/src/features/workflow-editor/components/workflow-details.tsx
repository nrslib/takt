import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { isMap, isScalar, isSeq } from 'yaml';
import type { WorkflowOutline, WorkflowStepOutline } from '../workflow-outline.js';
import type { WorkflowDiagramCard } from '../workflow-card-layout.js';
import { WorkflowStepTransitions, type WorkflowStepTransition } from './workflow-step-transitions.js';

function WorkflowDetails({ title, label, onClose, children }: {
  title: string;
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (window.matchMedia('(max-width: 680px)').matches) {
      panel.current?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    }
    close.current?.focus({ preventScroll: true });
  }, []);
  return <section className="workflow-editor-details" ref={panel} role="dialog" aria-label={label}>
    <header className="scope workflow-details-heading">
      <h3>{title}</h3>
      <button type="button" ref={close} onClick={onClose}>閉じる</button>
    </header>
    {children}
  </section>;
}

export function WorkflowSettingsDetails({ outline, file, onClose }: {
  outline: WorkflowOutline;
  file: string;
  onClose: () => void;
}) {
  return <WorkflowDetails title="Workflow の設定" label="Workflow の設定" onClose={onClose}>
    <WorkflowSettings outline={outline} file={file} />
  </WorkflowDetails>;
}

export function WorkflowStepDetails({ step, onClose, onConsult, onOpenCall, transitions, onFollow }: {
  step: WorkflowStepOutline;
  onClose: () => void;
  onConsult?: (name: string) => void;
  onOpenCall?: (name: string, trigger: HTMLButtonElement) => void;
  transitions: readonly WorkflowStepTransition[];
  onFollow: (to: WorkflowDiagramCard) => void;
}) {
  const name = step.name;
  return <WorkflowDetails title={step.title} label="ステップの詳細" onClose={onClose}>
    <div className="workflow-tree">
      {step.description !== undefined && <p className="workflow-description">{step.description}</p>}
      {name !== undefined && ((step.call !== undefined && onOpenCall !== undefined) || onConsult !== undefined) && <div className="scope">
        {step.call !== undefined && onOpenCall !== undefined && <button type="button" aria-haspopup="dialog"
          onClick={(event) => onOpenCall(name, event.currentTarget)}>{step.call} を開く</button>}
        {onConsult !== undefined && <button type="button"
          aria-label={`${name} についてAIに相談`} onClick={() => onConsult(name)}>AIに相談</button>}
      </div>}
      <WorkflowStepTransitions transitions={transitions} onFollow={onFollow} />
      {step.fields.length > 0 && <details className="workflow-field-group">
        <summary>ステップの設定</summary>
        <div className="workflow-tree">{step.fields.map(({ label, value }, index) =>
          <WorkflowValue key={index} label={label} value={value} />)}</div>
      </details>}
    </div>
  </WorkflowDetails>;
}

function WorkflowSettings({ outline, file }: { outline: WorkflowOutline; file: string }) {
  const { name, initialStep, maxSteps, description, extra } = outline;
  const customName = typeof name === 'string' && name !== file.replace(/\.ya?ml$/iu, '') ? name : undefined;
  const stepLimit = maxSteps === 'infinite' ? '無制限' : typeof maxSteps === 'number' ? `${maxSteps}回` : undefined;
  return <div className="workflow-tree">
    {typeof description === 'string' && <p className="workflow-description">{description}</p>}
    {(customName !== undefined || typeof initialStep === 'string' || stepLimit !== undefined) && <dl className="workflow-facts">
      {customName !== undefined && <div><dt>名前</dt><dd>{customName}</dd></div>}
      {typeof initialStep === 'string' && <div><dt>開始ステップ</dt><dd>{initialStep}</dd></div>}
      {stepLimit !== undefined && <div><dt>ステップ上限</dt><dd>{stepLimit}</dd></div>}
    </dl>}
    {extra.map(({ key, value }, index) =>
      <WorkflowValue key={index} label={isScalar(key) ? String(key.value) : '項目'} value={value} />)}
  </div>;
}

function WorkflowValue({ label, value }: { label: string; value: unknown }) {
  if (isMap(value) || isSeq(value)) return <details className="workflow-field-group">
    <summary>{label}</summary>
    <div className="workflow-tree">{isMap(value) ? value.items.map((item, index) =>
      <WorkflowValue key={index} label={isScalar(item.key) ? String(item.key.value) : '項目'} value={item.value} />)
      : value.items.map((item, index) => <WorkflowValue key={index} label={String(index + 1)} value={item} />)}
    </div>
  </details>;
  const text = isScalar(value) ? String(value.value) : String(value ?? '');
  return <div className="workflow-scalar"><span>{label}</span><span>{text}</span></div>;
}
