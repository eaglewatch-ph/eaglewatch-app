// app/(showcase)/dashboard/admin/showcase/useSoundoffFeed.ts
'use client'

// Showcase-local realtime feed of guard_soundoffs INSERTs (spec §7 D2
// fold #2). Modeled on lib/hooks/useDashboardRealtime.tsx (single channel,
// exponential backoff, visibility-aware reconnect) but single-table and
// callback-based — the (showcase) route group does NOT mount
// DashboardRealtimeProvider, so this surface owns its own channel.

import * as React from 'react'
import { createClient } from '@/lib/supabase/client'
import { onPageVisibilityChange } from '@/lib/ui/use-page-visible'
import { authenticateRealtime } from '@/lib/supabase/realtime-auth'

export type SoundoffEvent = {
  id: string
  kind: string // guard_soundoffs.type: 'start' | 'end' | 'day_off'
  detachmentId: string | null // uuid FK -> detachments.id (PinRecord.id)
  submittedAt: string
}

/** A realtime INSERT payload row → SoundoffEvent, or null when it is
 *  malformed. guard_soundoffs.submitted_at is NOT NULL DEFAULT now(), so a
 *  row without it is dropped like a row without an id — never stamped with
 *  this browser's clock, which is the viewer's (possibly skewed) device
 *  time, not when the guard sounded off (lint:clock-render R2b). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toSoundoffEvent(row: any): SoundoffEvent | null {
  if (!row?.id || !row.submitted_at) return null
  return {
    id: String(row.id),
    kind: String(row.type ?? ''),
    detachmentId: row.detachment_id ? String(row.detachment_id) : null,
    submittedAt: String(row.submitted_at),
  }
}

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const

export function useSoundoffFeed(onEvent: (e: SoundoffEvent) => void) {
  // Latest-callback ref so the channel never re-subscribes on parent renders.
  const cbRef = React.useRef(onEvent)
  React.useEffect(() => { cbRef.current = onEvent }, [onEvent])

  React.useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let attempt = 0
    let connected = false
    // False while the current channel joined WITHOUT the user's token (getSession timed out / was slow / threw): it
    // authenticates as anon, so SUBSCRIBED does not mean live. `connected` then stays false, which keeps the rebuild
    // on the tab becoming visible armed (this feed has no read to poll), until the token is applied (#1994).
    let authed = false
    let stopAuthWatch: () => void = () => {}
    const supabase = createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let channel: any = null
    // Bumped by every subscribe() and every late-auth rebuild: an attempt that finds its number stale after an await was
    // superseded (the visibility handler re-enters subscribe() while an earlier one is still inside authenticateRealtime)
    // and must drop out instead of overwriting the newer attempt's channel, auth watcher and flags.
    let attemptSeq = 0

    // The token reached the socket AFTER this channel's join was sent. realtime-js only pushes `access_token` to a channel
    // that is already joined (a joining one just gets its join payload updated, and the join message already sent keeps
    // the anon token), so the old channel can never be trusted: build a fresh one whose join carries the token; only ITS
    // SUBSCRIBED sets `connected`. The new channel is created before the old one is removed so the socket is not torn down.
    function onLateAuth() {
      if (cancelled) return
      attemptSeq += 1
      authed = true
      connected = false
      if (timer) { clearTimeout(timer); timer = null } // the rebuild replaces a pending retry
      const old = channel
      buildChannel()
      if (old) supabase.removeChannel(old)
    }

    async function subscribe() {
      if (cancelled) return
      const my = ++attemptSeq
      stopAuthWatch()
      stopAuthWatch = () => {}
      connected = false
      authed = false
      // Authenticate the realtime socket as the signed-in user BEFORE
      // subscribing. guard_soundoffs RLS gates SELECT on is_active_user() +
      // an admin/supervisor/sa role; if the channel connects before the
      // session token is applied it authenticates as `anon`, the per-
      // subscriber RLS check fails, and postgres_changes events are silently
      // dropped (verified: delivery + admin RLS both pass, so anon-subscribe
      // was the only failure mode). setAuth closes that race in every env.
      // Time-boxed (see authenticateRealtime): getSession() waits on a browser auth lock that can stay stuck after the phone
      // backgrounds, and an unbounded await here froze the feed before it ever subscribed. On a timeout / throw we
      // subscribe anyway as an UNAUTHENTICATED channel (authed stays false) and apply the token if it arrives later.
      const auth = await authenticateRealtime(supabase, { source: 'showcase', cancelled: () => cancelled, onLateAuth })
      if (cancelled || my !== attemptSeq) { auth.stop(); return }
      stopAuthWatch = auth.stop
      authed = auth.authed
      buildChannel()
    }

    // Creates and joins the channel. Synchronous, so it runs against the socket's CURRENT token: a channel built after
    // setAuth carries it in its join.
    function buildChannel() {
      // Unique channel name per build (like useDashboardRealtime's per-user name) — under React StrictMode's dev
      // double-mount two channels sharing ONE static topic race on subscribe/unsubscribe and the live one gets
      // dropped, and a late-auth rebuild creates the new channel while the old one is still being removed.
      const ch = supabase.channel(`showcase-soundoffs:${Math.random().toString(36).slice(2)}`)
      channel = ch
      ch.on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'guard_soundoffs' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (p: any) => {
          const event = toSoundoffEvent(p.new)
          if (event) cbRef.current(event)
        },
      )
      ch.subscribe((status: string) => {
        // A channel that was replaced (late-auth rebuild) reports nothing: only the live one drives `connected`.
        if (cancelled || ch !== channel) return
        if (status === 'SUBSCRIBED') {
          attempt = 0
          connected = authed
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          connected = false
          const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]
          attempt += 1
          supabase.removeChannel(ch)
          timer = setTimeout(subscribe, delay)
        }
        // CLOSED = normal unmount cleanup; ignore.
      })
    }
    subscribe()

    // Wallboards sleep tabs: rebuild the channel when the tab becomes visible
    // again, but only if it actually dropped — don't churn a live channel.
    // While hidden, park any pending backoff retry (same as the dashboard hook).
    const offVisibility = onPageVisibilityChange((state) => {
      if (state === 'visible') {
        if (!cancelled && !connected) {
          if (timer) { clearTimeout(timer); timer = null }
          if (channel) supabase.removeChannel(channel)
          subscribe()
        }
      } else {
        if (timer) { clearTimeout(timer); timer = null }
      }
    })

    return () => {
      cancelled = true
      offVisibility()
      stopAuthWatch()
      if (timer) clearTimeout(timer)
      if (channel) supabase.removeChannel(channel)
    }
  }, [])
}
