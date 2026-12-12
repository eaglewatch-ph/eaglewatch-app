// lib/datetime/today-context.tsx
'use client'

// A server-computed "today" (PHT calendar date, `todayPHT()`), handed down
// through context so a deeply-nested client component can seed a
// useState/useMemo initializer without calling todayPHT() (i.e. Date.now())
// itself at render time.
//
// WHY THIS EXISTS. `useState(init?.date_submitted ?? todayPHT())` in the four
// guard-request forms (RequestConsecutiveDayOffForm, RequestSwapDayOffForm,
// RequestTransferForm, RequestVacationLeaveForm) seeds a real business record
// — `guard_requests.date_submitted` — off the DEVICE clock. These forms are
// filed by guards and supervisors from phones in the field, where a skewed
// clock is routine, not a hydration edge case (most of these forms never
// SSR at all — they mount inside a click-opened modal). The fix is the same
// shape as `nowMs` threaded into DARForm from its server page.tsx: read the
// clock ONCE, on the server, and hand the value down.
//
// <TodayProvider> is mounted once in app/dashboard/layout.tsx (a Server
// Component covering every /dashboard route — guard, SA, supervisor and
// admin portals alike), fed `todayPHT()` computed there. A context, not a
// prop threaded through every intermediate wrapper (RequestPanel,
// FileRequestShortcut, GuardRequestsRowActions' ReviseFormSwitch, and
// whatever the next caller turns out to be) — the same choice this codebase
// already made for `tableDensity` (see DisplayPrefsProvider), for the same
// reason: the value is route-wide, not specific to any one component's
// props contract.
//
// useToday() THROWS outside a provider rather than silently falling back to
// a fresh todayPHT() read — a silent fallback would defeat the point (it
// would look fixed and still read the device clock the one time the
// provider is missing, e.g. a new route added outside app/dashboard/layout.tsx).

//
// IT MUST ALSO ROLL OVER AT MIDNIGHT. A layout does not re-render on
// client-side navigation, so a value fixed at the first page load goes stale
// in a tab (or the installed PWA) left open overnight: every form opened the
// next morning would default to yesterday. So after mount the provider
// advances the SERVER's clock by the time elapsed on the device —
// `serverNowMs + (Date.now() - deviceNowAtMount)`. Only a device DIFFERENCE is
// used, so a phone clock that is days off still lands on the server's day.
// The first render is exactly `today`, so SSR and hydration agree.
//
// CLOCK-SKEW BANNER (PR5 of the clock follow-ups backlog). This provider is
// also the single measurement point for "is this device's clock actually
// wrong" — `useServerClockOffsetMs()` / `useConfirmedClockSkewMs()` below,
// consumed by <ClockSkewBanner>. The RSC `nowMs` prop above is handed to us
// ONCE per server render (React cache()'d — lib/datetime/request-now.ts), so
// it is cheap evidence of skew but NOT reliable proof: a bfcache / Next
// router-cache replay can hand back a stale `nowMs` from a render that
// happened minutes or hours ago, which LOOKS like a huge skew even on a
// perfectly accurate device. So the raw `nowMs - Date.now()` anchor is only
// ever used (a) to keep the midnight-rollover tick working exactly as before,
// and (b) as the trigger to go CONFIRM the real offset against
// app/api/time/route.ts — a live round trip (lib/datetime/skew.ts's RTT
// midpoint). Only a CONFIRMED read ever reaches the banner
// (useConfirmedClockSkewMs()); the raw anchor never does.
//
// The Sentry `clock_skew` tag follows the same rule (lib/monitoring/clock-skew-tag.ts, issue #2204): a skewed-looking
// but still unconfirmed anchor is tagged 'unconfirmed', never as a bucket. Mount / refresh and a bfcache pageshow were
// the only moments a confirm was tried, so a phone that mounted with no signal stayed unconfirmed for as long as the
// page lived. A confirm is therefore also retried when the connection returns (`online`) and when the tab becomes
// visible again, but only while the latest reading is still a skewed one that is unconfirmed or whose confirmation is
// older than CONFIRM_COOLDOWN_MS, or while the stored measurement is due or contradicted by a fine anchor (see clock-offset-storage.ts: a fine clock
// confirms at most once a day, and a failed confirm is retried by these same events).

