import { isMap, isScalar, isSeq, type Document } from 'yaml';
import { workflowYamlValue } from '../workflow-yaml-value.js';

export function WorkflowView({ document, file, names, error, onConsultStep }: {
  document: Document;
  file: string;
  names: readonly (string | undefined)[];
  error?: string;
  onConsultStep: (name: string) => void;
}) {
  if (!isMap(document.contents)) return null;
  const workflow = document.contents;
  const steps = workflowYamlValue(document, workflow.get('steps', true));
  const name = workflowYamlValue(document, workflow.get('name', true));
  const initialStep = workflowYamlValue(document, workflow.get('initial_step', true));
  const maxSteps = workflowYamlValue(document, workflow.get('max_steps', true));
  const description = workflowYamlValue(document, workflow.get('description', true));
  const extra = workflow.items.filter(({ key }) => !isScalar(key)
    || !['name', 'description', 'initial_step', 'max_steps', 'steps'].includes(String(key.value)));
  const customName = typeof name === 'string' && name !== file.replace(/\.ya?ml$/iu, '') ? name : undefined;
  const stepLimit = maxSteps === 'infinite' ? '無制限' : typeof maxSteps === 'number' ? `${maxSteps}回` : undefined;
  return <div className="workflow-tree">
    {typeof description === 'string' && <p className="workflow-description">{description}</p>}
    {(customName !== undefined || typeof initialStep === 'string' || stepLimit !== undefined) && <dl className="workflow-facts">
      {customName !== undefined && <div><dt>名前</dt><dd>{customName}</dd></div>}
      {typeof initialStep === 'string' && <div><dt>開始ステップ</dt><dd>{initialStep}</dd></div>}
      {stepLimit !== undefined && <div><dt>ステップ上限</dt><dd>{stepLimit}</dd></div>}
    </dl>}
    {isSeq(steps) && <section className="workflow-tree" aria-label="ステップ">
      <h3>ステップ</h3>
      {error !== undefined && <p role="alert">{error}</p>}
      <ol className="workflow-steps">
        {steps.items.map((item, index) => <WorkflowStep key={index} document={document} item={workflowYamlValue(document, item)} name={names[index]}
          position={index + 1} onConsult={onConsultStep} />)}
      </ol>
    </section>}
    {extra.length > 0 && <details className="workflow-field-group">
      <summary>Workflow の設定</summary>
      <div className="workflow-tree">{extra.map(({ key, value }, index) =>
        <WorkflowValue key={index} label={isScalar(key) ? String(key.value) : '項目'} value={value} />)}</div>
    </details>}
  </div>;
}

function WorkflowStep({ document, item, name, position, onConsult }: {
  document: Document;
  item: unknown;
  name: string | undefined;
  position: number;
  onConsult: (name: string) => void;
}) {
  const reference = isMap(item) ? workflowYamlValue(document, item.get('uses', true)) : undefined;
  const description = isMap(item) ? workflowYamlValue(document, item.get('description', true)) : undefined;
  const rules = isMap(item) ? workflowYamlValue(document, item.get('rules', true)) : undefined;
  const transitions = isSeq(rules) ? rules.items.map((rule) => toTransition(document, workflowYamlValue(document, rule))) : [];
  const extra = isMap(item) ? item.items.filter(({ key }) => {
    if (!isScalar(key)) return true;
    if (key.value === 'rules') return transitions.length === 0 || transitions.some(({ complete }) => !complete);
    return key.value !== 'name' && key.value !== 'description';
  }) : [];
  return <li className="workflow-step-card">
    <div className="scope workflow-step-heading">
      <h4>{name ?? (typeof reference === 'string' ? reference : `ステップ ${position}`)}</h4>
      {name !== undefined && <button type="button" aria-label={`${name} についてAIに相談`} onClick={() => onConsult(name)}>AIに相談</button>}
    </div>
    {typeof description === 'string' && <p className="workflow-description">{description}</p>}
    {transitions.some(({ label }) => label !== undefined) && <ul className="workflow-transitions" aria-label="遷移">
      {transitions.map(({ label, destination }, index) => label !== undefined && <li key={index}>
        <span>{label}</span><span aria-hidden="true">→</span><span className="workflow-transition-destination">{destination}</span>
      </li>)}
    </ul>}
    {extra.length > 0 && <details className="workflow-field-group">
      <summary>ステップの設定</summary>
      <div className="workflow-tree">{extra.map(({ key, value }, index) =>
        <WorkflowValue key={index} label={isScalar(key) ? String(key.value) : '項目'} value={value} />)}</div>
    </details>}
    {!isMap(item) && <WorkflowValue label="ステップの設定" value={item} />}
  </li>;
}

function toTransition(document: Document, rule: unknown): { label?: string; destination?: string; complete: boolean } {
  if (!isMap(rule)) return { complete: false };
  const label = workflowYamlValue(document, rule.get('condition', true));
  const next = workflowYamlValue(document, rule.get('next', true));
  const returned = workflowYamlValue(document, rule.get('return', true));
  if (typeof label !== 'string') return { complete: false };
  const destination = typeof returned === 'string' ? `戻り値 ${returned}`
    : next === 'COMPLETE' ? '完了' : next === 'ABORT' ? '中止' : next;
  if (typeof destination !== 'string') return { complete: false };
  const complete = rule.items.every(({ key }) => isScalar(key) && ['condition', 'next', 'return'].includes(String(key.value)));
  return { label, destination, complete };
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
