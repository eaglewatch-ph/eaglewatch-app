// lib/ui/safe-refresh.ts
'use client'

// `router.refresh()` that cannot hard-reload the page. On Next 16.4.3 a refresh whose own request fails is treated as non-recoverable and becomes an
// MPA navigation (node_modules/next/dist/client/components/render-tree.js, exit case 2): the page reloads, the service worker (app/sw.ts) serves
// /offline when the network is down, and whatever the user had typed into a form is lost. So the refresh is only issued once a tiny probe says the
// server is reachable. Unreachable: nothing is refreshed (the page, and the user's edits, stay as they are), and — unless the caller asked for a silent
// background refresh — a toast says so and offers Retry; the refresh is also tried again once when the browser reports it is back online.
// A probe that passes and a refresh that then fails anyway (the connection dropping in between) is a window of a few hundred ms we cannot close.
//
// The browser being offline is the app's offline bar's job (components/offline/OfflineBanner.tsx, mounted once in app/dashboard/layout.tsx): while
// navigator says offline no toast is shown (and one that is open is dismissed), but the refresh is still re-tried when the browser reports online.
// Outside /dashboard there is no bar and no Toaster: the helper never hard-reloads there either (unreachable = nothing happens, the page stays),
// but a non-silent caller there would toast into nothing, so a future caller there must mount a Toaster itself (no such caller exists today).
//
// An OWED refresh survives the unmount of the instance that owed it (a dialog closes after a failed save): the instance still dismisses its toast and
// removes its listeners (nothing happens after unmount), but leaves a module-level "owed" flag. components/offline/SafeRefreshSettler.tsx, mounted
// once in app/dashboard/layout.tsx, settles it with ONE silent refresh (now, then on `online` / the tab becoming visible, and on a backoff (5 s, 15 s, then every 60 s) while the tab is visible and the browser online, until it succeeds); with
// no settler mounted (outside /dashboard) the next instance that mounts settles it. noteServerReached() also reports the flag (and clears it).
//
// A caller that shows a pending state passes its `startTransition` (`startTransition` option): the refresh and `onRefreshed` then run inside it, so its
// `isPending` spans the probe AND the refreshed rows landing (code after an `await` is otherwise outside the caller's transition).
//
// New recovery refreshes after a rejected action (house rule h34) go through this helper, never a bare `router.refresh()`.

