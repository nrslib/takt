import type { Ref } from 'react';
import type { MessageAttachment } from '../../../../src/shared/conversations/message-attachment.js';

export type AttachmentPreview = Pick<MessageAttachment, 'kind' | 'title'>;
const attachmentLabels: Record<AttachmentPreview['kind'], string> = {
  goal: 'ゴール', proposal: '登録案', notice: '仕上げ通知',
};

export function AttachmentLabel({ attachment }: { attachment: AttachmentPreview }) {
  return <>
    <span className="attachment-kind">{attachmentLabels[attachment.kind]}</span>
    <span className="attachment-title">{attachment.title}</span>
  </>;
}

export function ComposerAttachment({ attachment, details, expanded, openRef, onOpen, onRemove }: {
  attachment: AttachmentPreview;
  details: string;
  expanded?: boolean;
  openRef?: Ref<HTMLButtonElement>;
  onOpen: (button: HTMLButtonElement) => void;
  onRemove: () => void;
}) {
  return <div className="composer-attachment">
    <button className="attachment-label" type="button" ref={openRef} aria-controls={details} aria-expanded={expanded}
      onClick={(event) => onOpen(event.currentTarget)}>
      <AttachmentLabel attachment={attachment} />
    </button>
    <button className="attachment-remove" type="button" aria-label="添付を外す" onClick={onRemove}>×</button>
  </div>;
}
