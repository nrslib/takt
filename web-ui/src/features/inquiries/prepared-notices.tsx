import { useEffect, useRef, useState } from 'react';
import type { PreparedNotice } from '../../../../src/features/web-ui/director-api.js';
import { DrawerCard } from '../../shared/drawer-card.js';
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
  onOpen: (notice: PreparedNotice, opener: HTMLButtonElement) => void;
  onFocus: (focused: boolean) => void;
}) {
  return <>
    <span className="sr-only" role="status">{notice?.heading}</span>
    {notice !== undefined && <button key={notice.id} type="button" className="prepared-notice-banner"
      aria-haspopup="dialog" onClick={(event) => onOpen(notice, event.currentTarget)} onFocus={() => onFocus(true)} onBlur={() => onFocus(false)}>
      {notice.heading}
    </button>}
  </>;
}

export function PreparedNotices({ notices, selected, onOpen }: {
  notices: readonly PreparedNotice[];
  selected: PreparedNotice | undefined;
  onOpen: (notice: PreparedNotice, opener: HTMLButtonElement) => void;
}) {
  // A focused banner can outlive the server's five latest notices.
  const items = selected !== undefined && !notices.some(({ id }) => id === selected.id)
    ? [...notices, selected].sort(compareNotices) : notices;
  if (items.length === 0) return null;
  return <section className="inbox-section prepared-notices" aria-labelledby="prepared-notices-title">
    <h3 id="prepared-notices-title">仕上げ完了の通知</h3>
    <ul className="drawer-cards">
      {items.map((notice) => <DrawerCard key={notice.id} title={notice.heading} onOpen={(opener) => onOpen(notice, opener)}>
        <time className="small" dateTime={notice.recordedAt}>{NOTICE_TIME.format(new Date(notice.recordedAt))}</time>
      </DrawerCard>)}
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
