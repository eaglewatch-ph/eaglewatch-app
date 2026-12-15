// components/nav/LiveCountBadge.tsx
'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import type { LiveCountKey } from '@/lib/nav/nav-count'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { captureExceptionLazy } from '@/lib/monitoring/sentry-lazy'
import { startBackoffPoll } from '@/lib/ui/backoff-poll'
import { authenticateRealtime } from '@/lib/supabase/realtime-auth'
import { INITIAL_POLL_HEALTH, foldPollHealth, nextPollDelay, type PollHealth } from '@/lib/ui/poll-health'

/** Cadence of the extra poll behind the Needs-action badge (its realtime feed misses some changes). */
const SLOW_POLL_MS = 300_000

type RealtimeSource = { table: string; event: 'INSERT' | '*'; key?: LiveCountKey }

/**
 * Which realtime feed (if any) drives live updates for a given count.
 * pendingMovements is backed by guard_movement_reports (published) → realtime.
 * openNcTags is backed by non_conforming_tags (published in PR8d) → realtime.
 * pendingUsers and outGuards listen to the nav_badge_signals feed (migration
 * 20261010110000): a statement-level trigger on profiles / employees appends one
 * row per key when the thing the badge counts could have moved. Subscribing to
 * profiles itself fired on every user's heartbeat; employees is deliberately
 * unpublished (high churn). The feed is admin-readable only (RLS), so only
 * admins receive its events. INSERT only: the daily prune's DELETEs are not signals.
 * UNFILTERED on purpose, matching rows by `key` in the callback: a filtered subscription
 * to a table missing from the publication joins cleanly and never errors (measured on
 * local Realtime), so code deployed before its migration would sit frozen; unfiltered,
 * it reports CHANNEL_ERROR and the badge falls back to the poll.
 * newWebsiteLeads has no feed → the poll branch.
 */
function realtimeSourceFor(source: LiveCountKey): RealtimeSource | null {
  if (source === 'pendingMovements') return { table: 'guard_movement_reports', event: '*' }
  if (source === 'openNcTags') return { table: 'non_conforming_tags', event: '*' }
  if (source === 'pendingUsers' || source === 'outGuards') {
    return { table: 'nav_badge_signals', event: 'INSERT', key: source }
  }
  // Same employees-status signal as outGuards: the need-action count moves when a status does.
  if (source === 'outGuardsNeedAction') return { table: 'nav_badge_signals', event: 'INSERT', key: 'outGuards' }
  return null
}

/**
 * Self-updating count badge. Seeds from the server-rendered `initialCount`,
 * then keeps itself current in place — realtime where there is a feed, else a
 * 60s visibility-aware poll, which is also the fallback when a channel reports
 * an error. Never calls router.refresh(), so it never yanks the page (PR8c).
 * Renders the same pill as NavItem (red alert / gray neutral, matching `tone`);
 * hidden at 0.
 *
 * The re-read is `GET /api/nav/count?key=…`, a route handler, not a Server
 * Action: an action goes through the App Router's single queue, duplicates a
 * streaming page's unrevealed parts and is invalidated by every deploy (Sentry
 * EWIAPP-D). At most ONE request is in flight per badge; a signal that lands
 * meanwhile sets a rerun flag and exactly one trailing request follows, so a slow
 * older response can never overwrite a newer count.
 *
 * When the refresh mechanism stops working, the pill greys out and picks up a
 * ⌚ prefix rather than continuing to present a frozen number as live — the
 * same treatment `SectionTileGrid` gives a stale Launchpad count. Before this
 * the badge just quietly kept its last value forever (Sentry EWIAPP-D: the
 * count froze and nothing was ever shown to the user).
 */
