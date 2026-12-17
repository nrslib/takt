import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';
import type { Inquiry, PreparedNotice } from '../../../../src/features/web-ui/director-api.js';
import { Inquiries } from './inquiries.js';
import { PreparedNotices } from './prepared-notices.js';

export type InboxDestination = { kind: 'inbox' } | { kind: 'notice'; notice: PreparedNotice }
  | { kind: 'inquiry'; id: string; opener: HTMLButtonElement };

export function DashboardInbox({ placement, destination, inquiries, notices, available, status, operationIds, refresh, onBack, onConsultNotice, onConsultInquiry, canConsultInquiry }: {
  placement: 'page' | 'drawer' | undefined;
  destination: InboxDestination | undefined;
  inquiries: readonly Inquiry[];
  notices: readonly PreparedNotice[];
  available: boolean;
  status: string | undefined;
  operationIds: boolean;
  refresh: () => void;
  onBack: () => void;
  onConsultNotice: (notice: PreparedNotice) => void;
  onConsultInquiry: (inquiry: Inquiry) => void;
  canConsultInquiry: (inquiry: Inquiry) => boolean;
}) {
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const visible = placement !== undefined;
  useLayoutEffect(() => {
    if (destination?.kind === 'inbox'
      || destination?.kind === 'inquiry' && !inquiries.some(({ id }) => id === destination.id)) {
      heading.current?.focus();
    }
  }, [destination]);
  const closeInbox = useEffectEvent(onBack);

  useEffect(() => {
    if (placement === undefined) return;
    function closeOnEscape(event: KeyboardEvent) {
      const insideInbox = section.current?.contains(document.activeElement);
      if (placement === 'drawer' && !insideInbox || document.querySelector('dialog:modal') !== null) return;
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        closeInbox();
      }
    }
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [placement]);

  return <section ref={section} id="inbox" aria-labelledby={placement === 'drawer' ? 'selected-detail-title' : 'inbox-title'} hidden={!visible}>
    {placement !== 'drawer' && <header className="heading">
      <h1 id="inbox-title" ref={heading} tabIndex={-1}>Inbox</h1>
    </header>}
    <p className="feedback" role="status" hidden={status === undefined}>{status}</p>
    <Inquiries inquiries={inquiries} visible={visible} operationIds={operationIds}
      inventoryAvailable={available} canConsult={canConsultInquiry} onConsult={onConsultInquiry} destination={destination?.kind === 'inquiry' ? destination.id : undefined} refresh={refresh} />
    <PreparedNotices notices={notices} destination={destination?.kind === 'notice' ? destination.notice : undefined} onConsult={onConsultNotice} />
  </section>;
}
