// lib/monitoring/clock-skew-tag.ts
//
// Tags Sentry events with the current device/server clock skew so a crash
// report can be correlated with "this guard's phone clock was off" without
// needing a screenshot. Called from lib/datetime/today-context.tsx after
// every measurement — once (unconfirmed) for the RSC anchor, and again
// (confirmed) once a /api/time round trip lands — see lib/datetime/skew.ts
// for the bucket/severity math.
//
// The Sentry dependency is INJECTED (same shape as
// lib/monitoring/hydration-signal.ts's installHydrationTap) so this is
// unit-testable without the real lazy-loaded SDK, and the default parameter
// uses onSentryReady — which only REGISTERS a callback, it never triggers a
// load, so importing/calling this never pulls the ~50kB Sentry chunk in by
// itself (see lib/monitoring/sentry-lazy.ts).
//
// TAGS (closed enums, issue #2204).
//   clock_skew            SkewBucket | 'unconfirmed'. A bucket is only ever a CONFIRMED offset (a /api/time round
//                         trip) or an unconfirmed reading that is fine ('<1m' / '1-5m'). An unconfirmed reading that
//                         looks skewed (severity 'warn', >= 5 min) is NOT a bucket: the RSC anchor
//                         (`nowMs - Date.now()`) then measures the page's age as much as the clock (a service-worker
//                         cached / bfcache / restored page, `>1h` on a phone with a fine clock), so it reads
//                         'unconfirmed' until a round trip lands.
//   clock_skew_anchor     SkewBucket | 'n/a'. The raw anchor's bucket for an UNCONFIRMED reading (so the suspicion is
//                         still searchable); 'n/a' for a confirmed reading. Set on EVERY call so a value from an
//                         earlier reading can never linger next to a later confirmed one.
//   clock_skew_confirmed  'yes' | 'no'.
//
// Must never throw into React: this runs inside a client effect that also
// has to set state, and monitoring code breaking the page it is
// instrumenting is exactly the failure class lib/safe-storage.ts and
// hydration-signal.ts both guard against.
import { skewBucket, skewSeverity, type SkewBucket } from '@/lib/datetime/skew'
import { onSentryReady } from './sentry-lazy'

export type ClockSkewSentry = {
  setTag(key: string, value: string): unknown
}

/** Values of the `clock_skew` tag: a bucket, or 'unconfirmed' (see the header). */
export type ClockSkewTagValue = SkewBucket | 'unconfirmed'
/** Values of the `clock_skew_anchor` tag: the raw anchor's bucket, or 'n/a' when the reading is confirmed. */
export type ClockSkewAnchorTagValue = SkewBucket | 'n/a'

/** The tag pair for one reading. Pure; the severity comes from skewSeverity so the 5-minute edge matches the banner. */
export function clockSkewTagValues(
  offsetMs: number,
  confirmed: boolean,
): { clock_skew: ClockSkewTagValue; clock_skew_anchor: ClockSkewAnchorTagValue; clock_skew_confirmed: 'yes' | 'no' } {
  const bucket = skewBucket(offsetMs)
  if (confirmed) return { clock_skew: bucket, clock_skew_anchor: 'n/a', clock_skew_confirmed: 'yes' }
  return {
    clock_skew: skewSeverity(offsetMs) === 'warn' ? 'unconfirmed' : bucket,
    clock_skew_anchor: bucket,
    clock_skew_confirmed: 'no',
  }
}

/** @param offsetMs server-minus-device offset: the confirmed one, or the raw RSC anchor when `confirmed` is false. */
export function tagClockSkew(
  offsetMs: number,
  confirmed: boolean,
  onReady: (cb: (sentry: ClockSkewSentry) => void) => void = onSentryReady,
): void {
  try {
    onReady((sentry) => {
      try {
        const tags = clockSkewTagValues(offsetMs, confirmed)
        sentry.setTag('clock_skew', tags.clock_skew)
        sentry.setTag('clock_skew_anchor', tags.clock_skew_anchor)
        sentry.setTag('clock_skew_confirmed', tags.clock_skew_confirmed)
      } catch {
        // Tagging must never break the page it is instrumenting.
      }
    })
  } catch {
    // onReady itself (or a synchronous callback above) must never throw into
    // the caller — the caller is a React effect.
  }
}