export function LiveCountBadge({
  initialCount,
  source,
  noun = 'pending',
  tone = 'red',
  client,
  fetchOnMount = false,
}: {
  initialCount: number | null
  source: LiveCountKey
  noun?: string
  tone?: 'red' | 'gray' | 'orange'
  /** sevenDayPending only: count one client's tab instead of both (sent as ?client=). */
  client?: 'mcdonalds' | 'planet-sports'
  /** For a badge mounted with no server seed (a client tab bar): read once at mount instead of waiting out the first poll interval. */
  fetchOnMount?: boolean
}) {
  const [count, setCount] = useState<number>(initialCount ?? 0)
  // Re-seed when the server hands down a new count (a router.refresh after the admin's own action): without this
  // the badge keeps the number it mounted with until a signal arrives (adjusting state during render, not an effect).
  const [seed, setSeed] = useState(initialCount)
  if (initialCount !== seed) {
    setSeed(initialCount)
    // A 0 / unknown seed may be a tolerant reader's failure answer: it never replaces the last confirmed count, only the
    // strict re-read below can (a failed one leaves the previous count showing, stale).
    if (initialCount) setCount(initialCount)
  }
  // The server seeds come from tolerant readers that answer 0 when their read failed, so a new seed is not trusted
  // alone: one strict re-read through the route follows every re-seed. It goes through the branch's own tracked
  // refresher, which owns the stale flag and the retry after a failure.
  const refreshRef = useRef<(() => void) | null>(null)
  const lastSeed = useRef(seed)
  useEffect(() => {
    if (lastSeed.current === seed) return
    lastSeed.current = seed
    refreshRef.current?.()
  }, [seed])
  // True once refreshing has been failing long enough that `count` is old.
  // Both branches below feed this; it clears again on the next success.
  const [stale, setStale] = useState(false)
  // Per-instance id so two badges sharing a `source` (e.g. the sidebar AND the
  // GM tab-bar both showing pendingMovements) get DISTINCT realtime channels.
  // The browser Supabase client is a singleton and `channel(name)` returns the
  // SAME object for a repeated name — without this, one badge unmounting would
  // tear down the shared channel and kill the other's subscription.
  const instanceId = useId()

  useEffect(() => {
    let cancelled = false

    // ── the read: single-flight, one trailing rerun ────────────────────────────
    let inFlight: Promise<void> | null = null
    let rerun = false

    const fetchCount = async (): Promise<number> => {
      // A realtime event can land while the page is still streaming in; a
      // request dispatched then is harmless for a route handler, but the wait is
      // cheap and keeps the first paint's network quiet.
      await whenStreamSettled()
      const res = await fetch(`/api/nav/count?key=${encodeURIComponent(source)}${client ? `&client=${encodeURIComponent(client)}` : ''}`, { cache: 'no-store' })
      // ALWAYS consume the body: an unread body stays in flight forever against
      // `next start` in Chromium.
      const body: unknown = await res.json().catch(() => null)
      const n = body && typeof body === 'object' ? (body as { count?: unknown }).count : undefined
      if (!res.ok || typeof n !== 'number') throw new Error(`nav count ${source}: ${res.status}`)
      return n
    }

    /** Resolves when the read (and its trailing rerun, if any) is done; rejects if the last attempt failed. */
    const refresh = (): Promise<void> => {
      if (inFlight) {
        rerun = true
        return inFlight
      }
      const run = (async () => {
        try {
          do {
            rerun = false
            const n = await fetchCount()
            if (cancelled) return
            // A signal landed while this request was out: its answer is already
            // known to be old, so the trailing request supplies the number.
            if (!rerun) setCount(n)
          } while (rerun && !cancelled)
        } finally {
          inFlight = null
        }
      })()
      inFlight = run
      return run
    }


    // One report per mount — enough to notice a genuinely broken route,
    // without the per-minute flood that made the original issue unreadable.
    let reported = false
    const reportOnce = (err: unknown) => {
      if (cancelled || reported) return
      reported = true
      void captureExceptionLazy(err, {
        level: 'warning',
        tags: { poll_failure: `nav:${source}` },
      })
    }

    // startBackoffPoll only reports a health FLIP, but a read outside the loop (a seed re-read, a realtime read, another loop) can clear
    // the flag while this loop is still failing. Remember what the loop last reported and re-assert "stale" when its run fails again.
    const trackLoop = (run: () => Promise<void>) => {
      let loopStale = false
      return {
        run: async () => {
          try {
            await run()
          } catch (e) {
            if (loopStale && !cancelled) setStale(true)
            throw e
          }
        },
        onStaleChange: (s: boolean) => {
          loopStale = s
          if (!cancelled) setStale(s)
        },
      }
    }

    const feed = realtimeSourceFor(source)

    // The Needs-action count also moves without any signal on its feed: a change between two out statuses
    // (awol_unverified -> awol_notice_sent) is not an entry/exit of the out set, and a leave turns overdue at Manila
    // midnight. A slow, visibility-aware poll (same loop as the poll branch below) covers both.
    const slowLoop = trackLoop(async () => {
      // The loop only reports a health FLIP: a success clears a flag a failed seed or realtime read set itself.
      await refresh()
      if (!cancelled) setStale(false)
    })
    const stopSlowPoll = source === 'outGuardsNeedAction'
      ? startBackoffPoll({
          ...slowLoop,
          baseMs: SLOW_POLL_MS,
          onFirstFailure: reportOnce,
          // The only cover for changes that send no signal: its failures must grey the badge like the other loops.
        })
      : null

    if (feed) {
      const supabase = createClient()
      let channel: ReturnType<typeof supabase.channel> | null = null
      let debounce: ReturnType<typeof setTimeout> | null = null
      let retryTimer: ReturnType<typeof setTimeout> | null = null
      let retryHealth: PollHealth = INITIAL_POLL_HEALTH
      // Backoff poll that stands in while the channel is down (CHANNEL_ERROR /
      // TIMED_OUT / CLOSED); stopped again on the next SUBSCRIBED.
      let stopPoll: (() => void) | null = null
      // False while the channel joined WITHOUT the user's token (getSession timed out / was slow / threw): realtime-js then
      // joins as anon, which reports SUBSCRIBED but has RLS drop every event, so SUBSCRIBED must not stop the poll (#1994).
      // Set once authenticateRealtime has applied the token.
      let authed = false
      let stopAuthWatch: () => void = () => {}
      // Bumped by the subscribe attempt and by every late-auth rebuild: an attempt that finds its number stale after
      // awaiting authenticateRealtime was superseded and must drop out instead of overwriting the newer channel and watcher.
      let attemptSeq = 0

      const clearRetry = () => {
        if (retryTimer) clearTimeout(retryTimer)
        retryTimer = null
      }

      // Event- or subscribe-triggered read. Staleness is tracked directly: we
      // were told (or have reason to think) the number moved, and then failed to
      // go read it — the badge is provably behind. A failure also schedules a
      // retry on the same backoff the poll uses, so one failed fetch can never
      // leave the badge wrong until the next signal.
      //
      // refresh() hands the SAME promise to every caller that arrives while a read is out (a signal
      // joining the SUBSCRIBED reconcile, say). Its outcome is accounted for ONCE per flight: a shared
      // failure folded in per joined caller would count as several and push the first retry out to
      // 2^n times the base delay.
      let trackedFlight: Promise<void> | null = null
      const refreshAndTrack = () => {
        const flight = refresh()
        if (flight === trackedFlight) return
        trackedFlight = flight
        void flight.then(
          () => {
            if (cancelled) return
            retryHealth = INITIAL_POLL_HEALTH
            clearRetry()
            setStale(false)
          },
          (err) => {
            if (cancelled) return
            reportOnce(err)
            // The poll loop owns the retries while the channel is down (this read ran outside it, so it never counts it), but the badge
            // is provably behind: mark it stale either way.
            setStale(true)
            if (stopPoll) return
            retryHealth = foldPollHealth(retryHealth, false).health
            clearRetry()
            // first retry after the base delay, then doubling to the ceiling
            retryTimer = setTimeout(refreshAndTrack, nextPollDelay({ ...retryHealth, consecutiveFailures: retryHealth.consecutiveFailures - 1 }))
          },
        )
      }

      refreshRef.current = refreshAndTrack

      const schedule = () => {
        if (debounce) clearTimeout(debounce)
        debounce = setTimeout(refreshAndTrack, 600)
      }

      const startFallbackPoll = () => {
        if (stopPoll) return
        clearRetry()
        // The loop only reports a health FLIP, so a success must clear the flag a failed
        // realtime read set earlier itself — the loop started "healthy" and never flips.
        const loop = trackLoop(async () => {
          await refresh()
          if (!cancelled) setStale(false)
        })
        stopPoll = startBackoffPoll({
          ...loop,
          onFirstFailure: reportOnce,
          // Events may have been missed while the channel was down.
          immediate: true,
        })
      }

      const onStatus = (status: string) => {
        if (cancelled) return
        if (status === 'SUBSCRIBED') {
          if (!authed) {
            // Joined as anon: no event will ever reach us. Keep (or start) the poll; its first pass is the reconcile read.
            startFallbackPoll()
            return
          }
          if (stopPoll) { stopPoll(); stopPoll = null }
          // Reconcile on EVERY join, initial and rejoin: a change between the SSR
          // read and the join, or during a disconnect, produced no event for us.
          refreshAndTrack()
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          startFallbackPoll()
        }
      }

      // Creates and joins the channel. Synchronous, so it runs against the socket's CURRENT token: a channel built after
      // setAuth carries it in its join. Unique topic per build: `channel(topic)` dedupes by topic on the singleton client,
      // adding a postgres_changes listener to an already-subscribed channel throws, and a late-auth rebuild creates the new
      // channel before the old one is gone.
      const buildChannel = () => {
        const topic = `live-badge-${source}-${instanceId}-${Math.random().toString(36).slice(2)}`
        const ch = supabase.channel(topic)
        channel = ch
        ch
          .on(
            'postgres_changes',
            { event: feed.event, schema: 'public', table: feed.table },
            (payload: { new?: { key?: unknown } }) => {
              // The feed carries both keys; the other badge's signal is not ours.
              if (feed.key && payload?.new?.key !== feed.key) return
              schedule()
            },
          )
          // A channel that was replaced (late-auth rebuild) reports nothing: only the live one drives the poll.
          .subscribe((status: string) => { if (ch === channel) onStatus(status) })
      }

      // The user's token reached the socket AFTER this channel's join was sent. realtime-js only pushes `access_token` to a
      // channel that is already joined (a joining one just gets its join payload updated, and the join message already
      // sent keeps the anon token), so the old channel can never be trusted: build a fresh one whose join carries the
      // token. Whatever the poll is doing keeps going; only the NEW channel's SUBSCRIBED (authed) stops it, after one
      // reconcile read. The new channel is created before the old one is removed so the socket is not torn down.
      const onLateAuth = () => {
        if (cancelled) return
        attemptSeq += 1
        authed = true
        const old = channel
        buildChannel()
        if (old) supabase.removeChannel(old)
      }

      void (async () => {
        const my = ++attemptSeq
        // Authenticate the realtime socket as the signed-in user BEFORE
        // subscribing (same as lib/hooks/useDashboardRealtime.tsx): the feeds are
        // RLS-gated, and a channel that joins before the session token is applied
        // authenticates as `anon`, fails the per-subscriber RLS check and has
        // its postgres_changes events silently dropped.
        // Time-boxed, like the other realtime feeds: getSession() waits on a browser-wide auth lock that can
        // stay stuck after a tab was backgrounded and then NEVER settles, which would leave this badge with
        // no channel, no poll and no stale mark (the poll only starts from a channel status callback).
        // On a timeout (or a throw) we subscribe anyway, as an UNAUTHENTICATED channel (authed stays false): its
        // SUBSCRIBED does not stop the poll, and authenticateRealtime applies the token if it arrives later, which
        // rebuilds the channel (onLateAuth) so the join itself carries it (#1994).
        // A hang is recorded for the reload banner, and withdrawn if the same getSession settles later.
        const auth = await authenticateRealtime(supabase, { source: 'realtime', cancelled: () => cancelled, onLateAuth })
        // The await above can settle after cleanup ran (a channel made now would never be removed) or after a late-auth
        // rebuild already built the channel this attempt would otherwise overwrite.
        if (cancelled || my !== attemptSeq) { auth.stop(); return }
        stopAuthWatch = auth.stop
        authed = auth.authed
        buildChannel()
      })()

      return () => {
        cancelled = true
        if (debounce) clearTimeout(debounce)
        clearRetry()
        if (stopPoll) stopPoll()
        stopSlowPoll?.()
        stopAuthWatch()
        if (channel) supabase.removeChannel(channel)
      }
    }

    // Poll branch — visibility-aware, and backs off when the read keeps
    // failing, so a broken route costs ~4 round-trips an hour, not 60.
    // The loop only reports a health FLIP, so a success clears the flag a failed seed re-read set itself.
    const pollRun = async () => {
      await refresh()
      if (!cancelled) setStale(false)
    }
    refreshRef.current = () => {
      pollRun().catch(() => { if (!cancelled) setStale(true) }) // the next poll (≤ 60s) retries
    }
    const stop = startBackoffPoll({
      ...trackLoop(pollRun),
      onFirstFailure: reportOnce,
      immediate: fetchOnMount,
    })
    return () => {
      cancelled = true
      stop()
    }
  }, [source, instanceId, client, fetchOnMount])

  // Still hidden at 0 even when stale: the badge's whole contract is that it
  // occupies no space when there's nothing to report, and a nav full of "can't
  // refresh" pills after every deploy would be worse than the silence. The
  // zero-state admission belongs on the tap-to-refresh surfaces, which own a
  // persistent slot for it.
  if (!count) return null
  // Gray = neutral full-population count (e.g. Out-Guards 119) → show the true
  // 3-digit number; red alert badges stay capped at 99+. Mirrors NavItem.
  const cap = tone === 'gray' ? 999 : 99
  const capLabel = tone === 'gray' ? '999+' : '99+'
  // Stale drops BOTH tones to the same muted slate — the point is that the
  // number is no longer trustworthy, which outranks whether it was an alert.
  const toneClass = stale
    ? 'bg-slate-100 text-slate-400'
    : tone === 'gray'
      ? 'bg-gray-200 text-gray-700'
      : tone === 'orange'
        ? 'bg-orange-500 text-white'
        : 'bg-red-600 text-white'
  return (
    <span
      className={`inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-semibold tabular-nums ${toneClass}`}
      aria-label={stale ? `${count} ${noun} — may be out of date` : `${count} ${noun}`}
      title={stale ? "Couldn't refresh — this count may be out of date" : undefined}
    >
      {stale && <span aria-hidden className="mr-0.5">⌚</span>}
      {count > cap ? capLabel : count}
    </span>
  )
}
