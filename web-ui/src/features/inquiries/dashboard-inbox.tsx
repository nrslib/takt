import type { RefObject } from 'react';
import type { Inquiry, PreparedNotice } from '../../../../src/features/web-ui/director-api.js';
import { ModalDialog } from '../../shared/modal-dialog.js';
import { Inquiries, InquiryDetail, InquiryResults, inquiryKindLabel, type useInquiryAnswers } from './inquiries.js';
import { PreparedNoticeDetail, PreparedNotices } from './prepared-notices.js';

export type InboxItem = { kind: 'inquiry'; inquiry: Inquiry } | { kind: 'notice'; notice: PreparedNotice };

export function DashboardInbox({ inquiries, notices, selectedNotice, available, status, answers, onOpen }: {
  inquiries: readonly Inquiry[];
  notices: readonly PreparedNotice[];
  selectedNotice: PreparedNotice | undefined;
  available: boolean;
  status: string | undefined;
  answers: ReturnType<typeof useInquiryAnswers>;
  onOpen: (item: InboxItem, opener: HTMLButtonElement) => void;
}) {
  return <section id="inbox" aria-labelledby="selected-detail-title">
    <p className="feedback" role="status" hidden={status === undefined}>{status}</p>
    <Inquiries inquiries={inquiries} inventoryAvailable={available} onOpen={(inquiry, opener) => onOpen({ kind: 'inquiry', inquiry }, opener)} />
    <InquiryResults answers={answers} />
    <PreparedNotices notices={notices} selected={selectedNotice} onOpen={(notice, opener) => onOpen({ kind: 'notice', notice }, opener)} />
  </section>;
}

export function InboxDetail({ item, answers, opener, fallbackFocus, shouldRestoreFocus, onClose, onConsultNotice, onConsultInquiry, canConsultInquiry }: {
  item: InboxItem;
  answers: ReturnType<typeof useInquiryAnswers>;
  opener: HTMLButtonElement;
  fallbackFocus: RefObject<HTMLButtonElement | null>;
  shouldRestoreFocus: () => boolean;
  onClose: () => void;
  onConsultNotice: (notice: PreparedNotice) => void;
  onConsultInquiry: (inquiry: Inquiry) => void;
  canConsultInquiry: (inquiry: Inquiry) => boolean;
}) {
  const title = item.kind === 'inquiry' ? inquiryKindLabel(item.inquiry.kind) : item.notice.heading;
  const inquiry = item.kind === 'inquiry' ? answers.detail(item.inquiry) : undefined;
  return <ModalDialog title={title} className="detail-popup" onCancel={onClose}
    restoreFocusTo={opener} fallbackFocus={fallbackFocus} shouldRestoreFocus={shouldRestoreFocus}>
    <button className="detail-popup-close" type="button" aria-label="詳細を閉じる" data-initial-focus onClick={onClose}>×</button>
    {item.kind === 'notice' ? <div className="prepared-notice-detail">
      <PreparedNoticeDetail notice={item.notice} />
      {item.notice.pullRequest !== undefined && <button type="button" onClick={() => onConsultNotice(item.notice)}>Directorに相談</button>}
    </div> : inquiry !== undefined && <>
      {inquiry.available
        ? <InquiryDetail {...inquiry.props} listed={inquiry.listed} onConsult={inquiry.listed && canConsultInquiry(item.inquiry) ? () => onConsultInquiry(item.inquiry) : undefined} />
        : <p role="status">{inquiry.status ?? '選択した問い合わせを取得できません。'}</p>}
    </>}
  </ModalDialog>;
}
