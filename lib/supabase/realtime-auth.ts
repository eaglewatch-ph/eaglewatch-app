'use client'

// Authenticate the realtime socket as the signed-in user BEFORE a feed subscribes, and tell the feed when it could not.
//
// realtime-js puts `access_token` in a channel's join payload only when the socket already holds a token
// (RealtimeChannel.subscribe reads socket.accessTokenValue). A channel that joins without one authenticates as `anon`:
// the join SUCCEEDS and reports SUBSCRIBED, but the per-subscriber RLS check then drops every postgres_changes event, with
// no CHANNEL_ERROR to react to. So "SUBSCRIBED" alone does not mean "live" for a channel that joined without a user token
// (EagleWatch #1994). This helper is the one place that decides that, shared by every feed that time-boxes getSession():
//   - `authed: true`   the token was applied before the join; SUBSCRIBED means live (the normal path, unchanged).
//   - `authed: false`  getSession timed out / was slow / threw / had no session; the feed must NOT treat the SUBSCRIBED of the
//                      channel it just built as live (keep its poll running, or its status off 'open') until `onLateAuth`
//                      has run AND a channel built afterwards reports SUBSCRIBED.
// When `authed` is false the helper watches the auth state: the first session carrying an access token (a getSession that
// finally settles surfaces as INITIAL_SESSION / SIGNED_IN, a refresh as TOKEN_REFRESHED) is applied with
// `realtime.setAuth(token)`, and only THEN does `onLateAuth` run. The token must NOT be assumed to reach the channel that is
// already there: realtime-js pushes `access_token` only to a channel that is already joined (RealtimeClient.setAuth); a
// channel still joining just has its join payload updated, and the join message already sent keeps the anon token, so its
// SUBSCRIBED would be an anon join with every event dropped by RLS. `onLateAuth` is therefore the cue to REBUILD the channel
// (remove the old one, create a new one now that the socket holds the token, trust only the new one's SUBSCRIBED), always,
// whether or not the old channel had reported SUBSCRIBED. Callers also guard against overlapping attempts: an attempt that
// finds itself superseded after `await authenticateRealtime` calls `stop()` on its result and returns.

import type { SupabaseClient } from '@supabase/supabase-js'
import { GET_SESSION_TIMEOUT_MS, getSessionTimeBoxed, noteAuthLockHang, type AuthLockHangSource } from '@/lib/supabase/auth-lock-health'

export type RealtimeAuthResult = {
  /** True when the user's token was applied to the realtime socket before this returned. */
  authed: boolean
  /** Stops watching for a late token. Idempotent; a no-op when `authed` is true. Call it on teardown and before re-subscribing. */
  stop: () => void
}

const NOOP = () => {}

export async function authenticateRealtime(
  supabase: Pick<SupabaseClient, 'auth' | 'realtime'>,
  { source, cancelled, onLateAuth }: {
    /** Recorded for the reload banner when getSession hangs. */
    source: Extract<AuthLockHangSource, 'realtime' | 'showcase'>
    cancelled: () => boolean
    /** The token has now been applied to the socket. Runs at most once; never after `stop()`. */
    onLateAuth: () => void
  },
): Promise<RealtimeAuthResult> {
  try {
    // Time-boxed: getSession() waits on a browser auth lock that can stay stuck after a tab was backgrounded and then
    // NEVER settles. onLateHang: subscribe at the time box, but a refresh wait that outlives auth-js's budget online is
    // still a hang. onTimeout: a plain timeout is recorded too. Either note is withdrawn if the same getSession settles later.
    const noteHang = () => noteAuthLockHang(source)
    const got = await getSessionTimeBoxed(supabase, { timeoutMs: GET_SESSION_TIMEOUT_MS, onLateHang: noteHang, onTimeout: noteHang })
    if (cancelled()) return { authed: false, stop: NOOP }
    if (typeof got === 'object') {
      const token = got.session?.access_token
      if (token) {
        await supabase.realtime.setAuth(token)
        if (!cancelled()) return { authed: true, stop: NOOP }
        return { authed: false, stop: NOOP }
      }
    }
  } catch {
    // getSession/setAuth failure: fall through, the caller subscribes anyway as an unauthenticated channel.
  }
  if (cancelled()) return { authed: false, stop: NOOP }

  let stopped = false
  let applying = false
  let unsubscribe: (() => void) | null = null
  const stop = () => {
    stopped = true
    const u = unsubscribe
    unsubscribe = null
    if (u) { try { u() } catch { /* already gone */ } }
  }
  try {
    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      const token = session?.access_token
      if (stopped || applying || cancelled() || !token) return
      applying = true
      // Never await supabase calls inside the auth callback itself (auth-js holds its lock while it runs), so hop off it.
      void Promise.resolve().then(async () => {
        try {
          await supabase.realtime.setAuth(token)
        } catch {
          applying = false // keep watching: the next session event retries
          return
        }
        if (stopped || cancelled()) return
        stop()
        onLateAuth()
      })
    })
    unsubscribe = () => data.subscription.unsubscribe()
    if (stopped) stop()
  } catch {
    // No auth listener available: the feed stays unauthenticated (its poll / reconnect path keeps it honest).
  }
  return { authed: false, stop }
}
