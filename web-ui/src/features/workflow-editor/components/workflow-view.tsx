import { useLayoutEffect, useRef, type Ref } from 'react';
import { isMap, isScalar, isSeq } from 'yaml';
import type { WorkflowOutline, WorkflowStepOutline } from '../workflow-outline.js';

export function WorkflowView({ outline, file, activeStep, selection, onVisit, onConsultStep }: {
  outline: WorkflowOutline;
  file: string;
  activeStep: WorkflowStepOutline | undefined;
  selection: { key: string; keepFlowFocus?: true } | undefined;
  onVisit: (index: number) => void;
  onConsultStep: (name: string) => void;
}) {
  const card = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    if (selection === undefined || selection.keepFlowFocus) return;
    card.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    card.current?.focus({ preventScroll: true });
  }, [selection]);

  const { name, initialStep, maxSteps, description, extra, byName } = outline;
  const customName = typeof name === 'string' && name !== file.replace(/\.ya?ml$/iu, '') ? name : undefined;
  const stepLimit = maxSteps === 'infinite' ? '無制限' : typeof maxSteps === 'number' ? `${maxSteps}回` : undefined;
  return <div className="workflow-tree">
    {typeof description === 'string' && <p className="workflow-description">{description}</p>}
    {(customName !== undefined || typeof initialStep === 'string' || stepLimit !== undefined) && <dl className="workflow-facts">
      {customName !== undefined && <div><dt>名前</dt><dd>{customName}</dd></div>}
      {typeof initialStep === 'string' && <div><dt>開始ステップ</dt><dd>{initialStep}</dd></div>}
      {stepLimit !== undefined && <div><dt>ステップ上限</dt><dd>{stepLimit}</dd></div>}
    </dl>}
    {activeStep !== undefined && <WorkflowStepCard key={activeStep.index} step={activeStep} byName={byName}
      onConsult={onConsultStep} onVisit={onVisit} cardRef={card} />}
    {extra.length > 0 && <details className="workflow-field-group">
      <summary>Workflow の設定</summary>
      <div className="workflow-tree">{extra.map(({ key, value }, index) =>
        <WorkflowValue key={index} label={isScalar(key) ? String(key.value) : '項目'} value={value} />)}</div>
    </details>}
  </div>;
}

function WorkflowStepCard({ step, byName, cardRef, onConsult, onVisit }: {
  step: WorkflowStepOutline;
  byName: ReadonlyMap<string, WorkflowStepOutline>;
  cardRef: Ref<HTMLElement>;
  onConsult: (name: string) => void;
  onVisit: (index: number) => void;
}) {
  const name = step.name;
  return <section className="workflow-step-card" aria-label="ステップの詳細" tabIndex={-1} ref={cardRef}>
    <div className="scope workflow-step-heading">
      <h3>{step.title}</h3>
      {name !== undefined && <button type="button" aria-label={`${name} についてAIに相談`} onClick={() => onConsult(name)}>AIに相談</button>}
    </div>
    {step.description !== undefined && <p className="workflow-description">{step.description}</p>}
    {step.routes.length > 0 && <ul className="workflow-transitions" aria-label="遷移">
      {step.routes.map((route, index) => {
        const target = route.kind === 'step' ? byName.get(route.destination) : undefined;
        const destination = route.kind === 'return' ? `戻り値 ${route.destination}` : route.destination;
        const content = <><span>{route.condition}</span><span aria-hidden="true">→</span><span className="workflow-transition-destination">{destination}</span></>;
        return <li key={index}>{target === undefined ? content
          : <button type="button" className="workflow-transition-link" aria-label={`${route.condition}。${target.title} に移動`}
            onClick={() => onVisit(target.index)}>{content}</button>}</li>;
      })}
    </ul>}
    {step.fields.length > 0 && <details className="workflow-field-group">
      <summary>ステップの設定</summary>
      <div className="workflow-tree">{step.fields.map(({ label, value }, index) =>
        <WorkflowValue key={index} label={label} value={value} />)}</div>
    </details>}
  </section>;
}

function WorkflowValue({ label, value }: { label: string; value: unknown }) {
  if (isMap(value) || isSeq(value)) return <details className="workflow-field-group">
    <summary>{label}</summary>
    <div className="workflow-tree">
      {isMap(value) ? value.items.map((item, index) => <WorkflowValue key={index}
        label={isScalar(item.key) ? String(item.key.value) : '項目'} value={item.value} />)
        : value.items.map((item, index) => <WorkflowValue key={index} label={String(index + 1)} value={item} />)}
    </div>
  </details>;
  const text = isScalar(value) ? String(value.value) : String(value ?? '');
  return <div className="workflow-scalar"><span>{label}</span><span>{text}</span></div>;
}
