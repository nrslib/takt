import type { ReactNode } from 'react';

export function DrawerCard({ title, children, onOpen, selection }: {
  title: string;
  children?: ReactNode;
  selection?: ReactNode;
  onOpen: (opener: HTMLButtonElement) => void;
}) {
  return <li className="drawer-card">
    {selection}
    <button type="button" title={title} aria-haspopup="dialog" onClick={(event) => onOpen(event.currentTarget)}>
      <span className="drawer-card-title">{title}</span>
      {children}
    </button>
  </li>;
}
