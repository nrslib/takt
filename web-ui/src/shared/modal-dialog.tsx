import { useEffectEvent, useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';

export function useDialogBackdropDismiss(ref: RefObject<HTMLDialogElement | null>, onDismiss: () => void, enabled = true) {
  const dismiss = useEffectEvent(onDismiss);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog === null || !enabled) return;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let press: { x: number; y: number } | undefined;

    const hitsBackdrop = (event: MouseEvent): boolean => {
      if (event.target !== dialog) return false;
      const { left, right, top, bottom } = dialog.getBoundingClientRect();
      return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
    };

    dialog.addEventListener('pointerdown', (event) => {
      press = event.isPrimary && event.button === 0 && hitsBackdrop(event) ? { x: event.clientX, y: event.clientY } : undefined;
    }, options);
    dialog.addEventListener('pointercancel', () => { press = undefined; }, options);
    dialog.addEventListener('click', (event) => {
      const start = press;
      press = undefined;
      if (start === undefined || event.detail === 0 || !hitsBackdrop(event)
        || Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 5) return;
      event.stopPropagation();
      dismiss();
    }, options);
    return () => controller.abort();
  }, [ref, enabled]);
}

function focusIfAvailable(element: Element | null | undefined): boolean {
  if (!(element instanceof HTMLElement) || !element.isConnected || element.matches(':disabled')) return false;
  element.focus();
  return element.ownerDocument.activeElement === element;
}

export function ModalDialog({ title, onCancel, onBackdropDismiss, children, restoreFocusTo, findReplacementFocus, fallbackFocus, shouldRestoreFocus, className, id }: {
  title: string;
  onCancel: () => void;
  onBackdropDismiss?: () => void;
  children: ReactNode;
  restoreFocusTo?: HTMLElement | null;
  findReplacementFocus?: () => HTMLElement | null;
  fallbackFocus?: RefObject<HTMLElement | null>;
  shouldRestoreFocus?: () => boolean;
  id?: string;
  className?: string;
}) {
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useDialogBackdropDismiss(ref, onBackdropDismiss ?? onCancel);
  const restoreOnClose = useEffectEvent((origin: Element | null) => {
    if (shouldRestoreFocus?.() === false || focusIfAvailable(origin) || focusIfAvailable(findReplacementFocus?.())) return;
    fallbackFocus?.current?.focus();
  });

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    const origin = restoreFocusTo ?? document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => {
      dialog.close();
      // Check whether the trigger still exists after React has committed the new screen.
      queueMicrotask(() => {
        if (!dialog.open) restoreOnClose(origin);
      });
    };
  }, [fallbackFocus, restoreFocusTo]);

  return <dialog id={id} className={className === undefined ? 'modal-dialog' : `modal-dialog ${className}`} ref={ref} aria-labelledby={titleId}
    onCancel={(event) => {
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      onCancel();
    }}
    onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <h2 id={titleId}>{title}</h2>
    {children}
  </dialog>;
}
