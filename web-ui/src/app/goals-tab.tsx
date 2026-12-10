import { useRef, type PointerEvent, type Ref } from 'react';

const SWIPE_DISTANCE = 20;

export function GoalsTab({ buttonRef, expanded, onToggle }: {
  buttonRef: Ref<HTMLButtonElement>;
  expanded: boolean;
  onToggle: (button: HTMLButtonElement) => void;
}) {
  const start = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);

  function startSwipe(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    suppressClick.current = false;
    start.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function stopSwipe(event: PointerEvent<HTMLButtonElement>) {
    if (start.current?.pointerId === event.pointerId) start.current = null;
  }

  function completeSwipe(event: PointerEvent<HTMLButtonElement>) {
    const anchor = start.current;
    if (anchor?.pointerId !== event.pointerId) return;
    start.current = null;
    const dx = event.clientX - anchor.x;
    const dy = event.clientY - anchor.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_DISTANCE) return;
    // Pointer capture can emit a click on the same button after a completed drag.
    suppressClick.current = true;
    if (Math.abs(dx) > Math.abs(dy) && (expanded ? dx > 0 : dx < 0)) onToggle(event.currentTarget);
  }

  return <button ref={buttonRef} className="goals-tab" type="button" aria-label="Goals" title="Goals"
    aria-controls="selected-detail" aria-expanded={expanded}
    onPointerDown={startSwipe} onPointerUp={completeSwipe} onPointerCancel={stopSwipe} onLostPointerCapture={stopSwipe}
    onClick={(event) => {
      if (event.detail !== 0 && suppressClick.current) {
        suppressClick.current = false;
        return;
      }
      onToggle(event.currentTarget);
    }}>
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="4" /><circle cx="12" cy="12" r="1" fill="currentColor" />
    </svg>
  </button>;
}
