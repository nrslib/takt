import type { MessageAttachment } from '../../../../src/shared/conversations/message-attachment.js';
import { AttachmentText } from '../../shared/composer-attachment.js';

export type AttachmentPreview = Pick<MessageAttachment, 'kind' | 'title'>;
const attachmentLabels: Record<AttachmentPreview['kind'], string> = {
  goal: 'ゴール', proposal: '登録案', notice: '仕上げ通知',
};

export function AttachmentLabel({ attachment }: { attachment: AttachmentPreview }) {
  return <AttachmentText kind={attachmentLabels[attachment.kind]} title={attachment.title} />;
}
