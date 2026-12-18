import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useDialogBackdropDismiss } from '../../shared/modal-dialog.js';

export function SettingsDialog({ title, onCancel, children, restoreFocusTo }: {
  title: string;
  onCancel: () => void;
  children: ReactNode;
  restoreFocusTo?: HTMLElement;
}) {
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useDialogBackdropDismiss(ref, onCancel);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    const origin = restoreFocusTo ?? document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => {
      dialog.close();
      if (origin instanceof HTMLElement && origin.isConnected) origin.focus();
    };
  }, [restoreFocusTo]);

  return <dialog className="settings-dialog" ref={ref} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); onCancel(); }}
    onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <h2 id={titleId}>{title}</h2>
    {children}
  </dialog>;
}
