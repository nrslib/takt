import type { ReactNode } from 'react';

export function TooltipHint({ label, hoverText, children }: { label: string; hoverText?: string; children: ReactNode }) {
  return <details className="tooltip-hint" onKeyDown={(event) => {
    if (event.key === 'Escape' && event.currentTarget.open) {
      event.preventDefault();
      event.currentTarget.open = false;
    }
  }}>
    <summary aria-label={label} title={hoverText}>?</summary>
    <span className="tooltip-hint-content">{children}</span>
  </details>;
}
