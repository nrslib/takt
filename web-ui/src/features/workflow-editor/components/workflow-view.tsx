import { useLayoutEffect, useRef, useState, type Ref } from 'react';
import { isMap, isScalar, isSeq, type Document } from 'yaml';
import type { ResolvedWorkflowDraftStep } from '../../../../../src/features/web-ui/workflow-draft-step.js';
import { describeWorkflowStep, workflowStepsByName, type WorkflowStepOutline } from '../workflow-outline.js';
import { workflowYamlValue } from '../workflow-yaml-value.js';
import { WorkflowFlow } from './workflow-flow.js';

export function WorkflowView({ document, file, resolvedSteps, error, onConsultStep }: {
  document: Document;
  file: string;
  resolvedSteps: readonly ResolvedWorkflowDraftStep[] | undefined;
  error?: string;
  onConsultStep: (name: string) => void;
}) {
  const [view, setView] = useState<'steps' | 'flow'>('steps');
  const [selection, setSelection] = useState<{ key: string }>();
  const cards = useRef(new Map<string, HTMLLIElement>());

  useLayoutEffect(() => {
    if (view !== 'steps' || selection === undefined) return;
    const card = cards.current.get(selection.key);
    card?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    card?.focus({ preventScroll: true });
  }, [selection, view]);

  if (!isMap(document.contents)) return null;
  const workflow = document.contents;
  const read = (key: string) => workflowYamlValue(document, workflow.get(key, true));
  const items = read('steps');
  const name = read('name');
  const initialStep = read('initial_step');
  const maxSteps = read('max_steps');
  const description = read('description');
  const extra = workflow.items.filter(({ key }) => !isScalar(key)
    || !['name', 'description', 'initial_step', 'max_steps', 'steps'].includes(String(key.value)));
  const customName = typeof name === 'string' && name !== file.replace(/\.ya?ml$/iu, '') ? name : undefined;
  const stepLimit = maxSteps === 'infinite' ? '無制限' : typeof maxSteps === 'number' ? `${maxSteps}回` : undefined;
  const steps = isSeq(items) ? items.items.map((item, index) =>
    describeWorkflowStep(document, workflowYamlValue(document, item), index, resolvedSteps?.[index])) : [];
  const byName = workflowStepsByName(steps);
  const initial = typeof initialStep === 'string' ? byName.get(initialStep) : steps[0];

  function stepKey(step: WorkflowStepOutline) {
    return step.name !== undefined && byName.has(step.name) ? `name:${step.name}` : `index:${step.index}`;
  }

  function visitStep(index: number) {
    const step = steps[index];
    if (step === undefined) return;
    setSelection({ key: stepKey(step) });
    setView('steps');
  }
  return <div className="workflow-tree">
    {typeof description === 'string' && <p className="workflow-description">{description}</p>}
    {(customName !== undefined || typeof initialStep === 'string' || stepLimit !== undefined) && <dl className="workflow-facts">
      {customName !== undefined && <div><dt>名前</dt><dd>{customName}</dd></div>}
      {typeof initialStep === 'string' && <div><dt>開始ステップ</dt><dd>{initialStep}</dd></div>}
      {stepLimit !== undefined && <div><dt>ステップ上限</dt><dd>{stepLimit}</dd></div>}
    </dl>}
    {steps.length > 0 && <section className="workflow-tree" aria-label="ステップとフロー">
      <div className="scope workflow-view-switch" role="group" aria-label="Workflow の表示">
        <button type="button" aria-pressed={view === 'steps'} onClick={() => setView('steps')}>ステップ</button>
        <button type="button" aria-pressed={view === 'flow'} onClick={() => setView('flow')}>フロー</button>
      </div>
      {error !== undefined && <p role="alert">{error}</p>}
      {view === 'steps' ? <ol className="workflow-steps" aria-label="ステップ">
        {steps.map((step) => {
          const key = stepKey(step);
          return <WorkflowStepCard key={key} step={step} byName={byName} onConsult={onConsultStep} onVisit={visitStep}
            selected={selection?.key === key} cardRef={(card) => {
              if (card === null) cards.current.delete(key);
              else cards.current.set(key, card);
            }} />;
        })}
      </ol> : <WorkflowFlow steps={steps} byName={byName} initial={initial} onSelect={visitStep} />}
    </section>}
    {extra.length > 0 && <details className="workflow-field-group">
      <summary>Workflow の設定</summary>
      <div className="workflow-tree">{extra.map(({ key, value }, index) =>
        <WorkflowValue key={index} label={isScalar(key) ? String(key.value) : '項目'} value={value} />)}</div>
    </details>}
  </div>;
}

function WorkflowStepCard({ step, byName, selected, cardRef, onConsult, onVisit }: {
  step: WorkflowStepOutline;
  byName: ReadonlyMap<string, WorkflowStepOutline>;
  selected: boolean;
  cardRef: Ref<HTMLLIElement>;
  onConsult: (name: string) => void;
  onVisit: (index: number) => void;
}) {
  const name = step.name;
  return <li className="workflow-step-card" tabIndex={-1} ref={cardRef} data-highlighted={selected ? '' : undefined}>
    <div className="scope workflow-step-heading">
      <h4>{step.title}</h4>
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
  </li>;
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
