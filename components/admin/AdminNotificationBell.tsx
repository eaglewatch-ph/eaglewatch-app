// components/admin/AdminNotificationBell.tsx
'use client';

import { useState, useEffect, useTransition, useRef, useId } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { createClient } from '@/lib/supabase/client';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SeverityTag } from '@/components/notifications/SeverityTag';
import { SourceBadge } from '@/components/notifications/SourceBadge';
import { NotificationFactsStrip } from '@/components/notifications/NotificationFactsStrip';
import { markReadUnified, markUnreadUnified } from '@/lib/notifications/unified-read-actions';
import { markAllRead } from '@/lib/notifications/inbox-read-actions';
import { acknowledgeNotifications } from '@/app/dashboard/admin/notifications/actions';
import { refreshBellData } from '@/lib/notifications/bell-refresh-action';
import { TAP, TAP_ICON } from '@/lib/ui/tap-target';
import type { EnrichedRow } from '@/lib/notifications/enrich-unified';
import { PhtDateTime } from '@/components/datetime/PhtDateTime';
import { whenStreamSettled } from '@/lib/ui/stream-settled';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy';
import { isNextRedirect } from '@/lib/offline/queue-handlers';
import { actionFailureText, failedText, maybeDoneText } from '@/lib/ui/failure-text';
import { isSignedOutRejection } from '@/lib/auth/signed-out';
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh';

// BellItem = EnrichedRow with the fields the bell actually uses. We re-export
// the type so the loader can cast cleanly (the shapes are identical).
export type BellItem = EnrichedRow;

/** Severity accent left-border colour (must match mockup .lvl-* classes). */
const SEVERITY_BORDER: Record<string, string> = {
  critical: 'border-l-rose-500',
  high: 'border-l-amber-500',
  medium: 'border-l-sky-500',
  low: 'border-l-zinc-300 dark:border-l-zinc-600',
};

