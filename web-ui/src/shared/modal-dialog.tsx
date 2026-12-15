import { useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';

export function ModalDialog({ title, onCancel, children, restoreFocusTo, fallbackFocus, className }: {
  title: string;
  onCancel: () => void;
  children: ReactNode;
  restoreFocusTo?: HTMLElement | null;
  fallbackFocus?: RefObject<HTMLElement | null>;
  className?: string;
}) {
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);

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
        if (dialog.open) return;
        if (origin instanceof HTMLElement && origin.isConnected && !origin.matches(':disabled')) {
          origin.focus();
          if (document.activeElement === origin) return;
        }
        fallbackFocus?.current?.focus();
      });
    };
  }, [fallbackFocus, restoreFocusTo]);

  return <dialog className={className === undefined ? 'modal-dialog' : `modal-dialog ${className}`} ref={ref} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); onCancel(); }}
    onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <h2 id={titleId}>{title}</h2>
    {children}
  </dialog>;
}
