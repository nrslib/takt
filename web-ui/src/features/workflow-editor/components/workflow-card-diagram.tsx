import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode, type Ref } from 'react';
import { positionWorkflowCards, type WorkflowCardArrangement, type WorkflowCardMove, type WorkflowCardOffset } from '../workflow-card-layout.js';
import { DiagramCard } from './workflow-diagram-card.js';

type Layout = ReturnType<typeof positionWorkflowCards>;
type Card = Layout['cards'][number];
type Point = { x: number; y: number };
type Zoom = { scale: number; position: Point };
type Gesture = { pointer: number; start: Point; scroll: Point } & (
  { kind: 'pan' } | { kind: 'card'; id: string; origin: Point; move?: WorkflowCardMove }
);
const DRAG_THRESHOLD = 5;
const WHEEL_ZOOM_SPEED = 0.002;

export interface WorkflowRouteSelection {
  fromId: string;
  toId: string;
}

export function WorkflowCardDiagram({ arrangement, selectedId, currentId, route, offsets, onOpenStep, onOpenCall, onMove, onReset, expansion, chatToggle, children }: {
  arrangement: WorkflowCardArrangement;
  selectedId: string | undefined;
  currentId: string | undefined;
  route: WorkflowRouteSelection | undefined;
  offsets: ReadonlyMap<string, WorkflowCardOffset>;
  onOpenStep: (index: number, trigger: HTMLButtonElement) => void;
  onOpenCall?: (name: string, trigger: HTMLButtonElement) => void;
  onMove: (move: WorkflowCardMove) => void;
  onReset: () => void;
  expansion?: { expanded: boolean; onToggle: () => void };
  chatToggle?: ReactNode;
  children: ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const fitButton = useRef<HTMLButtonElement>(null);
  const pendingZoom = useRef<Zoom>(undefined);
  const appliedZoomScroll = useRef<{ position: Point; actual: Point }>(undefined);
  const alignedLayout = useRef<typeof arrangement>(undefined);
  const gesture = useRef<Gesture>(undefined);
  const suppressClick = useRef(false);
  const [panning, setPanning] = useState(false);
  const [zoom, setZoom] = useState<Zoom>({ scale: 1, position: { x: 0, y: 0 } });
  const { scale } = zoom;
  const [moving, setMoving] = useState<WorkflowCardMove>();
  const layout = useMemo(() => positionWorkflowCards(arrangement, offsets, moving), [arrangement, offsets, moving]);
  const selected = layout.cards.find((card) => card.id === selectedId);
  const links = layout.edges.filter((edge) => edge.from === selected);
  const destinations = new Set(links.map((edge) => edge.to));
  const isActiveEdge = (edge: Layout['edges'][number]) =>
    edge.from === selected || (route?.fromId === edge.from.id && route.toId === edge.to.id);
  const focusedRoute = useRef<WorkflowRouteSelection>(undefined);

  useLayoutEffect(() => {
    if (route === undefined || focusedRoute.current === route || selected?.id !== route.toId) return;
    const panel = viewport.current;
    const target = panel?.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(route.toId)}"]`);
    if (panel === null || !target) return;
    focusedRoute.current = route;
    alignedLayout.current = arrangement;
    revealCard(panel, selected, scale, layout.outgoing);
    target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    target.focus({ preventScroll: true });
  }, [arrangement, layout, route, scale, selected]);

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
    const panel = viewport.current;
    if (panel === null) return;
    if (pendingZoom.current === zoom) pendingZoom.current = undefined;
    const position = {
      x: Math.max(0, Math.min(zoom.position.x, panel.scrollWidth - panel.clientWidth)),
      y: Math.max(0, Math.min(zoom.position.y, panel.scrollHeight - panel.clientHeight)),
    };
    panel.scrollTo({ left: position.x, top: position.y, behavior: 'instant' });
    appliedZoomScroll.current = { position, actual: { x: panel.scrollLeft, y: panel.scrollTop } };
  }, [zoom]);

  const onWheel = useEffectEvent((panel: HTMLElement, event: WheelEvent) => {
    if (!event.cancelable || !event.metaKey || event.ctrlKey) return;
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? panel.clientHeight : 1;
    if (event.deltaY === 0) return;
    event.preventDefault();
    if (gesture.current !== undefined) return;
    const bounds = panel.getBoundingClientRect();
    zoomAt(panel, Math.exp(-event.deltaY * unit * WHEEL_ZOOM_SPEED), {
      x: event.clientX - bounds.left - panel.clientLeft,
      y: event.clientY - bounds.top - panel.clientTop,
    });
  });

  useLayoutEffect(() => {
    const panel = viewport.current;
    if (panel === null) return;
    const handleWheel = (event: WheelEvent) => onWheel(panel, event);
    panel.addEventListener('wheel', handleWheel, { passive: false });
    return () => panel.removeEventListener('wheel', handleWheel);
  }, []);

  function fitScale(panel: HTMLElement) {
    const availableHeight = panel.clientHeight - Number.parseFloat(getComputedStyle(panel).paddingBottom);
    return Math.min(1, Math.max(1, panel.clientWidth) / layout.width, Math.max(1, availableHeight) / layout.height);
  }

  function updateZoom(next: Zoom) {
    pendingZoom.current = next;
    setZoom(next);
  }

  function zoomAt(panel: HTMLElement, multiplier: number, anchor: Point) {
    const currentScale = pendingZoom.current?.scale ?? scale;
    const next = Math.min(2.5, Math.max(Math.min(0.25, fitScale(panel)), currentScale * multiplier));
    if (next === currentScale) return;
    const applied = appliedZoomScroll.current;
    // Keep fractions that the browser rounds away until that axis is scrolled independently.
    const position = pendingZoom.current?.position ?? {
      x: applied?.actual.x === panel.scrollLeft ? applied.position.x : panel.scrollLeft,
      y: applied?.actual.y === panel.scrollTop ? applied.position.y : panel.scrollTop,
    };
    const ratio = next / currentScale;
    updateZoom({ scale: next, position: {
      x: (position.x + anchor.x) * ratio - anchor.x,
      y: (position.y + anchor.y) * ratio - anchor.y,
    } });
  }

  function zoomAtCenter(multiplier: number) {
    const panel = viewport.current;
    if (panel === null) return;
    zoomAt(panel, multiplier, { x: panel.clientWidth / 2, y: panel.clientHeight / 2 });
  }

  function fit() {
    const panel = viewport.current;
    if (panel === null) return;
    updateZoom({ scale: fitScale(panel), position: { x: 0, y: 0 } });
  }

  function startGesture(event: PointerEvent<HTMLDivElement>) {
    if (gesture.current !== undefined || !event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
    suppressClick.current = false;
    if (event.target.closest('[data-workflow-call]') !== null) return;
    const panel = event.currentTarget;
    const start = { pointer: event.pointerId, start: { x: event.clientX, y: event.clientY },
      scroll: { x: panel.scrollLeft, y: panel.scrollTop } };
    const id = event.target.closest<HTMLElement>('[data-card-id]')?.dataset.cardId;
    if (id !== undefined) {
      const base = arrangement.cards.find((node) => node.id === id);
      const current = layout.cards.find((node) => node.id === id);
      if (base === undefined || current === undefined) return;
      gesture.current = { ...start, kind: 'card', id, origin: { x: current.x - base.x, y: current.y - base.y } };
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
    active.move = { id: active.id, offset };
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
    } else if (event.type === 'pointerup' && event.pointerType === 'touch' && event.target instanceof Element) {
      const button = event.target.closest<HTMLButtonElement>('button[data-card-step]');
      const step = button?.dataset.cardStep;
      // A touch drag can suppress the next browser click even when both pointer events reach the card.
      if (button && step !== undefined && button.dataset.cardId === active.id) {
        suppressClick.current = true;
        onOpenStep(Number(step), button);
      }
    }
  }

  return <div className="workflow-card-diagram">
    <div className="workflow-card-actions">
      <WorkflowCanvasControls scale={scale} expansion={expansion} fitRef={fitButton} onFit={fit} onZoom={zoomAtCenter}
        onReset={offsets.size === 0 ? undefined : () => {
          onReset();
          fitButton.current?.focus({ preventScroll: true });
        }} />
      {chatToggle}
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
              {layout.edges.map((edge, index) => isActiveEdge(edge) ? null : <Path key={index} edge={edge} />)}
              {layout.edges.map((edge, index) => isActiveEdge(edge) ? <Path key={index} edge={edge} active /> : null)}
            </svg>
            {layout.cards.map((node) => <DiagramCard key={node.id} card={node} selected={node === selected}
              current={node.id === currentId} moving={node.id === moving?.id}
              destination={destinations.has(node)} onOpen={onOpenStep} onOpenCall={onOpenCall} />)}
            {links.map(({ conditions, labelX, labelY, labelBelow }, index) => <span key={index} className="workflow-card-condition"
              aria-hidden="true" data-below={labelBelow || undefined} style={{ left: labelX, top: labelY }}>
              {conditions.length === 1 ? conditions[0] : `条件 ${conditions.length} 件`}
            </span>)}
          </div>
        </div>
      </div>
      {children}
    </div>
  </div>;
}

