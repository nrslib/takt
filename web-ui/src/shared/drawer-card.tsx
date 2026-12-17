import type { ReactNode } from 'react';

export function DrawerCard({ title, children, onOpen }: {
  title: string;
  children?: ReactNode;
  onOpen: (opener: HTMLButtonElement) => void;
}) {
  return <li className="drawer-card">
    <button type="button" title={title} aria-haspopup="dialog" onClick={(event) => onOpen(event.currentTarget)}>
      <span className="drawer-card-title">{title}</span>
      {children}
    </button>
  </li>;
}
