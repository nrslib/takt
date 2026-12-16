import { workflowCardOutputLabel, type WorkflowDiagramCard } from '../workflow-card-layout.js';

export function DiagramCard({ card, selected, current, moving, destination, onOpen, onOpenCall }: {
  card: WorkflowDiagramCard;
  selected: boolean;
  current: boolean;
  moving: boolean;
  destination: boolean;
  onOpen: (index: number, trigger: HTMLButtonElement) => void;
  onOpenCall?: (name: string, trigger: HTMLButtonElement) => void;
}) {
  const style = { left: card.x, top: card.y, width: card.width, height: card.height };
  const step = card.step;
  if (step === undefined) {
    const label = workflowCardOutputLabel(card.kind);
    return <div className="workflow-diagram-card" data-kind={card.kind} data-destination={destination || undefined}
      data-card-id={card.id} data-selected={selected || undefined} data-moving={moving || undefined} style={style}
      tabIndex={-1} aria-current={current ? 'true' : undefined}>
      <strong>{label ?? card.title}</strong>
      {label !== undefined && <small title={card.title}>{card.title}</small>}
    </div>;
  }
  const metadata = [step.parallel ? step.dynamicParallel ? '動的並列' : '並列' : undefined, card.disconnected ? '開始から未接続' : undefined]
    .filter((part) => part !== undefined).join(' · ');
  const child = step.call === undefined || step.name === undefined ? undefined : { title: step.call, from: step.name };
  const button = <button className="workflow-diagram-card" type="button" data-kind="step" data-destination={destination || undefined}
    data-card-step={step.index} data-card-id={card.id} data-selected={selected || undefined} data-moving={moving || undefined}
    style={child === undefined ? style : undefined}
    aria-label={`${step.title} のステップを開く`} aria-haspopup="dialog" aria-current={current ? 'step' : undefined}
    onClick={(event) => onOpen(step.index, event.currentTarget)}>
    <strong title={step.title}>{step.title}</strong>
    {metadata !== '' && <small title={metadata}>{metadata}</small>}
    {child === undefined && step.description !== undefined && <small title={step.description}>{step.description}</small>}
  </button>;
  if (child === undefined) return button;
  return <div className="workflow-card-call" data-moving={moving || undefined} style={style}>
    {button}
    {onOpenCall === undefined ? <span className="workflow-card-call-label" title={child.title}>{child.title}</span>
      : <button type="button" className="workflow-card-call-link" data-workflow-call="" aria-haspopup="dialog"
      aria-label={`サブ Workflow ${child.title} を開く`} title={child.title}
      onClick={(event) => onOpenCall(child.from, event.currentTarget)}>{child.title} <span aria-hidden="true">›</span></button>}
  </div>;
}