function WorkflowCanvasControls({ scale, expansion, fitRef, onFit, onZoom, onReset }: {
  scale: number;
  expansion: { expanded: boolean; onToggle: () => void } | undefined;
  fitRef: Ref<HTMLButtonElement>;
  onFit: () => void;
  onZoom: (multiplier: number) => void;
  onReset: (() => void) | undefined;
}) {
  const expandLabel = expansion?.expanded === true ? '元の表示' : 'フローを拡大';
  return <div className="workflow-card-controls" role="group" aria-label="フローの表示操作">
    <button type="button" className="workflow-card-icon-control" aria-label="縮小" onClick={() => onZoom(1 / 1.2)}>−</button>
    <output aria-label="倍率">{Math.max(0.1, Math.round(scale * 1000) / 10)}%</output>
    <button type="button" className="workflow-card-icon-control" aria-label="拡大" onClick={() => onZoom(1.2)}>＋</button>
    <button type="button" ref={fitRef} onClick={onFit}>全体を表示</button>
    {expansion !== undefined && <button type="button" className="workflow-card-icon-control" aria-label={expandLabel} title={expandLabel}
      onClick={expansion.onToggle}>
      <span aria-hidden="true">{expansion.expanded ? '↙' : '⛶'}</span>
    </button>}
    {onReset !== undefined && <button type="button" aria-label="自動配置に戻す" title="自動配置に戻す" onClick={onReset}>
      <span className="workflow-card-reset-label">自動配置に戻す</span>
      <span className="workflow-card-reset-icon" aria-hidden="true">↺</span>
    </button>}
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
