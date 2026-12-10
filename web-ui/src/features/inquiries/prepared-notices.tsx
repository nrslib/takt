import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PreparedNotice } from '../../../../src/features/web-ui/director-api.js';
import { MarkdownView } from '../../shared/markdown-view.js';

const BANNER_TIME_MS = 6_000;
const NOTICE_TIME = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'short' });

type Banner = { notice: PreparedNotice; focused: boolean; pending?: PreparedNotice };

function compareNotices(left: PreparedNotice, right: PreparedNotice): number {
  return Date.parse(right.recordedAt) - Date.parse(left.recordedAt) || right.id.localeCompare(left.id);
}

export function usePreparedNoticeBanner(notices: readonly PreparedNotice[], ready: boolean, inboxOpen: boolean, covered: boolean) {
  const observed = useRef<Set<string> | null>(null);
  const [banner, setBanner] = useState<Banner>();
  useEffect(() => {
    if (!ready) return;
    const previous = observed.current;
    const incoming = previous === null ? undefined : notices.find(({ id }) => !previous.has(id));
    const known = previous ?? new Set<string>();
    for (const { id } of notices) known.add(id);
    observed.current = known;
    if (incoming !== undefined && !inboxOpen) {
      setBanner((current) => {
        if (!current?.focused) return { notice: incoming, focused: false };
        if (current.pending !== undefined && compareNotices(current.pending, incoming) <= 0) return current;
        return { ...current, pending: incoming };
      });
    }
  }, [notices, ready, inboxOpen]);

  useEffect(() => {
    if (covered) {
      setBanner((current) => current?.focused ? { notice: current.pending ?? current.notice, focused: false } : current);
      return;
    }
    if (banner === undefined || banner.focused || inboxOpen) return;
    const timer = window.setTimeout(() => setBanner((current) => current === banner ? undefined : current), BANNER_TIME_MS);
    return () => window.clearTimeout(timer);
  }, [banner, covered, inboxOpen]);

  return {
    notice: inboxOpen || covered ? undefined : banner?.notice,
    dismiss: () => setBanner(undefined),
    focus(focused: boolean) {
      setBanner((current) => {
        if (current === undefined || current.focused === focused) return current;
        if (!focused) return { notice: current.pending ?? current.notice, focused };
        return { ...current, focused };
      });
    },
  };
}

export function PreparedNoticeBanner({ notice, onOpen, onFocus }: {
  notice: PreparedNotice | undefined;
  onOpen: (notice: PreparedNotice) => void;
  onFocus: (focused: boolean) => void;
}) {
  return <>
    <span className="sr-only" role="status">{notice?.heading}</span>
    {notice !== undefined && <button key={notice.id} type="button" className="prepared-notice-banner"
      aria-controls="inbox" onClick={() => onOpen(notice)} onFocus={() => onFocus(true)} onBlur={() => onFocus(false)}>
      {notice.heading}
    </button>}
  </>;
}

export function PreparedNotices({ notices, destination, onConsult }: {
  notices: readonly PreparedNotice[];
  destination?: PreparedNotice;
  onConsult: (notice: PreparedNotice) => void;
}) {
  const selected = useRef<HTMLDetailsElement>(null);
  const destinationId = destination?.id;
  useLayoutEffect(() => {
    const details = selected.current;
    if (destinationId === undefined || details === null) return;
    details.open = true;
    const summary = details.querySelector('summary');
    summary?.scrollIntoView({ block: 'nearest' });
    summary?.focus({ preventScroll: true });
  }, [destinationId]);

  // A focused banner can outlive the server's five latest notices.
  const items = destination !== undefined && !notices.some(({ id }) => id === destination.id)
    ? [...notices, destination].sort(compareNotices) : notices;
  if (items.length === 0) return null;
  return <section className="prepared-notices" aria-labelledby="prepared-notices-title">
    <h2 id="prepared-notices-title">仕上げ完了の通知</h2>
    <ul>
      {items.map((notice) => <li key={notice.id}>
        <details ref={notice.id === destinationId ? selected : undefined}>
          <summary><strong>{notice.heading}</strong> <time dateTime={notice.recordedAt}>{NOTICE_TIME.format(new Date(notice.recordedAt))}</time></summary>
          <div className="prepared-notice-detail" tabIndex={0}>
            <PreparedNoticeDetail notice={notice} />
            {notice.pullRequest !== undefined && <button type="button" onClick={() => onConsult(notice)}>Directorに相談</button>}
          </div>
        </details>
      </li>)}
    </ul>
  </section>;
}

export function PreparedNoticeDetail({ notice }: { notice: PreparedNotice }) {
  const { detail, pullRequest } = notice;
  return <>
    <MarkdownView text={detail} />
    {pullRequest !== undefined && <a href={pullRequest.url} target="_blank" rel="noreferrer">PR #{pullRequest.number}</a>}
  </>;
}
