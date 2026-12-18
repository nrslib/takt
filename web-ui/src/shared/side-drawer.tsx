import type { ReactNode } from 'react';

export function SideDrawer({ className, open, rail, children }: {
  className: string;
  open: boolean;
  rail?: ReactNode;
  children: ReactNode;
}) {
  return <div className={`side-drawer ${className}`} data-open={open || undefined} onTransitionEnd={(event) => {
    if (!open || event.target !== event.currentTarget ||
      (event.propertyName !== 'block-size' && event.propertyName !== 'height')) return;
    const focused = event.currentTarget.ownerDocument.activeElement;
    if (focused instanceof HTMLElement && event.currentTarget.contains(focused)) {
      focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }}>
    {rail}
    <div className="side-drawer-content" inert={!open} aria-hidden={open ? undefined : true}>{children}</div>
  </div>;
}
