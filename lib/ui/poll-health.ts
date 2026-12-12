/**
 * Pure failure/backoff state for the client-side pollers that call a SERVER
 * ACTION on a timer (`useNewRowsSignal`) — and for `LiveCountBadge`, which
 * was one of them until its refresh moved to a route handler
 * (GET /api/nav/count, which is immune to the stale-action-id failure below)
 * and which still uses this backoff for its poll fallback and its retry after
 * a failed read.
 *
 * ── WHY THIS EXISTS (Sentry EWIAPP-D) ───────────────────────────────────────
 *
 * Both pollers used to `await` the action bare inside a `setInterval` tick:
 *
 *     const refresh = async () => { const n = await refreshNavCount(source); … }   // since replaced by fetch('/api/nav/count')
 *     setInterval(refresh, 60_000)
 *
 * A server action does not fail the way a Supabase query does. `supabase-js`
 * RESOLVES with `{ error }`, so an unguarded `await` on it is harmless — which
 * is why this shape looked fine and survived review. A server action instead
 * REJECTS: after a deploy the action id baked into the open tab's bundle no
 * longer exists, so Next's `fetchServerAction` throws "An unexpected response
 * was received from the server."
 *
 * With no catch, that rejection became an unhandled promise rejection, which
 * Sentry auto-captures via `onunhandledrejection` — and because the interval
 * kept ticking, it fired again every 60 seconds for the entire session. The
 * observed signature was 63 events exactly 60s apart from a single admin tab
 * left open on /dashboard/admin/clients/idof/augmentation, plus the same pattern on two SA
 * tabs. Nothing was ever shown to the user: the badge just silently froze at
 * its last value while the tab kept hammering a dead endpoint.
 *
 * So the fix is three things, and this module owns the state for all three:
 *   1. Catch — the caller treats a rejection as "no reading" (null), which the
 *      existing `foldSignal` already handles as "unchanged; never alarm".
 *   2. Report ONCE per mount, not once per tick — `report` below is true only
 *      for the first failure of a mount, so the signal survives without the
 *      60-per-hour spam that made the original issue unreadable.
 *   3. Back off — a stale action id NEVER recovers without a reload, so a fixed
 *      60s retry is pure waste. Doubling to a 16-minute ceiling turns ~60
 *      pointless round-trips an hour into ~4, and a transient blip still
 *      self-heals because any success resets the streak to the base cadence.
 */

/** Base cadence for both pollers. Matches the tab-bar useUnreadCount rhythm. */
export const POLL_BASE_MS = 60_000

/**
 * Doublings before the delay stops growing: 60s → 2m → 4m → 8m → 16m.
 * Capped so a poller that recovers after a long outage still catches up within
 * a quarter hour rather than drifting into the multi-hour range.
 */
export const MAX_BACKOFF_STEPS = 4

/**
 * Consecutive failures before a surface should admit it's showing an old
 * number. Two, not one, on the same reasoning as `foldSignal`'s "never alarm
 * on a blip" and `RealtimeOfflinePill`'s 10s debounce: a single failed tick is
 * usually a dropped request that the next tick fixes, and greying the badge
 * for 60s every time one request hiccups would train people to ignore it.
 *
 * By the second consecutive failure the delay has already doubled once, so the
 * displayed value is ~3 minutes old and is not about to self-correct — that is
 * the point where "this looks live but isn't" becomes a lie worth telling the
 * user about.
 */
export const STALE_AFTER_FAILURES = 2

export interface PollHealth {
  /** Failures since the last success. Drives the backoff delay. */
  consecutiveFailures: number
  /** Whether this mount has already sent its one Sentry report. */
  reported: boolean
}

export const INITIAL_POLL_HEALTH: PollHealth = { consecutiveFailures: 0, reported: false }

/**
 * Fold a poll outcome into the health state.
 *
 * Returns the next state alongside `report` — whether THIS outcome is the one
 * that should be sent to Sentry. Both come from a single call so a caller can
 * never report against the wrong side of the update.
 *
 * `reported` deliberately survives a success: a poller that flaps
 * fail→ok→fail→ok would otherwise report on every other tick, which is the
 * same spam problem in a slower costume. One report per mount, full stop.
 */
export function foldPollHealth(
  health: PollHealth,
  ok: boolean,
): { health: PollHealth; report: boolean } {
  if (ok) {
    return {
      health: { consecutiveFailures: 0, reported: health.reported },
      report: false,
    }
  }
  return {
    health: { consecutiveFailures: health.consecutiveFailures + 1, reported: true },
    report: !health.reported,
  }
}

/**
 * Delay before the next tick. Healthy → `baseMs`; each consecutive failure
 * doubles it up to the `MAX_BACKOFF_STEPS` ceiling.
 */
export function nextPollDelay(health: PollHealth, baseMs: number = POLL_BASE_MS): number {
  const steps = Math.min(health.consecutiveFailures, MAX_BACKOFF_STEPS)
  return baseMs * 2 ** steps
}

/**
 * Whether the surface driven by this poller is showing a value old enough that
 * it should say so.
 *
 * Deliberately derived from `consecutiveFailures` rather than `reported`:
 * `reported` is latched for the life of the mount (one Sentry report, full
 * stop), so it can never describe the CURRENT state. Staleness must clear the
 * moment a poll succeeds, or a surface that recovered would stay greyed until
 * the page was reloaded — which is the same "looks wrong, is fine" problem in
 * the opposite direction.
 */
export function isPollStale(health: PollHealth): boolean {
  return health.consecutiveFailures >= STALE_AFTER_FAILURES
}
