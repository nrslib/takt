import type { ReactNode, Ref } from 'react';

export function AttachmentText({ kind, title }: { kind: string; title: string }) {
  return <>
    <span className="attachment-kind">{kind}</span>
    <span className="attachment-title">{title}</span>
  </>;
}

export function ComposerAttachment({ label, disclosure, onRemove }: {
  label: ReactNode;
  disclosure?: {
    details: string;
    expanded?: boolean;
    ref?: Ref<HTMLButtonElement>;
    onOpen: (button: HTMLButtonElement) => void;
  };
  onRemove: () => void;
}) {
  return <div className="composer-attachment">
    {disclosure === undefined ? <span className="attachment-label">{label}</span>
      : <button className="attachment-label" type="button" ref={disclosure.ref} aria-controls={disclosure.details}
        aria-expanded={disclosure.expanded} onClick={(event) => disclosure.onOpen(event.currentTarget)}>{label}</button>}
    <button className="attachment-remove" type="button" aria-label="添付を外す" onClick={onRemove}>×</button>
  </div>;
}
