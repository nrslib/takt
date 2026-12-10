import type { ReactNode, Ref } from 'react';

export function SideDrawer({ id, title, children, dialogRef, contentRef, onClose }: {
  id: string;
  title: string;
  children: ReactNode;
  dialogRef: Ref<HTMLDialogElement>;
  contentRef?: Ref<HTMLDivElement>;
  onClose: () => void;
}) {
  const titleId = `${id}-title`;
  return (
    <dialog id={id} className="side-drawer" ref={dialogRef} aria-labelledby={titleId} onClose={onClose}>
      <header className="heading actions">
        <h2 id={titleId}>{title}</h2>
        <form method="dialog"><button type="submit" aria-label={`${title}を閉じる`}>×</button></form>
      </header>
      <div className="drawer-content" ref={contentRef}>{children}</div>
    </dialog>
  );
}
