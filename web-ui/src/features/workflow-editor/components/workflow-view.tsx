import { isMap, isScalar, isSeq, type Document } from 'yaml';

export function WorkflowView({ document, names, error, step, onStep }: {
  document: Document;
  names: readonly (string | undefined)[];
  error?: string;
  step: string | undefined;
  onStep: (step: string | undefined) => void;
}) {
  if (!isMap(document.contents)) return null;
  const steps = document.contents.get('steps', true);
  const fields = document.contents.items.filter(({ key }) => !isScalar(key) || key.value !== 'steps');
  return <div className="workflow-tree">
    {fields.map(({ key, value }, index) => <WorkflowValue key={index} label={isScalar(key) ? String(key.value) : '項目'} value={value} />)}
    {isSeq(steps) && <section className="workflow-tree" aria-label="ステップ">
      <h3>ステップ</h3>
      {error !== undefined && <p role="alert">{error}</p>}
      {steps.items.map((item, index) => {
        const name = names[index];
        const reference = isMap(item) ? item.get('uses') : undefined;
        return <details className="workflow-list-item" key={index}>
          <summary>{name ?? (typeof reference === 'string' ? reference : `ステップ ${index + 1}`)}</summary>
          {typeof name === 'string' && <button type="button" aria-pressed={step === name}
            onClick={() => onStep(step === name ? undefined : name)}>チャットの対象にする</button>}
          <WorkflowValue label="詳細" value={item} />
        </details>;
      })}
    </section>}
  </div>;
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