import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { phtDateOf } from '@/lib/datetime/pht'
import { confirmOffsetMs, skewSeverity } from '@/lib/datetime/skew'
import { CLOCK_OFFSET_REFRESH_MS, clockOffsetRefreshDue, persistClockOffset, readPersistedClockOffset } from '@/lib/datetime/clock-offset-storage'
import { tagClockSkew } from '@/lib/monitoring/clock-skew-tag'

const TodayContext = createContext<string | null>(null)
// `null` here doubles as "no provider" AND "no measurement yet" — both are
// legitimately "nothing to show" for every consumer, so no sentinel is needed
// (contrast with TodayContext, where useToday() must tell the two apart).
const ClockStoreContext = createContext<ClockStore | null>(null)

// The two offsets live in a store, not in provider state: the provider wraps
// every dashboard page and measures on mount, while later parts of the page
// are still streaming in. A new context value at that moment makes React
// client-render every Suspense boundary not yet revealed, leaving the server
// copy parked as duplicate DOM (see lib/ui/keyed-registry.ts). With a store
// only the hooks below re-render.
type ClockOffsets = {
  /** Best estimate of server-minus-device clock offset (ms). */
  bestOffsetMs: number | null
  /** The offset from a CONFIRMED app/api/time round trip. */
  confirmedOffsetMs: number | null
}
type ClockStore = {
  get: () => ClockOffsets
  set: (next: Partial<ClockOffsets>) => void
  subscribe: (listener: () => void) => () => void
}
function createClockStore(): ClockStore {
  let offsets: ClockOffsets = { bestOffsetMs: null, confirmedOffsetMs: null }
  const listeners = new Set<() => void>()
  return {
    get: () => offsets,
    set(next) {
      const merged = { ...offsets, ...next }
      if (merged.bestOffsetMs === offsets.bestOffsetMs && merged.confirmedOffsetMs === offsets.confirmedOffsetMs) return
      offsets = merged
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
const TICK_MS = 60_000
// A persistently skewed device re-anchors 'warn' on EVERY (today, nowMs)
// re-render (router.refresh() / revalidatePath() hand the layout a fresh
// getRequestNow() pair, same as a brand-new mount) — without a cooldown that
// is a confirm round trip to app/api/time/route.ts on every single one. A
// confirm younger than this is trusted as-is instead of re-fetched; the
// bfcache pageshow path (below) stays unconditional regardless of cooldown,
// because THAT trigger means the whole page — including this cached value —
// was frozen and may be arbitrarily stale.
const CONFIRM_COOLDOWN_MS = 5 * 60_000

// How far the device wall clock and the monotonic clock may disagree about the time since a confirm before the wall
// clock is taken to have been changed (a guard fixing the date in Settings). performance.now() does not follow clock
// corrections, so a jump shows up as a gap between the two. The tolerance absorbs timer rounding and a little drift;
// a monotonic clock that pauses while the device sleeps only costs one extra round trip on wake.
const CLOCK_JUMP_TOLERANCE_MS = 60_000

/** When a confirm landed: the device wall clock (Date.now) and the monotonic clock (performance.now), side by side. */
type ConfirmStamp = { wall: number; mono: number }

/**
 * Is a confirm still inside the cooldown? The stamp's wall time comes from the DEVICE clock, which is the very thing
 * being confirmed: a guard who corrects an AHEAD clock moves it BACKWARDS. A negative wall elapsed time is the plain
 * case (treat as stale), but a correction smaller than the real time since the confirm still reads as a small positive
 * elapsed ("confirmed a minute ago" after a 7-minute-ahead clock was fixed 8 minutes later). So the wall elapsed time is
 * also checked against the monotonic one: when they disagree by more than CLOCK_JUMP_TOLERANCE_MS the clock jumped and
 * the confirm is stale. `windowMs` is how young the confirm must be (the re-render cooldown by default; the daily refresh window
 * when a confirm from this page life stands in for a stored measurement that storage could not keep).
 */
function withinConfirmCooldown(stamp: ConfirmStamp | null, windowMs: number = CONFIRM_COOLDOWN_MS): boolean {
  if (stamp == null) return false
  const elapsed = Date.now() - stamp.wall
  if (elapsed < 0) return false
  if (Math.abs(elapsed - (performance.now() - stamp.mono)) > CLOCK_JUMP_TOLERANCE_MS) return false
  return elapsed < windowMs
}

// A /api/time round trip longer than this is not worth trusting, and not worth waiting for. (1) A request that hangs
// (weak signal) would otherwise hold the in-flight guard and drop every later online / visible event. (2) The RTT-midpoint
// estimate is off by up to half the round trip: a reply handled minutes after t0 (phone asleep, page frozen with the
// request open) would "confirm" a wrong offset and tag it as a confirmed bucket. Both degrade to "unconfirmed", so the
// next event can retry. A healthy round trip is well under a second, even on a bad mobile link.
const API_TIME_MAX_RTT_MS = 10_000

type ApiTimeBody = { nowMs: number }

function isApiTimeBody(data: unknown): data is ApiTimeBody {
  return (
    typeof data === 'object' &&
    data !== null &&
    typeof (data as { nowMs?: unknown }).nowMs === 'number'
  )
}

/**
 * One round trip to app/api/time/route.ts, RTT-midpoint estimated. Resolves
 * `null` (never rejects) on ANY failure — network error, non-OK status, a
 * non-JSON body (an auth redirect's HTML, say), or a JSON body missing
 * `nowMs` — so a failed confirmation always degrades to "stay unconfirmed,
 * no banner", never a thrown error into the caller's effect.
 */
async function measureViaApiTime(): Promise<number | null> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), API_TIME_MAX_RTT_MS)
  try {
    const t0 = Date.now()
    const res = await fetch('/api/time', { cache: 'no-store', signal: ac.signal })
    if (!res.ok) return null
    const data: unknown = await res.json()
    if (!isApiTimeBody(data)) return null
    const t1 = Date.now()
    // Also covers a timer that never fired because the page was frozen mid-request. A negative span (the device
    // clock moved during the request) cannot be trusted either.
    if (t1 - t0 > API_TIME_MAX_RTT_MS || t1 < t0) return null
    return confirmOffsetMs({ t0, t1, serverNowMs: data.nowMs })
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export function TodayProvider({
  today,
  nowMs,
  children,
}: {
  /** `todayPHT()`, computed server-side in app/dashboard/layout.tsx. */
  today: string
  /** The same server render's `Date.now()` — the anchor the provider advances
   *  from after mount, so `today` rolls over at PHT midnight. */
  nowMs: number
  children: React.ReactNode
}) {
  const [current, setCurrent] = useState(today)
  // Created once. Reads go through clock.get(), so the midnight tick's
  // interval and the mount effect below always see the LATEST offsets, never
  // a stale closure over an earlier render.
  const [clock] = useState(createClockStore)
  const setBestOffsetMs = (value: number | null) => clock.set({ bestOffsetMs: value })
  const setConfirmedOffset = (value: number | null) => clock.set({ confirmedOffsetMs: value })
  // Device Date.now() + performance.now() at the moment the last successful confirm landed —
  // the cooldown clock for CONFIRM_COOLDOWN_MS above.
  const lastConfirmedAtRef = useRef<ConfirmStamp | null>(null)

  const mountedRef = useRef(true)
  // Out-of-order guard: a pageshow re-measure firing while the mount-time
  // confirm is still in flight (or vice versa) must not let the SLOWER
  // response overwrite the result of a request that started later.
  const requestSeqRef = useRef(0)
  // The seq of the confirm currently awaiting its response (null when none); see reconfirmIfStale().
  const inFlightSeqRef = useRef<number | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  function confirmViaApiTime() {
    const seq = ++requestSeqRef.current
    measureViaApiTime().then((confirmed) => {
      if (confirmed == null) return // unconfirmed — leave the banner off
      if (!mountedRef.current) return
      if (seq !== requestSeqRef.current) return // superseded by a newer request
      setBestOffsetMs(confirmed)
      setConfirmedOffset(confirmed)
      lastConfirmedAtRef.current = { wall: Date.now(), mono: performance.now() }
      // Every successful confirm is the day's measurement, kept for a later OFFLINE open (useShellFreshToday needs the
      // offset when a confirm cannot run) whatever its size: a few minutes decide the date near PHT midnight.
      persistClockOffset(confirmed, lastConfirmedAtRef.current.wall)
      tagClockSkew(confirmed, true)
    }).finally(() => {
      if (inFlightSeqRef.current === seq) inFlightSeqRef.current = null
    })
    inFlightSeqRef.current = seq
  }

  // A confirm is wanted for the stored measurement when it is due (none stored, or over 24 h old: clockOffsetRefreshDue), or
  // when it contradicts the live reading: no confirmed reading, an anchor that reads fine, and a stored offset of 'warn'
  // size (the phone clock was corrected since that confirm; the anchor alone cannot be trusted to overwrite it).
  // Storage can be blocked (private mode, quota): nothing is ever stored then, so a successful confirm from THIS page life,
  // under a day old and with the wall clock agreeing with the monotonic one, stands in for the stored measurement. Without
  // it every re-render / online / visible event would pay a round trip.
  function storedMeasurementNeedsConfirm(): boolean {
    const nowMs = Date.now()
    if (clockOffsetRefreshDue(nowMs) && !withinConfirmCooldown(lastConfirmedAtRef.current, CLOCK_OFFSET_REFRESH_MS)) return true
    const { bestOffsetMs, confirmedOffsetMs } = clock.get()
    if (confirmedOffsetMs != null || bestOffsetMs == null || skewSeverity(bestOffsetMs) !== 'ok') return false
    const stored = readPersistedClockOffset(nowMs)
    return stored != null && skewSeverity(stored) === 'warn'
  }

  // `online` / tab-visible: retry the confirm when the stored measurement needs one (e.g. the mount-time confirm failed
  // offline), or when the latest reading is still a skewed one that is unconfirmed, or confirmed but older than the cooldown.
  // Never when the clock reads fine and the measurement is fresh and consistent, never inside the cooldown, never while a
  // current request is already in flight.
  function reconfirmIfStale() {
    if (!mountedRef.current) return
    const { bestOffsetMs, confirmedOffsetMs } = clock.get()
    const inFlight = inFlightSeqRef.current != null && inFlightSeqRef.current === requestSeqRef.current
    if (inFlight) return
    // A due or contradicted measurement (the mount-time confirm failed offline) is retried too.
    if (storedMeasurementNeedsConfirm()) {
      if (!withinConfirmCooldown(lastConfirmedAtRef.current)) confirmViaApiTime()
      return
    }
    // The latest reading is unconfirmed when nothing ever confirmed, or when a newer anchor replaced the confirmed value
    // (a re-render's 'warn' anchor whose confirm then failed) — an older confirmed 'ok' must not hide that.
    if (confirmedOffsetMs == null || bestOffsetMs !== confirmedOffsetMs) {
      if (bestOffsetMs == null || skewSeverity(bestOffsetMs) !== 'warn') return
    } else {
      if (skewSeverity(confirmedOffsetMs) !== 'warn') return
      if (withinConfirmCooldown(lastConfirmedAtRef.current)) return
    }
    confirmViaApiTime()
  }

  useEffect(() => {
    setCurrent(today) // a router.refresh() re-render brings a fresh server pair

    // A router.refresh() / revalidatePath() re-render hands this effect a
    // FRESH (today, nowMs) pair — same shape as a brand-new mount — so this
    // runs again on every one of those, not just once. Three outcomes:
    const anchor = nowMs - Date.now() // server clock minus device clock
    const freshlyOk = skewSeverity(anchor) === 'ok'
    const confirmRecently =
      clock.get().confirmedOffsetMs != null &&
      withinConfirmCooldown(lastConfirmedAtRef.current)

    if (freshlyOk) {
      // (1) STICKY-CONFIRMED-SKEW FIX: the fresh anchor says the clock is
      // fine NOW (the guard fixed it, or the earlier reading was a stale
      // bfcache/router-cache false alarm) — clear any confirmed 'warn' value
      // left over from an earlier render, or the banner would never clear.
      // Also bump the request sequence so a confirm still in flight from
      // that earlier render can't land afterwards and resurrect it.
      requestSeqRef.current++
      setBestOffsetMs(anchor)
      setConfirmedOffset(null)
      tagClockSkew(anchor, false)
      // The anchor never writes or removes the stored offset: an offline shell carries a stale nowMs, so a behind clock
      // can agree with it by coincidence. Only a server confirm does, and one is due when nothing is stored or the stored
      // measurement is over 24 h old, or when a fresh 'warn'-size stored offset contradicts this fine anchor (the clock was
      // corrected since); offline it fails and the stored value stays. Same cooldown as the skewed case.
      if (storedMeasurementNeedsConfirm() && !confirmRecently) confirmViaApiTime()
    } else if (confirmRecently) {
      // (2) CONFIRM COOLDOWN: still skewed, but we confirmed it inside the
      // last CONFIRM_COOLDOWN_MS — reuse that reading instead of paying for
      // another round trip on every re-render a persistently bad clock
      // produces. The bfcache pageshow handler below is NOT gated by this.
      setBestOffsetMs(clock.get().confirmedOffsetMs)
      tagClockSkew(clock.get().confirmedOffsetMs as number, true)
    } else {
      // (3) Looks skewed and either never confirmed or the cooldown has
      // elapsed — go confirm for real.
      setBestOffsetMs(anchor)
      tagClockSkew(anchor, false) // severity 'warn' here: tagged 'unconfirmed', the anchor bucket goes to clock_skew_anchor
      confirmViaApiTime()
    }

    const tick = () => {
      const offset = clock.get().bestOffsetMs ?? 0
      setCurrent(phtDateOf(new Date(Date.now() + offset).toISOString()))
    }
    const id = setInterval(tick, TICK_MS)
    return () => clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- confirmViaApiTime closes over stable refs only
  }, [today, nowMs])

  // bfcache restore (`event.persisted === true`): the whole page — including
  // this provider's state — was frozen and resumed, so any anchor-derived
  // offset is exactly as stale as the frozen tab. Re-measure unconditionally
  // (don't gate on severity: a confirmed "it's fine now" is what clears a
  // previously-shown banner too). A normal same-tab pageshow on first load is
  // NOT persisted and must not re-fetch.
  useEffect(() => {
    function onPageShow(e: PageTransitionEvent) {
      if (e.persisted) confirmViaApiTime()
    }
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- confirmViaApiTime closes over stable refs only
  }, [])

  // Connection back / tab foregrounded: a skewed reading that never confirmed (offline at mount) or whose confirmation
  // has gone stale gets another try. Clock reads stay in the handler (invariant a5), never in render.
  useEffect(() => {
    function onOnline() {
      reconfirmIfStale()
    }
    function onVisibilityChange() {
      if (document.visibilityState === 'visible') reconfirmIfStale()
    }
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reconfirmIfStale closes over stable refs / the store only
  }, [])

  return (
    <TodayContext.Provider value={current}>
      <ClockStoreContext.Provider value={clock}>
        {children}
      </ClockStoreContext.Provider>
    </TodayContext.Provider>
  )
}

/**
 * The server-computed PHT calendar date for "today", for a client
 * component's useState/useMemo initializer. Every /dashboard route has a
 * provider (mounted in app/dashboard/layout.tsx) — a route rendered outside
 * that layout has no business seeding a submitted-date field this way.
 */
export function useToday(): string {
  const value = useContext(TodayContext)
  if (value == null) {
    throw new Error(
      'useToday() called outside <TodayProvider> — every /dashboard route has one via app/dashboard/layout.tsx',
    )
  }
  return value
}

/**
 * Current best estimate of server-minus-device clock offset (ms). `null`
 * before mount and outside a `<TodayProvider>` — unlike `useToday()`, this
 * does NOT throw, because it exists to detect the very condition (a wrong
 * clock) that would make a thrown error unhelpful here. Before any
 * measurement confirms, this is the raw RSC anchor (`nowMs - Date.now()`),
 * which is why nothing banner-facing reads it directly — see
 * `useConfirmedClockSkewMs()`.
 */
export function useServerClockOffsetMs(): number | null {
  const clock = useContext(ClockStoreContext)
  return useSyncExternalStore(clock?.subscribe ?? noopSubscribe, () => clock?.get().bestOffsetMs ?? null, () => null)
}

/**
 * The offset from a CONFIRMED `app/api/time/route.ts` round trip, or `null`
 * when nothing has confirmed yet (device looked fine, the fetch failed, or
 * it simply hasn't resolved). This — never the raw RSC anchor — is what
 * `<ClockSkewBanner>` gates on: the anchor alone can look like a huge skew
 * after a bfcache replay even on an accurate device.
 */
export function useConfirmedClockSkewMs(): number | null {
  const clock = useContext(ClockStoreContext)
  return useSyncExternalStore(clock?.subscribe ?? noopSubscribe, () => clock?.get().confirmedOffsetMs ?? null, () => null)
}

function noopSubscribe() {
  return () => {}
}
