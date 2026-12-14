import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { layoutWorkflowCards, positionWorkflowCards, type WorkflowCardOffset } from '../workflow-card-layout.js';
import type { WorkflowStepOutline } from '../workflow-outline.js';

type Layout = ReturnType<typeof positionWorkflowCards>;
type Card = Layout['cards'][number];
type Point = { x: number; y: number };
type CardMove = { index: number; offset: WorkflowCardOffset };
type Gesture = { pointer: number; start: Point; scroll: Point } & (
  { kind: 'pan' } | { kind: 'card'; index: number; origin: Point; move?: CardMove }
);
const DRAG_THRESHOLD = 5;

export function WorkflowCardDiagram({ steps, byName, initial, selectedIndex, offsets, onOpenStep, onFollowStep, onMove, onReset, children }: {
  steps: readonly WorkflowStepOutline[];
  byName: ReadonlyMap<string, WorkflowStepOutline>;
  initial: WorkflowStepOutline | undefined;
  selectedIndex: number | undefined;
  offsets: ReadonlyMap<number, WorkflowCardOffset>;
  onOpenStep: (index: number, trigger: HTMLButtonElement) => void;
  onFollowStep: (index: number) => void;
  onMove: (move: CardMove) => void;
  onReset: () => void;
  children: ReactNode;
}) {
  const arrangement = useMemo(() => layoutWorkflowCards(steps, byName, initial), [steps, byName, initial]);
  const viewport = useRef<HTMLDivElement>(null);
  const fitButton = useRef<HTMLButtonElement>(null);
  const zoomPosition = useRef<Point>(undefined);
  const alignedLayout = useRef<typeof arrangement>(undefined);
  const gesture = useRef<Gesture>(undefined);
  const suppressClick = useRef(false);
  const [panning, setPanning] = useState(false);
  const [scale, setScale] = useState(1);
  const [moving, setMoving] = useState<CardMove>();
  const layout = useMemo(() => positionWorkflowCards(arrangement, offsets, moving), [arrangement, offsets, moving]);
  const selected = selectedIndex === undefined ? undefined : layout.nodes.get(selectedIndex);
  const links = layout.edges.filter((edge) => edge.from === selected);
  const transitions = selected === undefined ? [] : layout.outgoing.get(selected) ?? [];
  const destinations = new Set(transitions.map((edge) => edge.to));

  useLayoutEffect(() => {
    if (selected === undefined || alignedLayout.current === arrangement) return;
    const frame = requestAnimationFrame(() => {
      const panel = viewport.current;
      if (panel !== null) {
        revealCard(panel, selected, scale, layout.outgoing);
        alignedLayout.current = arrangement;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [arrangement, layout, scale, selected]);

  useLayoutEffect(() => {
    const position = zoomPosition.current;
    if (position === undefined) return;
    zoomPosition.current = undefined;
    viewport.current?.scrollTo({ left: position.x, top: position.y, behavior: 'instant' });
  }, [scale]);

  function follow(node: Card) {
    const panel = viewport.current;
    if (panel === null || node.step === undefined) return;
    onFollowStep(node.step.index);
    revealCard(panel, node, scale, layout.outgoing);
    const button = panel.querySelector<HTMLButtonElement>(`[data-card-step="${node.step.index}"]`);
    button?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    button?.focus({ preventScroll: true });
  }

  function fitScale(panel: HTMLElement) {
    return Math.min(1, Math.max(1, panel.clientWidth) / layout.width, Math.max(1, panel.clientHeight) / layout.height);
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

  function startGesture(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
    suppressClick.current = false;
    const panel = event.currentTarget;
    const start = { pointer: event.pointerId, start: { x: event.clientX, y: event.clientY },
      scroll: { x: panel.scrollLeft, y: panel.scrollTop } };
    const button = event.target.closest<HTMLElement>('[data-card-step]');
    if (button !== null) {
      const index = Number(button.dataset.cardStep);
      const base = arrangement.nodes.get(index);
      const current = layout.nodes.get(index);
      if (base === undefined || current === undefined) return;
      gesture.current = { ...start, kind: 'card', index, origin: { x: current.x - base.x, y: current.y - base.y } };
      return;
    }
    if (event.pointerType !== 'mouse') return;
    gesture.current = { ...start, kind: 'pan' };
    panel.setPointerCapture(event.pointerId);
    setPanning(true);
  }

  function moveGesture(event: PointerEvent<HTMLDivElement>) {
    const active = gesture.current;
    if (active === undefined || active.pointer !== event.pointerId) return;
    const panel = event.currentTarget;
    const x = event.clientX - active.start.x;
    const y = event.clientY - active.start.y;
    if (active.kind === 'pan') {
      panel.scrollTo({ left: active.scroll.x - x, top: active.scroll.y - y, behavior: 'instant' });
      return;
    }
    if (active.move === undefined) {
      if (Math.hypot(x, y) < DRAG_THRESHOLD) return;
      panel.setPointerCapture(event.pointerId);
      suppressClick.current = true;
    }
    const offset = {
      x: active.origin.x + (x + panel.scrollLeft - active.scroll.x) / scale,
      y: active.origin.y + (y + panel.scrollTop - active.scroll.y) / scale,
    };
    active.move = { index: active.index, offset };
    setMoving(active.move);
  }

  function endGesture(event: PointerEvent<HTMLDivElement>) {
    const active = gesture.current;
    if (active?.pointer !== event.pointerId) return;
    gesture.current = undefined;
    if (active.kind === 'pan') setPanning(false);
    else if (active.move !== undefined) {
      if (event.type === 'pointerup') onMove(active.move);
      setMoving(undefined);
    }
  }

  return <div className="workflow-card-diagram">
    <div className="workflow-card-controls">
      <button type="button" aria-label="縮小" onClick={() => zoom(1 / 1.2)}>−</button>
      <output aria-label="倍率">{Math.max(0.1, Math.round(scale * 1000) / 10)}%</output>
      <button type="button" aria-label="拡大" onClick={() => zoom(1.2)}>＋</button>
      <button type="button" ref={fitButton} onClick={fit}>全体を表示</button>
      {offsets.size > 0 && <button type="button" aria-label="自動配置に戻す" title="自動配置に戻す" onClick={() => {
        onReset();
        fitButton.current?.focus({ preventScroll: true });
      }}>
        <span className="workflow-card-reset-label">自動配置に戻す</span>
        <span className="workflow-card-reset-icon" aria-hidden="true">↺</span>
      </button>}
    </div>
    <div className="workflow-card-canvas">
      <div className="workflow-card-viewport" ref={viewport} tabIndex={0} role="region" aria-label="Workflow のフロー"
        data-panning={panning || undefined} data-moving={moving !== undefined || undefined}
        onPointerDown={startGesture} onPointerMove={moveGesture} onPointerUp={endGesture}
        onPointerCancel={endGesture} onLostPointerCapture={(event) => {
          if (event.target === event.currentTarget) endGesture(event);
        }} onPointerLeave={(event) => {
          if (gesture.current?.kind === 'card' && gesture.current.move === undefined) endGesture(event);
        }} onClickCapture={(event) => {
          if (!suppressClick.current || event.detail === 0) return;
          suppressClick.current = false;
          event.stopPropagation();
        }}>
        <div className="workflow-card-extent" style={{ width: layout.width * scale, height: layout.height * scale }}>
          <div className="workflow-card-map" style={{ width: layout.width, height: layout.height, transform: `scale(${scale})` }}>
            <svg className="workflow-card-edges" width={layout.width} height={layout.height} aria-hidden="true">
              {layout.edges.map((edge, index) => edge.from === selected ? null : <Path key={index} edge={edge} />)}
              {links.map((edge, index) => <Path key={index} edge={edge} active />)}
            </svg>
            {layout.cards.map((node) => <DiagramCard key={node.id} card={node} selected={node === selected}
              moving={node.step !== undefined && node.step.index === moving?.index}
              destination={destinations.has(node)} onOpen={onOpenStep} />)}
            {links.map(({ conditions, labelX, labelY, labelBelow }, index) => <span key={index} className="workflow-card-condition"
              aria-hidden="true" data-below={labelBelow || undefined} style={{ left: labelX, top: labelY }}>
              {conditions.length === 1 ? conditions[0] : `条件 ${conditions.length} 件`}
            </span>)}
          </div>
        </div>
      </div>
      {children}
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
  </div>;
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

const OUTPUT_LABELS: Partial<Record<Card['kind'], string>> = { return: '親へ返す', unknown: '遷移先不明' };

function cardTitle(card: Card): string {
  const label = OUTPUT_LABELS[card.kind];
  return label === undefined ? card.title : `${label} · ${card.title}`;
}

function DiagramCard({ card, selected, moving, destination, onOpen }: {
  card: Card;
  selected: boolean;
  moving: boolean;
  destination: boolean;
  onOpen: (index: number, trigger: HTMLButtonElement) => void;
}) {
  const style = { left: card.x, top: card.y, width: card.width, height: card.height };
  const step = card.step;
  if (step === undefined) {
    const label = OUTPUT_LABELS[card.kind];
    return <div className="workflow-diagram-card" data-kind={card.kind} data-destination={destination || undefined}
      style={style}>
      <strong>{label ?? card.title}</strong>
      {label !== undefined && <small title={card.title}>{card.title}</small>}
    </div>;
  }
  const metadata = [step.call === undefined ? undefined : `サブ Workflow · ${step.call}`,
    step.parallel ? step.dynamicParallel ? '動的並列' : '並列' : undefined, card.disconnected ? '開始から未接続' : undefined]
    .filter((part) => part !== undefined).join(' · ');
  return <button className="workflow-diagram-card" type="button" data-kind="step" data-destination={destination || undefined}
    data-card-step={step.index} data-moving={moving || undefined} style={style}
    aria-label={`${step.title} のステップを開く`} aria-haspopup="dialog" aria-current={selected ? 'step' : undefined}
    onClick={(event) => onOpen(step.index, event.currentTarget)}>
    <strong title={step.title}>{step.title}</strong>
    {metadata !== '' && <small title={metadata}>{metadata}</small>}
    {step.description !== undefined && <small title={step.description}>{step.description}</small>}
  </button>;
}
