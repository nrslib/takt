import { workflowCardOutputLabel, type WorkflowDiagramCard } from '../workflow-card-layout.js';

export interface WorkflowStepTransition {
  to: WorkflowDiagramCard;
  condition?: string;
  returning?: true;
}

export function WorkflowStepTransitions({ transitions, onFollow }: {
  transitions: readonly WorkflowStepTransition[];
  onFollow: (to: WorkflowDiagramCard) => void;
}) {
  return <section className="workflow-step-transitions" aria-label="遷移">
    <h4>遷移</h4>
    {transitions.length === 0 ? <p className="small">遷移はありません。</p> : <ul>
      {transitions.map(({ to, condition, returning }, index) => {
        const output = workflowCardOutputLabel(to.kind);
        const destination = output === undefined ? to.title : `${output} · ${to.title}`;
        return <li key={index} data-kind={to.kind}>
          <button type="button" onClick={() => onFollow(to)}>
            <span aria-hidden="true">›</span> <strong>{destination}{returning && ' に戻る'}</strong>
          </button>
          {condition !== undefined && <TransitionCondition condition={condition} />}
        </li>;
      })}
    </ul>}
  </section>;
}

function TransitionCondition({ condition }: { condition: string }) {
  if (condition.length <= 120 && !condition.includes('\n')) return <p>{condition}</p>;
  return <details>
    <summary>条件を表示</summary>
    <p>{condition}</p>
  </details>;
}
