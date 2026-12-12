// lib/monitoring/report-storage-blocked.ts
//
// Counts the devices that actually have cookies / site data blocked for this
// origin.
//
// ── WHY ────────────────────────────────────────────────────────────────────
// #1168 fixed the crash this condition caused, and its follow-up put an
// explanation in front of the guard (components/SiteDataBlockedBanner.tsx).
// Neither tells us how many guards are in this state. Today the only way we
// find out is a photographed screen — which is how the original bug went
// unnoticed until it had already taken the whole app down for someone. A
// tagged, deduped warning turns "someone sent a photo" into a number we can
// look at, and tells us whether it is worth engineering against further.
//
// ── THE DEDUPE CEILING IS ONE PER PAGE LOAD, NOT ONE PER SESSION ───────────
// A durable "already reported" flag would have to live in localStorage or
// sessionStorage — the exact storage this module exists to report as
// unavailable. So the flag is module-level: it survives client-side
// navigations (the module is not re-evaluated) and resets on a full reload.
// That is the honest ceiling. Volume is fine: only affected devices report at
// all, and they are rare — if that assumption ever breaks, the fix is
// sampling here, not a storage-backed flag that cannot work.
//
// ── COST ───────────────────────────────────────────────────────────────────
// None worth measuring. instrumentation-client.ts already schedules the Sentry
// SDK load on the first idle callback of every page, so this adds no fetch
// that was not already coming — it only decides what to send once it arrives.
// The work is deferred to idle anyway so it never competes with hydration on a
// guard's phone, and NOTHING here reads storage, which would be self-defeating
// on the very origins it is meant to observe.

import { captureExceptionLazy } from './sentry-lazy'

/** Which kind of surface noticed. Kept to two values — Sentry tags are facets,
 *  not free text, and a per-route tag would be useless at this volume. */
export type BlockedSurface = 'signin' | 'in-app'

export type BlockedProbe = {
  /** True when the origin cannot persist localStorage. */
  storageBlocked: boolean
  /** True when a real write/read cookie probe failed. */
  cookiesBlocked: boolean
  surface: BlockedSurface
}

let reported = false

/** Test-only: drop the once-per-page-load latch. */
export function _resetStorageBlockedReportForTests(): void {
  reported = false
}

/** Run `fn` off the hot path. Falls back to a timeout where idle is unsupported. */
function whenIdle(fn: () => void): void {
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
  }
  if (typeof w.requestIdleCallback === 'function') {
    w.requestIdleCallback(fn, { timeout: 4000 })
  } else {
    window.setTimeout(fn, 1500)
  }
}

/**
 * Report that this device has cookies and/or site data blocked. At most once
 * per page load. A no-op when neither is blocked.
 *
 * NEVER throws and never rejects: it is called from a render path, and the one
 * thing worse than not knowing how many guards are affected would be breaking
 * the page that was about to tell them.
 */
export function reportStorageBlocked(probe: BlockedProbe): void {
  try {
    if (!probe.storageBlocked && !probe.cookiesBlocked) return
    if (reported) return
    reported = true
    if (typeof window === 'undefined') return

    whenIdle(() => {
      try {
        // A synthetic Error, not captureMessage: an exception's stack is rooted
        // in this one function, so every device lands in ONE Sentry issue and
        // the tag breakdown on that issue is the per-condition count. Do not
        // vary the message by condition — that would split the group and make
        // the number harder to read, not easier.
        const err = new Error('Site data blocked for this origin')
        err.name = 'SiteDataBlocked'
        void captureExceptionLazy(err, {
          level: 'warning',
          tags: {
            site_data_blocked: 'true',
            storage_blocked: String(probe.storageBlocked),
            cookies_blocked: String(probe.cookiesBlocked),
            surface: probe.surface,
          },
        })
      } catch {
        /* reporting a reporting failure has no audience */
      }
    })
  } catch {
    /* see above — this must never surface to the caller */
  }
}
