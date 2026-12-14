import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { layoutWorkflowCards } from '../workflow-card-layout.js';
import type { WorkflowStepOutline } from '../workflow-outline.js';

type Layout = ReturnType<typeof layoutWorkflowCards>;
type Card = Layout['cards'][number];
type Point = { x: number; y: number };

export function WorkflowCardDiagram({ steps, byName, initial, description, selectedIndex, onSelect, onClose }: {
  steps: readonly WorkflowStepOutline[];
  byName: ReadonlyMap<string, WorkflowStepOutline>;
  initial: WorkflowStepOutline | undefined;
  description?: string;
  selectedIndex: number | undefined;
  onSelect: (index: number) => void;
  onClose: () => void;
}) {
  const layout = useMemo(() => layoutWorkflowCards(steps, byName, initial), [steps, byName, initial]);
  const viewport = useRef<HTMLDivElement>(null);
  const zoomPosition = useRef<Point>(undefined);
  const alignedLayout = useRef<Layout>(undefined);
  const pan = useRef<{ pointer: number; start: Point; scroll: Point }>(undefined);
  const [panning, setPanning] = useState(false);
  const [scale, setScale] = useState(1);
  const selected = selectedIndex === undefined ? undefined : layout.nodes.get(selectedIndex);
  const links = layout.edges.filter((edge) => edge.from === selected);
  const transitions = selected === undefined ? [] : layout.outgoing.get(selected) ?? [];
  const destinations = new Set(transitions.map((edge) => edge.to));

  useLayoutEffect(() => {
    if (selected === undefined || alignedLayout.current === layout) return;
    const frame = requestAnimationFrame(() => {
      const panel = viewport.current;
      if (panel !== null) {
        revealCard(panel, selected, scale, layout.outgoing);
        alignedLayout.current = layout;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [layout, scale, selected]);

  useLayoutEffect(() => {
    const position = zoomPosition.current;
    if (position === undefined) return;
    zoomPosition.current = undefined;
    viewport.current?.scrollTo({ left: position.x, top: position.y, behavior: 'instant' });
  }, [scale]);

  function choose(node: Card) {
    if (node.step === undefined) return;
    onSelect(node.step.index);
  }

  function follow(node: Card) {
    choose(node);
    const panel = viewport.current;
    if (panel === null || node.step === undefined) return;
    revealCard(panel, node, scale, layout.outgoing);
    panel.querySelector<HTMLButtonElement>(`[data-card-step="${node.step.index}"]`)?.focus({ preventScroll: true });
  }

  function fitScale(panel: HTMLElement) {
    return Math.min(1, panel.clientWidth / layout.width, panel.clientHeight / layout.height);
  }

  function zoom(multiplier: number) {
    const panel = viewport.current;
    if (panel === null) return;
    const next = Math.min(2.5, Math.max(Math.min(0.25, fitScale(panel)), scale * multiplier));
    if (next === scale) return;
    const ratio = next / scale;
    const x = panel.clientWidth / 2;
    const y = panel.clientHeight / 2;
    zoomPosition.current = { x: (panel.scrollLeft + x) * ratio - x, y: (panel.scrollTop + y) * ratio - y };
    setScale(next);
  }

  function fit() {
    const panel = viewport.current;
    if (panel === null) return;
    setScale(fitScale(panel));
    panel.scrollTo({ left: 0, top: 0, behavior: 'instant' });
  }

  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'mouse' || event.button !== 0 || !(event.target instanceof Element) ||
      event.target.closest('button') !== null) return;
    const panel = event.currentTarget;
    pan.current = { pointer: event.pointerId, start: { x: event.clientX, y: event.clientY },
      scroll: { x: panel.scrollLeft, y: panel.scrollTop } };
    panel.setPointerCapture(event.pointerId);
    setPanning(true);
  }

  function movePan(event: PointerEvent<HTMLDivElement>) {
    const active = pan.current;
    if (active === undefined || active.pointer !== event.pointerId) return;
    event.currentTarget.scrollTo({
      left: active.scroll.x + active.start.x - event.clientX,
      top: active.scroll.y + active.start.y - event.clientY,
      behavior: 'instant',
    });
  }

  function endPan(event: PointerEvent<HTMLDivElement>) {
    if (pan.current?.pointer !== event.pointerId) return;
    pan.current = undefined;
    setPanning(false);
  }

  return <>
    {description !== undefined && <p className="workflow-card-description">{description}</p>}
    <div className="workflow-card-controls">
      <button type="button" aria-label="縮小" onClick={() => zoom(1 / 1.2)}>−</button>
      <output aria-label="倍率">{Math.max(0.1, Math.round(scale * 1000) / 10)}%</output>
      <button type="button" aria-label="拡大" onClick={() => zoom(1.2)}>＋</button>
      <button type="button" onClick={fit}>全体を表示</button>
      <button type="button" data-initial-focus onClick={onClose}>閉じる</button>
    </div>
    <div className="workflow-card-viewport" ref={viewport} tabIndex={0} role="region" aria-label="Workflow のフロー"
      data-panning={panning || undefined} onPointerDown={startPan} onPointerMove={movePan} onLostPointerCapture={endPan}>
      <div className="workflow-card-extent" style={{ width: layout.width * scale, height: layout.height * scale }}>
        <div className="workflow-card-map" style={{ width: layout.width, height: layout.height, transform: `scale(${scale})` }}>
          <svg className="workflow-card-edges" width={layout.width} height={layout.height} aria-hidden="true">
            {layout.edges.map((edge, index) => edge.from === selected ? null : <Path key={index} edge={edge} />)}
            {links.map((edge, index) => <Path key={index} edge={edge} active />)}
          </svg>
          {layout.cards.map((node) => <DiagramCard key={node.id} card={node} selected={node === selected}
            destination={destinations.has(node)} onSelect={choose} />)}
          {links.map(({ conditions, labelX, labelY, labelBelow }, index) => <span key={index} className="workflow-card-condition"
            aria-hidden="true" data-below={labelBelow || undefined} style={{ left: labelX, top: labelY }}>
            {conditions.length === 1 ? conditions[0] : `条件 ${conditions.length} 件`}
          </span>)}
        </div>
      </div>
    </div>
    {selected !== undefined && <section className="workflow-card-transitions" aria-label="選択中のステップの遷移">
      <h3>{selected.title} の遷移</h3>
      {transitions.length === 0 ? <p className="small">遷移はありません。</p> : <ul>
        {transitions.map(({ to, condition, returning }, index) => {
          const content = <><span>{condition}</span><strong>› {cardTitle(to)}{returning && ' に戻る'}</strong></>;
          return <li key={index} data-kind={to.kind}>{to.step === undefined
            ? <span className="workflow-card-terminal-route">{content}</span>
            : <button type="button" onClick={() => follow(to)}>{content}</button>}</li>;
        })}
      </ul>}
    </section>}
  </>;
}

function revealCard(panel: HTMLElement, card: Card, scale: number, outgoing: Layout['outgoing']) {
  const margin = 20;
  let left = card.x * scale;
  let top = card.y * scale;
  let right = (card.x + card.width) * scale;
  let bottom = (card.y + card.height) * scale;
  for (const { to } of outgoing.get(card) ?? []) {
    const nextLeft = Math.min(left, to.x * scale);
    const nextTop = Math.min(top, to.y * scale);
    const nextRight = Math.max(right, (to.x + to.width) * scale);
    const nextBottom = Math.max(bottom, (to.y + to.height) * scale);
    if (nextRight - nextLeft + 2 * margin <= panel.clientWidth && nextBottom - nextTop + 2 * margin <= panel.clientHeight) {
      left = nextLeft;
      top = nextTop;
      right = nextRight;
      bottom = nextBottom;
    }
  }
  const x = (card.x + card.width / 2) * scale - panel.clientWidth * 0.3;
  const y = (card.y + card.height / 2) * scale - panel.clientHeight / 2;
  panel.scrollTo({
    left: Math.min(left - margin, Math.max(right + margin - panel.clientWidth, x)),
    top: Math.min(top - margin, Math.max(bottom + margin - panel.clientHeight, y)),
    behavior: 'instant',
  });
}

function Path({ edge, active }: { edge: Layout['edges'][number]; active?: true }) {
  return <g className="workflow-card-edge" data-primary={edge.primary || undefined} data-active={active} data-returning={edge.returning || undefined}>
    <path d={edge.path} />
    <path className="workflow-card-arrow" d={edge.arrow} />
  </g>;
}

function cardTitle(card: Card): string {
  if (card.kind === 'return') return `戻り値 · ${card.title}`;
  if (card.kind === 'unknown') return `遷移先を確認 · ${card.title}`;
  return card.title;
}

function DiagramCard({ card, selected, destination, onSelect }: {
  card: Card;
  selected: boolean;
  destination: boolean;
  onSelect: (card: Card) => void;
}) {
  const style = { left: card.x, top: card.y, width: card.width, height: card.height };
  const step = card.step;
  if (step === undefined) {
    return <div className="workflow-diagram-card" data-kind={card.kind} data-destination={destination || undefined}
      style={style}><strong>{cardTitle(card)}</strong></div>;
  }
  const metadata = [step.call === undefined ? undefined : `サブ Workflow · ${step.call}`,
    step.parallel ? step.dynamicParallel ? '動的並列' : '並列' : undefined, card.disconnected ? '開始から未接続' : undefined]
    .filter((part) => part !== undefined).join(' · ');
  return <button className="workflow-diagram-card" type="button" data-kind="step" data-destination={destination || undefined}
    data-card-step={step.index} style={style} aria-label={`${step.title} のステップを開く`} aria-current={selected ? 'step' : undefined}
    onClick={() => onSelect(card)}>
    <strong title={step.title}>{step.title}</strong>
    {metadata !== '' && <small title={metadata}>{metadata}</small>}
    {step.description !== undefined && <small title={step.description}>{step.description}</small>}
  </button>;
}