import { useCallback, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { isOnline } from '@/lib/offline/use-online-status'
import { onPageVisibilityChange } from '@/lib/ui/use-page-visible'

export const PING_URL = '/api/public/ping'
export const PROBE_TIMEOUT_MS = 4000
export const SAFE_REFRESH_TOAST_ID = 'safe-refresh-offline'
/** Fixed wording (house rule S): never a caught value's text. Neutral: it is true for a form, a Reload panel or any other caller. */
export const OFFLINE_TOAST_TEXT = "Can't reach the server — nothing was lost. Try again when you're back online."
/** For a caller with unsaved edits on screen (pass as `message`). */
export const UNSAVED_EDITS_TOAST_TEXT = "Can't reach the server — your changes are still here. Save again once you're back online."

// Module-level, shared by every hook instance on the page (Settings mounts two: the silent focus refresh and the form / Reload panel; they share one toast id).
// `successGen` counts the moments the server was seen to answer; a probe that started before the latest one and failed is stale and is dropped.
let successGen = 0
// Each reset drops the instance's toast flag and armed retry and answers whether it OWED a recovery refresh (a toast shown, an online retry armed,
// or a NON-silent refresh still in flight whose failure would now be dropped).
const instanceResets = new Set<() => boolean>()
// A refresh an UNMOUNTED instance owed (toast shown, online retry armed, or refresh in flight when it unmounted): see useSettleOwedRefresh.
let owedHandoff = false
const owedListeners = new Set<() => void>()
let settlersMounted = 0
let settling: Promise<boolean> | null = null
function handOffOwedRefresh() { owedHandoff = true; owedListeners.forEach((l) => l()) }

/** Settle the handed-off owed refresh with ONE silent refresh through `refresh`; true once it ran. Shared (single-flight) by every caller. */
function settleOwed(refresh: (opts?: SafeRefreshOptions) => Promise<SafeRefreshResult>): Promise<boolean> {
  if (!owedHandoff) return Promise.resolve(false)
  if (settling) return settling
  const p: Promise<boolean> = refresh({ silent: true }).then((r) => {
    // 'refreshed' already cleared the flag (the probe passing calls noteServerReached); a cancelled or unreachable attempt leaves it owed.
    if (r === 'refreshed') owedHandoff = false
    return r === 'refreshed'
  }).finally(() => { if (settling === p) settling = null })
  settling = p
  return p
}

/**
 * The server answered: dismiss the connection-lost toast, make every probe that started earlier and then failed drop its result (no toast, no
 * listener) and let every mounted instance drop its armed `online` retry. Call it after a server action RETURNS any result (ok or a returned
 * error both prove the server was reached), never on a rejection. The hook itself calls it when a probe passes.
 *
 * Returns true when a recovery refresh was OWED: some instance had the toast up, an online retry armed or a refresh in flight (the rejected save it
 * stood for may have committed), or an instance that owed one has since unmounted (the handed-off flag, cleared here). Dropping that is only safe when the returned result itself revalidated the page (an ok write); after a returned
 * error, or an ok that wrote nothing and revalidated nothing, the caller must run its `refresh()` when this returns true.
 */
export function noteServerReached(): boolean {
  successGen++
  toast.dismiss(SAFE_REFRESH_TOAST_ID)
  let owed = false
  instanceResets.forEach((reset) => { if (reset()) owed = true })
  if (owedHandoff) { owed = true; owedHandoff = false }
  return owed
}

export type SafeRefreshResult = 'refreshed' | 'unreachable' | 'cancelled' | 'skipped'
export type SafeRefreshOptions = {
  silent?: boolean
  message?: string
  /**
   * A caller-owned deferral, read from LIVE state the moment the probe settles, on EVERY path (the first probe, the toast's Retry, the `online`
   * retry): true = this must not refresh now (e.g. a dialog is open and fresh props would wipe what is being typed). Nothing is refreshed, no toast
   * is shown or armed and this instance's own toast / retry are dropped: the result is 'skipped' and the refresh stays OWED to the caller, who
   * calls refresh() again when the guard lifts. Overlapping calls: a joiner without a guard lifts it, two guards both have to say skip.
   */
  skipIf?: () => boolean
  /** Called right after `router.refresh()` ran, on any path (the promise only reports the first attempt; a Retry / `online` retry lands later). */
  onRefreshed?: () => void
  /**
   * The caller's `startTransition` (from its `useTransition`). The refresh and `onRefreshed` run INSIDE it, so the caller's `isPending` spans the
   * whole round trip (probe + the refreshed rows landing) instead of ending when the probe's await does: React no longer treats code after an
   * `await` as part of the transition. Optional: a caller that passes none gets the refresh and callback run directly, as before. Overlapping calls
   * that each pass one nest them (every caller's pending state is held). Not used on the unreachable path (nothing is refreshed).
   */
  startTransition?: TransitionStarter
}
/** The shape of React's `startTransition`: runs `cb` as part of a transition (ours is synchronous: no await inside). */
export type TransitionStarter = (cb: () => void) => void

/** True when the server answered the ping in time. Offline (navigator) never even tries the network. Never throws. */
export async function probeReachable(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // Inside the try so a throwing `isOnline` resolves false too; the timer only starts once the browser says it is online.
    if (!isOnline()) return false
    const ctrl = new AbortController()
    timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS)
    const res = await fetch(PING_URL, { cache: 'no-store', signal: ctrl.signal })
    return res.ok
  } catch {
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Returns `refresh(opts?)`: probe, then `router.refresh()` when reachable ('refreshed') or do nothing when not ('unreachable'). Calls overlapping
 * in time share one probe and one refresh (single-flight): a later non-silent call upgrades a silent one in flight. A result that lands after the
 * hook unmounted is dropped ('cancelled': no refresh, no toast, no listener); a non-silent call MADE after the unmount returns 'cancelled' at once and hands the owed refresh to the settler. A call never joins a probe that started before the latest
 * `noteServerReached()` (that probe's failure would be dropped as stale, taking the call with it): it starts its own.
 * `{ silent: true }` (background refreshes, e.g. on tab focus) shows no toast and arms no listener. Otherwise, unreachable arms a one-shot retry on
 * the window `online` event and, while the browser says it is online (a server problem; offline is the offline bar's), shows the connection-lost
 * toast (one, by id; `message` overrides its fixed text) with Retry and a close button. The toast is dismissed by a later successful refresh, when
 * the browser goes offline (the bar takes over, the `online` retry stays armed) and on unmount, which also removes the listeners; an instance that
 * unmounts while it owed a refresh hands it off (module flag) to the settler / the next instance instead of dropping it (useSettleOwedRefresh).
 * Coordination across instances is module-level: a probe that fails after any instance saw the server answer since it started is dropped
 * ('cancelled'). After a server action returns (ok or a returned error), call `noteServerReached()` so a toast the user followed ("Save again")
 * does not outlive the save and the armed `online` retry is dropped; it returns whether a recovery refresh was owed, and a caller whose result did
 * NOT revalidate the page (a returned error) runs `refresh()` itself when it did.
 * `skipIf` / `onRefreshed` (see SafeRefreshOptions): a caller that must not refresh while something is open owes the refresh itself and tracks it
 * with `onRefreshed`; the guard holds on every path, including a probe already in flight and the later Retry / `online` retries.
 */
export function useSafeRefresh(): (opts?: SafeRefreshOptions) => Promise<SafeRefreshResult> {
  const router = useRouter()
  const routerRef = useRef(router)
  const offRef = useRef<(() => void) | null>(null)
  const shownRef = useRef(false)
  const mountedRef = useRef(false)
  // True only between the unmount cleanup and a re-mount: a call before the first mount effect (a child's effect runs before its parent's) is not "after unmount".
  const unmountedRef = useRef(false)
  // `gen`: successGen when the probe started. A probe from before the latest noteServerReached() is not joined (see refresh()).
  const inflightRef = useRef<{ promise: Promise<SafeRefreshResult>; req: { silent: boolean; message: string; skipIf?: () => boolean; onRefreshed?: () => void; transitions: TransitionStarter[] }; gen: number } | null>(null)
  useEffect(() => { routerRef.current = router }) // no deps: always the latest router

  const disarm = useCallback(() => { offRef.current?.(); offRef.current = null }, [])

  const refresh = useCallback(function refresh(opts: SafeRefreshOptions = {}): Promise<SafeRefreshResult> {
    const silent = opts.silent === true
    const message = opts.message ?? OFFLINE_TOAST_TEXT
    // Called on an instance that already unmounted (a row action whose row the optimistic move removed, a dialog closed mid-action): its result would be
    // dropped as 'cancelled' and nobody would run the refresh, so a non-silent request is handed to the settler now. Checked here, not after the probe: an
    // instance that unmounts MID-probe was already handed off by its cleanup.
    if (unmountedRef.current) {
      if (!silent) handOffOwedRefresh()
      return Promise.resolve('cancelled')
    }
    const cur = inflightRef.current
    // Join only a probe of the CURRENT generation. One that started before the server last answered (noteServerReached) will drop its failure as
    // stale ('cancelled'), so a refresh that joined it would be lost with it: the caller (a recovery refresh owed after a returned error) needs a
    // probe of its own. The older probe stays harmless: if it fails it is dropped, if it passes it refreshes too.
    if (cur && cur.gen === successGen) {
      if (!silent) { cur.req.silent = false; cur.req.message = message }
      const a = cur.req.skipIf, b = opts.skipIf
      cur.req.skipIf = a && b ? () => a() && b() : undefined
      if (opts.startTransition && !cur.req.transitions.includes(opts.startTransition)) cur.req.transitions.push(opts.startTransition)
      if (opts.onRefreshed) { const prev = cur.req.onRefreshed, next = opts.onRefreshed; cur.req.onRefreshed = () => { prev?.(); next() } }
      return cur.promise
    }
    const req: { silent: boolean; message: string; skipIf?: () => boolean; onRefreshed?: () => void; transitions: TransitionStarter[] } = {
      silent, message, skipIf: opts.skipIf, onRefreshed: opts.onRefreshed, transitions: opts.startTransition ? [opts.startTransition] : [],
    }
    // Every re-run (Retry, `online`) keeps the caller's guard, callback and transition (a Retry long after the first tap just starts a fresh one).
    const again = () => refresh({ message: req.message, skipIf: req.skipIf, onRefreshed: req.onRefreshed, startTransition: req.transitions[0] })
    const gen = successGen
    const settle = async (): Promise<SafeRefreshResult> => {
      const startedAtGen = successGen
      const reachable = await probeReachable()
      if (!mountedRef.current) return 'cancelled'
      // The caller's deferral, decided now (no await before router.refresh() below): the refresh stays owed to the caller. The server answered or
      // not, our toast / armed retry stand for nothing the caller still wants shown.
      if (req.skipIf?.()) {
        if (shownRef.current) { toast.dismiss(SAFE_REFRESH_TOAST_ID); shownRef.current = false }
        disarm()
        return 'skipped'
      }
      if (reachable) {
        // Dismisses whoever showed the toast and disarms every instance (the refresh below covers the whole page).
        noteServerReached()
        const run = () => {
          // bare-refresh-ok: this IS the helper: the refresh is only issued after the probe above passed
          routerRef.current.refresh()
          req.onRefreshed?.()
        }
        // Inside the callers' transitions (nested when several joined), so their isPending holds until the refreshed rows land.
        req.transitions.reduceRight<() => void>((inner, start) => () => start(inner), run)()
        return 'refreshed'
      }
      // The server answered some other probe (or action) after this one started: this failure is stale.
      if (successGen !== startedAtGen) return 'cancelled'
      if (!req.silent) {
        if (isOnline()) {
          shownRef.current = true
          // duration Infinity: the toast stays until Retry works, the connection returns, or the user closes it (closeButton: the dashboard
          // Toaster has none). Retry preventDefaults sonner's close-on-action so the toast survives a Retry that fails again.
          toast.error(req.message, {
            id: SAFE_REFRESH_TOAST_ID,
            duration: Infinity,
            closeButton: true,
            action: { label: 'Retry', onClick: (e) => { e.preventDefault(); void again() } },
          })
        } else if (shownRef.current) {
          toast.dismiss(SAFE_REFRESH_TOAST_ID); shownRef.current = false
        }
        if (!offRef.current) {
          const onOnline = () => { disarm(); void again() }
          const onOffline = () => { if (shownRef.current) { toast.dismiss(SAFE_REFRESH_TOAST_ID); shownRef.current = false } }
          window.addEventListener('online', onOnline)
          window.addEventListener('offline', onOffline)
          offRef.current = () => { window.removeEventListener('online', onOnline); window.removeEventListener('offline', onOffline) }
        }
      }
      return 'unreachable'
    }
    const promise: Promise<SafeRefreshResult> = settle().finally(() => { if (inflightRef.current?.promise === promise) inflightRef.current = null })
    inflightRef.current = { promise, req, gen }
    return promise
  }, [disarm])

  useEffect(() => {
    mountedRef.current = true
    unmountedRef.current = false
    const reset = () => {
      // A silent in-flight refresh (a background / focus refresher) stands for no rejected save: it is not owed.
      const owed = shownRef.current || offRef.current !== null || (inflightRef.current !== null && !inflightRef.current.req.silent)
      disarm(); shownRef.current = false
      return owed
    }
    instanceResets.add(reset)
    // With no settler mounted (outside /dashboard) the first instance to mount settles a refresh an unmounted one left owed, silently.
    if (owedHandoff && settlersMounted === 0) void settleOwed(refresh)
    return () => {
      instanceResets.delete(reset)
      mountedRef.current = false
      unmountedRef.current = true
      // Hand the owed refresh off BEFORE the listeners go: this instance's own result will be dropped ('cancelled'), nobody else will run it.
      // A SILENT refresh in flight (a background / focus refresher) stands for no rejected save: dropping it is right, handing it off would
      // refresh the page the user just navigated to and could later flag a save as "reloaded".
      if (shownRef.current || offRef.current !== null || (inflightRef.current !== null && !inflightRef.current.req.silent)) handOffOwedRefresh()
      disarm()
      if (shownRef.current) { toast.dismiss(SAFE_REFRESH_TOAST_ID); shownRef.current = false }
    }
  }, [disarm, refresh])

  return refresh
}

/** Delays between re-attempts of a handed-off refresh while the tab is visible and the browser says it is online (a server that came back without an `online` event); the last one repeats until it settles. */
export const SETTLE_BACKOFF_MS = [5_000, 15_000, 60_000] as const

/**
 * The settler behind components/offline/SafeRefreshSettler.tsx (mount ONE per page that has a Toaster-less shell; app/dashboard/layout.tsx does).
 * Settles the refresh an unmounted instance left owed with ONE silent refresh: right away when it is handed off, then on window `online` and when
 * the tab becomes visible, and, while the tab is visible and the browser online (the server was down but the browser never went offline, so no
 * `online` event will come), on a backoff (SETTLE_BACKOFF_MS: 5 s, 15 s, then every 60 s for as long as it is still owed, visible and online). Hidden / offline do not poll: their own trigger restarts it.
 * An attempt that ends 'cancelled' (it joined a probe that started before the server last answered) counts as failed and is retried the same way.
 * The backoff is cleared when it settles and on unmount. Silent: no toast, no listener of the hook's own. While a settler is mounted, newly
 * mounting instances leave the flag alone (no double refresh).
 */
export function useSettleOwedRefresh(): void {
  const refresh = useSafeRefresh()
  useEffect(() => {
    settlersMounted++
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let step = 0
    const stopTimer = () => { if (timer !== null) { clearTimeout(timer); timer = null } }
    const visible = () => document.visibilityState === 'visible'
    const run = async (): Promise<void> => {
      const settled = await settleOwed(refresh)
      if (disposed) return
      if (settled || !owedHandoff) { step = 0; stopTimer(); return }
      // Still owed. Hidden / offline have their own triggers (visibilitychange, online); a tab that is up and online has none.
      if (timer !== null || !visible() || !isOnline()) return
      timer = setTimeout(() => { timer = null; if (visible()) void run() }, SETTLE_BACKOFF_MS[Math.min(step++, SETTLE_BACKOFF_MS.length - 1)])
    }
    // A trigger (hand-off, online, visible) starts the backoff over.
    const attempt = () => { stopTimer(); step = 0; void run() }
    owedListeners.add(attempt)
    window.addEventListener('online', attempt)
    const offVisible = onPageVisibilityChange((state) => { if (state === 'visible') attempt() })
    attempt() // a refresh handed off before this mounted
    return () => {
      disposed = true
      stopTimer()
      settlersMounted--
      owedListeners.delete(attempt)
      window.removeEventListener('online', attempt)
      offVisible()
    }
  }, [refresh])
}
