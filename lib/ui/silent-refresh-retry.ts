// lib/ui/silent-refresh-retry.ts
//
// A background (silent) refresh made through useSafeRefresh() that comes back anything but 'refreshed' (the app server was unreachable) leaves the
// page stale, and a silent call arms no retry of its own (lib/ui/safe-refresh.ts). When the trigger is a realtime / bell event from somewhere that
// is NOT the Next server, nothing else would repaint until ANOTHER event arrives. This keeps the "work outstanding" flag and re-tries: after
// RETRY_DELAYS_MS (5 s, 15 s, 30 s), then every REPEAT_DELAY_MS (60 s, like the settler's last step in lib/ui/safe-refresh.ts) for as long as the
// work is outstanding and the tab is visible and the browser online (an outage where the browser never goes offline fires no `online` event), and at
// once when the browser comes back online or the tab becomes visible (with a fresh backoff budget). A hidden tab or an offline browser does not poll:
// its own trigger (visibility / `online`) restarts it. The repeat ends when a refresh lands, on dispose (unmount) and on the next markStale(). Used by MovementRealtime (#2100), RosterRealtime and the supervisor InboxList.
import type { SafeRefreshResult } from '@/lib/ui/safe-refresh'
import { isOnline } from '@/lib/offline/use-online-status'
import { onPageVisibilityChange } from '@/lib/ui/use-page-visible'

/** Re-tries of a silent refresh that did not land: after 5 s, 15 s and 30 s, then every REPEAT_DELAY_MS (and on `online` / the tab becoming visible). */
export const RETRY_DELAYS_MS = [5_000, 15_000, 30_000] as const
/** The slow repeat after RETRY_DELAYS_MS is spent, while the tab is visible and the browser online. */
export const REPEAT_DELAY_MS = 60_000

export type SilentRefreshRetry = {
  /** An event arrived: work is outstanding until a refresh lands. Resets the backoff and cancels a scheduled retry. */
  markStale(): void
  /** Run the silent refresh now (the caller's debounce fired, or the event needs no debounce). A result other than 'refreshed' schedules a retry. */
  flush(): void
  /** Cancels the retry timer and the listeners; a refresh still in flight is ignored when it settles. */
  dispose(): void
}

export function createSilentRefreshRetry(opts: {
  /** Normally `() => safeRefresh({ silent: true })`. */
  refresh: () => Promise<SafeRefreshResult>
  /** True while the caller's own debounce is pending (a flush is already coming): no retry or catch-up is started then. */
  debouncing?: () => boolean
  /** Called when a refresh landed (not for a refresh the helper did not start). */
  onLanded?: () => void
}): SilentRefreshRetry {
  let stale = false
  let attempts = 0
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const clearRetry = () => { if (timer) { clearTimeout(timer); timer = null } }
  const busy = () => opts.debouncing?.() === true

  // One completion handler per in-flight refresh: useSafeRefresh hands overlapping callers the SAME promise, so a handler per flush() would
  // count one 'unreachable' result several times and burn the whole retry budget (the last one cancels the timer and leaves nothing scheduled).
  let inFlight = false
  let rerun = false
  // Counts markStale() calls. A debounced caller only calls markStale() for an event that arrives mid-flight (its flush() comes later), so a refresh that
  // started before that event must not clear the stale flag when it lands: the pending flush (or a retry) still owes this event a refresh.
  let staleGen = 0

  function flush() {
    clearRetry()
    if (inFlight) { rerun = true; return } // joins the refresh in flight; re-runs once it has landed, so a later event is not lost
    inFlight = true
    const startedGen = staleGen
    void opts.refresh().catch((): SafeRefreshResult => 'unreachable').then((result) => {
      inFlight = false
      const again = rerun
      rerun = false
      if (disposed) return
      if (result !== 'refreshed') { scheduleRetry(); return } // a retry covers a joined flush: one attempt consumed per refresh
      if (again) { flush(); return } // an event arrived mid-flight: this landing may predate it, so refresh once more before settling
      if (staleGen !== startedGen) return // an event was marked mid-flight (debounced flush pending): stay stale, this landing may predate it
      stale = false
      attempts = 0
      opts.onLanded?.()
    })
  }

  function scheduleRetry() {
    clearRetry()
    if (!stale || busy()) return
    timer = setTimeout(() => {
      timer = null
      // Hidden / offline do not poll: becoming visible / the `online` event catches up (below) with a fresh backoff.
      if (document.visibilityState === 'hidden' || !isOnline()) return
      if (!stale || busy()) return
      flush()
    }, attempts < RETRY_DELAYS_MS.length ? RETRY_DELAYS_MS[attempts++] : REPEAT_DELAY_MS)
  }

  function catchUp() {
    if (!stale || busy()) return
    attempts = 0
    flush()
  }
  const onOnline = () => catchUp()
  window.addEventListener('online', onOnline)
  const offVisible = onPageVisibilityChange((state) => { if (state === 'visible') catchUp() })

  return {
    markStale() { stale = true; staleGen++; attempts = 0; clearRetry() },
    flush,
    dispose() {
      disposed = true
      clearRetry()
      window.removeEventListener('online', onOnline)
      offVisible()
    },
  }
}