export function AdminNotificationBell({
  unreadCount,
  recent,
  userId,
}: {
  unreadCount: number;
  recent: BellItem[];
  userId: string;
}) {
  const safeRefresh = useSafeRefresh();
  // Unique per component instance. The browser Supabase client is a module
  // singleton and `client.channel(topic)` RETURNS AN EXISTING channel for a
  // duplicate topic — so two bells sharing one topic (e.g. layout bar + a page
  // header) would crash with "cannot add postgres_changes callbacks ... after
  // subscribe()" when the second instance calls .on() on the first's already-
  // joined channel. A per-instance topic guarantees a fresh channel every time.
  const instanceId = useId();
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();

  // Local item list: seeded from `recent`, merges new items in, never evicts tapped ones.
  const [items, setItems] = useState<BellItem[]>(recent);
  // Badge count: seeded from the loader prop, updated in place by the
  // targeted realtime refetch (and re-synced whenever the loader re-renders).
  const [count, setCount] = useState(unreadCount);
  // Track ids the user has marked read locally this session (so dot goes away immediately).
  const [localRead, setLocalRead] = useState<Set<string>>(new Set());
  // Track which rows are expanded.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // Swipe tracking per-row.
  const swipeStart = useRef<Record<string, number>>({});
  // Latest interaction state for the realtime merge (refs so the subscription
  // effect doesn't have to resubscribe on every tap/expand).
  const localReadRef = useRef(localRead);
  localReadRef.current = localRead;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;

  useEffect(() => {
    setCount(unreadCount);
  }, [unreadCount]);

  // On new `recent` prop (after a safe refresh), merge without evicting tapped rows.
  // Strategy: take the new list as the base, then re-append any tapped rows not in new list,
  // preserving their state so Acknowledge / Open stays reachable.
  useEffect(() => {
    setItems((prev) => {
      const newIds = new Set(recent.map((r) => r.id));
      // Keep rows the user has interacted with even if server no longer returns them.
      const retained = prev.filter((r) => !newIds.has(r.id) && (localRead.has(r.id) || expanded.has(r.id)));
      return [...recent, ...retained];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recent]);

  // PWA app-icon badge: keep OS badge count in sync with unread count.
  // Feature-detected — Chrome/Edge/Android + installed iOS support it; others no-op.
  useEffect(() => {
    const n = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
    if (typeof n.setAppBadge !== 'function') return
    if (count > 0) n.setAppBadge(count).catch(() => {})
    else n.clearAppBadge?.().catch(() => {})
  }, [count])

  // Realtime: targeted refetch on admin_notifications changes — updates the
  // bell's own count + list in place. Deliberately NOT router.refresh(): that
  // re-ran the entire layout tree (nav_counts, pending_users_count, sidebar
  // head-counts) in every open admin tab on every notification write.
  // NOTE (Phase 2a known limitation): Only admin_notifications rows trigger a
  // live refresh. New personal/supervisor notifications will appear on next
  // page load or manual refresh. Similarly, mark-all-read and swipe-to-read
  // only hit the admin-side read table — personal/supervisor reads in the bell
  // use the tap/button path which calls markReadUnified (source-aware).
  useEffect(() => {
    const supabase = createClient();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    // Debounced (600ms, matching LiveCountBadge) so a burst of inserts
    // becomes one refetch.
    const scheduleRefetch = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(async () => {
        timer = null;
        // A realtime event can land while the page is still streaming in; an
        // action dispatched then duplicates its unrevealed parts
        // (lib/ui/stream-settled.ts).
        await whenStreamSettled();
        if (cancelled) return;
        const data = await refreshBellData();
        if (cancelled || !data) return;
        setCount(data.unreadCount);
        // Same merge as the prop-sync effect: new list wins, but rows the
        // user has interacted with are never evicted mid-session.
        setItems((prev) => {
          const newIds = new Set(data.recent.map((r) => r.id));
          const retained = prev.filter(
            (r) => !newIds.has(r.id) && (localReadRef.current.has(r.id) || expandedRef.current.has(r.id)),
          );
          return [...data.recent, ...retained];
        });
      }, 600);
    };
    const channel = supabase
      .channel(`admin-bell:${userId}:${instanceId}`)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'admin_notifications' },
        scheduleRefetch,
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'admin_notifications' },
        scheduleRefetch,
      )
      .subscribe();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      supabase.removeChannel(channel);
    };
  }, [userId, instanceId]);

  // Close popover when navigating away.
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    // On close: clear expanded state so rows collapse on re-open.
    if (!next) setExpanded(new Set());
  };

  function handleRowTap(id: string, source: BellItem['source']) {
    // Optimistic read.
    setLocalRead((prev) => new Set([...prev, id]));
    // Toggle expand.
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    // Server-side mark-read in background (source-aware).
    startTransition(async () => {
      try {
        await markReadUnified([{ source, id }]);
        // The server answered: an owed recovery refresh (an earlier rejected write) runs here, nothing else repaints.
        if (noteServerReached()) await safeRefresh();
      } catch (e) {
        if (isNextRedirect(e)) return; // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'bell:mark-read');
        // The optimistic read did not (provably) land: un-mark it, say so, and re-read once through the probe.
        setLocalRead((prev) => { const next = new Set(prev); next.delete(id); return next; });
        toast.error(actionFailureText(e, failedText('Mark as read')));
        if (!isSignedOutRejection(e)) await safeRefresh();
      }
    });
  }

  function handleMarkAllRead() {
    startTransition(async () => {
      try {
        await markAllRead();
        noteServerReached(); // the refresh below repaints, so an owed refresh is covered
        // Optimistically mark all current items read (painted from the result: an unreachable probe leaves the old props on screen).
        setLocalRead((prev) => new Set([...prev, ...items.map((i) => i.id)]));
        setCount(0);
        await safeRefresh({ startTransition });
      } catch (e) {
        if (isNextRedirect(e)) return; // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'bell:mark-all-read');
        toast.error(actionFailureText(e, maybeDoneText('Mark all read', 'marked read')));
        if (!isSignedOutRejection(e)) await safeRefresh();
      }
    });
  }

  function handleAcknowledge(id: string) {
    startTransition(async () => {
      try {
        await acknowledgeNotifications([id]);
        noteServerReached(); // the refresh below repaints, so an owed refresh is covered
        await safeRefresh({ startTransition });
      } catch (e) {
        if (isNextRedirect(e)) return; // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'bell:acknowledge');
        toast.error(actionFailureText(e, maybeDoneText('Acknowledge', 'acknowledged')));
        if (!isSignedOutRejection(e)) await safeRefresh();
      }
    });
  }

  // Swipe-left to mark read (mobile, respects prefers-reduced-motion).
  // NOTE: swipe uses markReadUnified like the tap path for consistency.
  const prefersReduced =
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function onTouchStart(id: string, e: React.TouchEvent) {
    swipeStart.current[id] = e.touches[0].clientX;
  }

  function onTouchEnd(id: string, source: BellItem['source'], e: React.TouchEvent) {
    const startX = swipeStart.current[id];
    if (startX == null) return;
    const dx = startX - e.changedTouches[0].clientX;
    if (dx > 60) {
      setLocalRead((prev) => new Set([...prev, id]));
      startTransition(async () => {
        try {
          await markReadUnified([{ source, id }]);
          if (noteServerReached()) await safeRefresh(); // an owed recovery refresh; nothing else repaints here
          toast('Marked read', {
            action: {
              label: 'Undo',
              onClick: () => {
                setLocalRead((prev) => {
                  const next = new Set(prev);
                  next.delete(id);
                  return next;
                });
                startTransition(async () => {
                  try {
                    await markUnreadUnified([{ source, id }]);
                    noteServerReached(); // the refresh below repaints
                    await safeRefresh({ startTransition });
                  } catch (e) {
                    if (isNextRedirect(e)) return; // navigation in progress — no toast
                    addBreadcrumbLazy('action.rejected', 'bell:undo-read');
                    toast.error(actionFailureText(e, failedText('Undo')));
                    if (!isSignedOutRejection(e)) await safeRefresh();
                  }
                });
              },
            },
          });
        } catch (e) {
          if (isNextRedirect(e)) return; // navigation in progress — no toast
          addBreadcrumbLazy('action.rejected', 'bell:swipe-read');
          setLocalRead((prev) => { const next = new Set(prev); next.delete(id); return next; });
          toast.error(actionFailureText(e, failedText('Mark as read')));
          if (!isSignedOutRejection(e)) await safeRefresh();
        }
      });
    }
    delete swipeStart.current[id];
  }

  const displayCount = count > 99 ? '99+' : count;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          className={`inline-flex items-center justify-center p-2 rounded hover:bg-accent ${TAP_ICON}`}
          aria-label="Notifications"
          aria-expanded={open}
          aria-haspopup="dialog"
        >
          {/* The count badge anchors to THIS span, not the button. The button
              is 44px square on a phone but the glyph inside it is still 20px,
              so a badge pinned to the button's corner would float ~12px off
              into empty padding. Anchoring to a wrapper sized to the glyph
              keeps the badge on the bell's shoulder at every width. */}
          <span className="relative inline-flex">
            {/* Bell icon */}
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden
            >
              <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.73 21a2 2 0 0 1-3.46 0" />
            </svg>
            {count > 0 && (
              <span
                /* -10px each way = exactly where `-top-0.5 -right-0.5` put it
                   against the old 36px button box (2px outside the padding
                   box, which sat 8px outside the glyph). Pixel-identical to
                   before at every width — only the anchor moved. */
                className="absolute -top-[10px] -right-[10px] bg-rose-600 text-white text-[10px] font-bold rounded-full min-w-[18px] h-[18px] px-1 flex items-center justify-center tabular-nums"
                aria-label={`${count} unread`}
              >
                {displayCount}
              </span>
            )}
          </span>
        </button>
      </PopoverTrigger>

      <PopoverContent
        align="end"
        /* `w-96` is 384px — wider than a 360px phone, and Radix's collision
           handling repositions the panel but never narrows it, so the panel
           itself overflowed. Cap it to the viewport; no effect from ~400px up,
           where 384px already fits. */
        className="w-96 max-w-[calc(100vw-1rem)] p-0 max-h-[70dvh] overflow-y-auto rounded-lg shadow-lg"
        role="dialog"
        aria-label="Notifications panel"
      >
        {/* Header */}
        {/* `py-0` below md, not `py-2.5`: the controls inside grow from ~24px
            to 44px, so the row's own padding is what would have pushed the
            header from 44px to 64px. Dropping it keeps the header exactly the
            height it is today while the buttons inside it become tappable. */}
        <div className="flex items-center justify-between gap-2 px-3 py-0 md:py-2.5 border-b bg-popover sticky top-0 z-10">
          <div className="flex items-center gap-2 font-bold text-[13.5px]">
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden
            >
              <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
              <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
            </svg>
            Notifications
            {count > 0 && (
              <span className="bg-rose-600 text-white text-[11px] font-bold rounded-[9px] px-1.5 tabular-nums">
                {displayCount}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={handleMarkAllRead}
              disabled={isPending || count === 0}
              className={`inline-flex items-center whitespace-nowrap text-[12px] font-semibold text-sky-600 hover:text-sky-800 dark:text-sky-400 dark:hover:text-sky-300 px-2 py-1 rounded hover:bg-accent disabled:opacity-40 disabled:cursor-not-allowed ${TAP}`}
            >
              Mark all read
            </button>
            <Link
              href="/dashboard/admin/notifications/settings"
              className={`inline-flex items-center justify-center p-1.5 rounded hover:bg-accent text-muted-foreground ${TAP_ICON}`}
              title="Notification rules (organisation)"
              aria-label="Notification rules (organisation)"
              onClick={() => setOpen(false)}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
              >
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-2.82 1.17V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 7 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 14H4.5a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 6 7a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 11 4.6h0A1.65 1.65 0 0 0 12 3.09V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 21 11h0a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </Link>
          </div>
        </div>

        {/* Items */}
        {items.length === 0 ? (
          <div className="px-3 py-8 text-center text-muted-foreground text-sm">
            All caught up
          </div>
        ) : (
          <ul role="list">
            {items.map((n) => {
              const isRead = localRead.has(n.id);
              const isExpanded = expanded.has(n.id);
              const borderClass =
                SEVERITY_BORDER[n.severity] ?? SEVERITY_BORDER.low;
              // Use server-enriched href; do NOT recompute here (personal/supervisor
              // would always resolve to null via adminNotificationHref).
              const href = n.href;
              const sourceBadgeProp: 'admin' | 'me' | 'supervisor' =
                n.source === 'personal' ? 'me' : n.source === 'supervisor' ? 'supervisor' : 'admin';

              return (
                // `relative` is load-bearing: the title button stretches an
                // invisible overlay across this box (see below) so the WHOLE
                // row is the tap target, not the ~18px title text. The swipe
                // handlers stay on the <li> and keep working — the overlay is
                // a descendant, so touchstart/touchend still bubble to here.
                <li
                  key={n.id}
                  className={`relative flex gap-2.5 px-3 py-2.5 border-b last:border-b-0 border-l-[3px] cursor-pointer hover:bg-accent/50 ${borderClass} ${
                    isRead ? 'bg-accent/30' : ''
                  } ${!prefersReduced ? 'transition-colors' : ''} ${TAP}`}
                  onTouchStart={(e) => onTouchStart(n.id, e)}
                  onTouchEnd={(e) => onTouchEnd(n.id, n.source, e)}
                >
                  {/* Unread dot */}
                  <span
                    className={`mt-[5px] w-[7px] h-[7px] rounded-full flex-none ${
                      isRead
                        ? 'border border-border'
                        : 'bg-sky-500'
                    }`}
                    aria-hidden
                  />

                  <div className="flex-1 min-w-0">
                    {/* Meta row: source badge + severity + topic label */}
                    <div className="flex items-center gap-1.5 flex-wrap mb-0.5">
                      <SourceBadge source={sourceBadgeProp} />
                      <SeverityTag severity={n.severity} />
                      {n.label && (
                        <span className="text-[11px] text-muted-foreground font-medium">
                          {n.label}
                        </span>
                      )}
                    </div>

                    {/* Title — clickable to expand. The button's own box is
                        just the title text (~18px tall), which is what keeps
                        the focus ring tight around the words for keyboard
                        users. The stretched span below extends its HIT AREA to
                        the whole row without changing what's focused, what's
                        announced, or the layout — the row can't just take an
                        onClick itself, because it also contains an Open link,
                        Mark read and Acknowledge, and a <button> can't nest
                        interactive children. Those sit on `relative z-[1]` in
                        the expanded block so they stay above the overlay.
                        tap-ok: the stretched overlay IS the 44px+ target — the
                        <li> carries TAP and this button spans all of it. */}
                    <button
                      type="button"
                      className={`w-full text-left text-[13px] font-bold leading-snug tracking-tight ${
                        isRead ? 'font-semibold text-muted-foreground' : ''
                      } hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded`}
                      onClick={() => handleRowTap(n.id, n.source)}
                      aria-expanded={isExpanded}
                    >
                      {n.title}
                      <span className="absolute inset-0" aria-hidden />
                    </button>

                    {/* Body — always visible, 2-line clamp when collapsed */}
                    <p
                      className={`text-[12px] text-muted-foreground mt-0.5 whitespace-pre-line ${
                        isExpanded ? '' : 'line-clamp-2'
                      }`}
                    >
                      {n.body}
                    </p>

                    {/* Expanded section */}
                    {isExpanded && (
                      /* Above the row overlay, so the facts-strip links, Open,
                         Mark read and Acknowledge are all still reachable —
                         and so a tap inside the expanded detail doesn't
                         collapse the row out from under the thumb. Collapse
                         stays on the meta / title / body area above.
                         `z-[1]`, not `z-10`: it only has to clear the overlay
                         (z-auto), and the popover header is `sticky top-0
                         z-10` — a z-10 action row would scroll OVER it. */
                      <div className="relative z-[1] cursor-auto">
                        {/* Facts strip */}
                        <NotificationFactsStrip facts={n.payload?.facts} />

                        {/* Action row */}
                        <div className="flex flex-wrap gap-2 mt-2.5">
                          {href && (
                            <Link
                              href={href}
                              className={`inline-flex items-center gap-1.5 text-[11.5px] font-bold rounded-lg px-2.5 py-1.5 border border-sky-400/40 bg-sky-50 text-sky-600 dark:bg-sky-900/30 dark:text-sky-400 hover:bg-sky-100 dark:hover:bg-sky-900/50 ${TAP}`}
                              onClick={() => setOpen(false)}
                            >
                              <svg
                                width="12"
                                height="12"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden
                              >
                                <path d="M7 17L17 7M9 7h8v8" />
                              </svg>
                              Open
                            </Link>
                          )}
                          {n.actions.map((a) => (
                            <Link
                              key={a.label}
                              href={a.href}
                              className={`inline-flex items-center gap-1.5 text-[11.5px] font-bold rounded-lg px-2.5 py-1.5 border border-amber-400/50 bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400 hover:bg-amber-100 dark:hover:bg-amber-900/50 ${TAP}`}
                              onClick={() => setOpen(false)}
                            >
                              {a.label}
                            </Link>
                          ))}
                          {/* Keyboard-reachable mark-read button */}
                          {!isRead && (
                            <button
                              type="button"
                              onClick={() => {
                                setLocalRead((prev) => new Set([...prev, n.id]));
                                startTransition(async () => {
                                  await markReadUnified([{ source: n.source, id: n.id }]);
                                });
                              }}
                              className={`inline-flex items-center gap-1 text-[11px] font-semibold rounded-lg px-2 py-1 border border-border text-muted-foreground hover:bg-accent ${TAP}`}
                            >
                              Mark read
                            </button>
                          )}
                          {/* Acknowledge: admin-only, broadcast action */}
                          {n.source === 'admin' && n.action_required && n.pending && (
                            <button
                              type="button"
                              disabled={isPending}
                              onClick={() => handleAcknowledge(n.id)}
                              className={`inline-flex items-center gap-1.5 text-[11.5px] font-bold rounded-lg px-2.5 py-1.5 text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 ${TAP}`}
                            >
                              <svg
                                width="12"
                                height="12"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.5"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden
                              >
                                <path d="M20 6L9 17l-5-5" />
                              </svg>
                              Acknowledge
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Timestamp */}
                  <div className="text-right flex-none">
                    <PhtDateTime value={n.created_at} preset="monthDay" title className="text-[11px] text-muted-foreground tabular-nums whitespace-nowrap" />
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {/* Footer */}
        {/* Same trade as the header: the link absorbs the row's padding below
            md rather than stacking on top of it. */}
        <div className="px-3 py-0.5 md:py-2.5 border-t text-center">
          <Link
            href="/dashboard/admin/notifications"
            className={`inline-flex items-center justify-center text-[12.5px] font-bold text-sky-600 dark:text-sky-400 hover:underline ${TAP}`}
            onClick={() => setOpen(false)}
          >
            View all →
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}
