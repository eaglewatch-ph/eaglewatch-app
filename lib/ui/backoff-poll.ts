import { isSignedOutRejection } from '@/lib/auth/signed-out'
import {
  INITIAL_POLL_HEALTH,
  MAX_BACKOFF_STEPS,
  POLL_BASE_MS,
  foldPollHealth,
  isPollStale,
  nextPollDelay,
  type PollHealth,
} from './poll-health'

/**
 * The shared client-side polling loop for surfaces that refresh themselves by
 * calling a SERVER ACTION on a timer (nav count badges, the admin
 * tap-to-refresh pills, the dashboard Launchpad tiles).
 *
 * Three of those had independently grown the same `setInterval(async () => {
 * await someAction() })` shape with no catch, which is Sentry EWIAPP-D — see
 * ./poll-health.ts for the full story of why a server action rejecting (rather
 * than resolving with an error, the way supabase-js does) turned one open tab
 * into an unhandled rejection every 60 seconds. This exists so there is one
 * loop to get right instead of three to keep in sync.
 *
 * Guarantees:
 *   - `run` rejecting never escapes; it folds into the backoff instead.
 *   - `onFirstFailure` fires at most ONCE per loop, on the first failure.
 *   - `onStaleChange` fires only when staleness FLIPS, so a consumer can wire
 *     it straight to `setState` without re-rendering on every tick.
 *   - The delay doubles per consecutive failure to a 16-minute ceiling, and
 *     resets to `baseMs` on the first success.
 *   - While `document.hidden`, the loop keeps its schedule but skips the work,
 *     and runs one catch-up pass the moment the tab becomes visible again.
 *   - A signed-out rejection (the middleware's 401, lib/auth/signed-out.ts) does not back off or report: the session is
 *     gone, so the value is certainly frozen. It is not folded into the failure streak and never reaches `onFirstFailure`
 *     (no Sentry noise), but it DOES raise `onStaleChange(true)` at once, so a frozen count is not shown as live, and
 *     only the next success clears it (an ordinary failure in between keeps it stale). The loop drops to the slow ceiling cadence (a retry is cheap and self-heals a tab that
 *     never goes hidden, and still counts as a scheduled attempt for consumers that give up after N), and resumes with
 *     one attempt the moment the tab becomes visible, regains window focus or is restored from the back/forward cache
 *     (the user has been signing in in another tab or window).
 *   - At most one `run` is in flight at a time, whatever triggered it (timer, visibility, focus, pageshow).
 *   - After `stop()`, no further `run`, `onFirstFailure` or `onStaleChange`
 *     call is made.
 */
export function startBackoffPoll(opts: {
  /** One poll attempt. May reject — that is the case this loop exists for. */
  run: () => Promise<void>
  /** Healthy cadence. Defaults to the 60s house rhythm. */
  baseMs?: number
  /** Reported once per loop so a broken action is visible without a flood. */
  onFirstFailure?: (err: unknown) => void
  /**
   * Called with `true` once the poller has failed enough times that whatever
   * it feeds is showing an old value, and with `false` again the moment a poll
   * succeeds. This is the hook the UI uses to stop pretending a frozen count
   * is a live one — see `isPollStale` for where the threshold comes from.
   *
   * Unlike `onFirstFailure` (latched, one report per mount, for Sentry) this
   * describes the CURRENT state and recovers, because it drives what the user
   * is looking at right now.
   */
  onStaleChange?: (stale: boolean) => void
  /** Seed immediately on start rather than waiting a full interval. */
  immediate?: boolean
}): () => void {
  const baseMs = opts.baseMs ?? POLL_BASE_MS
  let health: PollHealth = INITIAL_POLL_HEALTH
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  // The last attempt was rejected as signed out. Kept apart from `health` so it never counts toward the failure streak
  // or the one-time report; it only picks the slow cadence and the focus/visibility retry, and follows the LAST outcome.
  let signedOut = false
  // The stale latch a signed-out rejection sets. Unlike `signedOut` an ordinary failure does NOT clear it: only a
  // successful attempt does, so a signed-out tab is never shown live again without a real read.
  let signedOutStale = false
  // What onStaleChange last heard, so the combined (streak OR latch) state emits only when it flips.
  let emittedStale = false
  let ticking = false

  const emitStale = () => {
    const now = isPollStale(health) || signedOutStale
    if (now !== emittedStale) {
      emittedStale = now
      opts.onStaleChange?.(now)
    }
  }

  /** Fold, then emit only if the fold crossed the staleness line. */
  const applyHealth = (next: PollHealth) => {
    health = next
    emitStale()
  }

  const attempt = async (): Promise<void> => {
    try {
      await opts.run()
      if (stopped) return
      signedOut = false
      signedOutStale = false
      applyHealth(foldPollHealth(health, true).health)
    } catch (err) {
      if (stopped) return
      if (isSignedOutRejection(err)) {
        signedOut = true
        signedOutStale = true
        emitStale()
        return
      }
      signedOut = false
      const next = foldPollHealth(health, false)
      applyHealth(next.health)
      if (next.report) opts.onFirstFailure?.(err)
    }
  }

  /** Signed out: the ceiling cadence, not the failure streak's (the streak stays as it was). */
  const delay = () => (signedOut ? baseMs * 2 ** MAX_BACKOFF_STEPS : nextPollDelay(health, baseMs))

  const scheduleNext = () => {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(tick, delay())
  }

  const tick = async () => {
    // The timer that brought us here (or a visibility resume that raced it) may still be pending: drop it so only the
    // scheduleNext below arms the next one.
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    // An attempt is already in flight: do not start a second, and do not reschedule. That attempt's own tail calls
    // scheduleNext once it settles, so the loop cannot die here.
    if (ticking) return
    // Skip the work while backgrounded — no point pinging the DB on a phone
    // the user isn't looking at — but ALWAYS reschedule. Returning early
    // without rescheduling would end the loop for the life of the page.
    const hidden = typeof document !== 'undefined' && document.hidden
    if (!hidden) {
      ticking = true
      try {
        await attempt()
      } finally {
        ticking = false
      }
    }
    scheduleNext()
  }

  const onVisible = () => {
    if (!ticking && typeof document !== 'undefined' && !document.hidden) void tick()
  }

  // A signed-out tab that never goes hidden (a second window) gets no visibilitychange when the user signs in elsewhere,
  // so window focus / a bfcache restore also retry. Only while signed out: a healthy poller keeps its cadence.
  const onWake = () => {
    if (signedOut && !ticking && typeof document !== 'undefined' && !document.hidden) void tick()
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisible)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onWake)
    window.addEventListener('pageshow', onWake)
  }
  if (opts.immediate) void tick()
  else scheduleNext()

  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisible)
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', onWake)
      window.removeEventListener('pageshow', onWake)
    }
  }
}
