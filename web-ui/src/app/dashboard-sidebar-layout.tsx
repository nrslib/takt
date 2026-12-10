import { useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';

type Side = 'left' | 'right';
type Dimensions = { width: number; min: number; max: number; resize: (value: number, save: boolean) => void };
const COMPACT_WIDTH = 680;
const OVERLAY_WIDTH = 960;
const COLLAPSED_WIDTH = 54;

function viewportWidth() {
  return document.documentElement.clientWidth;
}

function observeViewport(change: () => void) {
  window.addEventListener('resize', change);
  return () => window.removeEventListener('resize', change);
}

function widthPreference(side: Side) {
  const key = 'takt.director.sidebar.' + side;
  return {
    read() {
      try {
        const width = Number(localStorage.getItem(key));
        return width > 0 && Number.isFinite(width) ? width : undefined;
      } catch {
        return undefined;
      }
    },
    save(width: number) {
      try {
        localStorage.setItem(key, String(width));
      } catch {
        // The current dashboard can still resize when browser storage is unavailable.
      }
    },
  };
}

function useWidth(side: Side, min: number, max: number, initial: number): Dimensions {
  const preference = widthPreference(side);
  const [requested, setRequested] = useState(preference.read);
  const constrain = (width: number) => Math.round(Math.min(max, Math.max(min, width)));
  return {
    min, max, width: constrain(requested ?? initial),
    resize(value, save) {
      const width = constrain(value);
      setRequested(width);
      if (save) preference.save(width);
    },
  };
}

export function useDashboardSidebarLayout() {
  const viewport = useSyncExternalStore(observeViewport, viewportWidth);
  // Match the CSS media query using viewport width including the scrollbar.
  const compact = window.innerWidth <= COMPACT_WIDTH;
  const overlay = window.innerWidth <= OVERLAY_WIDTH;
  const [collapseRequested, setCollapsed] = useState(false);
  const collapsed = !compact && collapseRequested;
  const left = useWidth('left', 160, Math.max(160, Math.min(340, Math.floor(viewport * .3))),
    Math.max(180, Math.min(225, viewport * .21)));
  const leftWidth = collapsed ? COLLAPSED_WIDTH : left.width;
  const rightMax = overlay ? Math.max(240, Math.min(640, viewport - 48))
    : Math.max(240, Math.min(640, viewport - leftWidth - 330 - 48));
  const right = useWidth('right', 240, rightMax, Math.max(280, Math.min(360, viewport * .25)));
  const style: CSSProperties & Record<'--left-sidebar-width' | '--left-sidebar-collapsed-width' | '--right-sidebar-width', string> = {
    '--left-sidebar-width': `${left.width}px`,
    '--left-sidebar-collapsed-width': `${COLLAPSED_WIDTH}px`,
    '--right-sidebar-width': `${right.width}px`,
  };
  return { left, right, overlay, collapsed, toggle: () => setCollapsed((current) => !current), style };
}

export function SidebarResizeHandle({ side, dimensions, controls }: { side: Side; dimensions: Dimensions; controls: string }) {
  const { width, min, max, resize } = dimensions;
  const drag = useRef<{ pointer: number; x: number; width: number; current: number } | null>(null);
  const direction = side === 'left' ? 1 : -1;

  function start(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || drag.current !== null) return;
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, x: event.clientX, width, current: width };
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active === null || active.pointer !== event.pointerId) return;
    active.current = active.width + direction * (event.clientX - active.x);
    resize(active.current, false);
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active === null || active.pointer !== event.pointerId) return;
    drag.current = null;
    if (event.type === 'pointerup') active.current = active.width + direction * (event.clientX - active.x);
    resize(active.current, true);
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = event.key === 'ArrowLeft' ? width - direction * 16 : event.key === 'ArrowRight' ? width + direction * 16
      : event.key === 'Home' ? min : event.key === 'End' ? max : undefined;
    if (next === undefined) return;
    event.preventDefault();
    resize(next, true);
  }

  return <div className={`sidebar-resize sidebar-resize-${side}`} role="separator" tabIndex={0}
    aria-controls={controls} aria-orientation="vertical" aria-label={side === 'left' ? 'サイドメニューの幅' : 'Goals の幅'}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} aria-valuetext={`${width} px`}
    onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish} onKeyDown={keyDown} />;
}
