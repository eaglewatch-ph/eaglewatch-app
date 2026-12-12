// lib/monitoring/hydration-signal.ts
//
// Field evidence for React hydration mismatches. React 19 recovers from a
// mismatch by re-rendering on the client and hands the #418 error to Next's
// onRecoverableError, which calls window.reportError() (console.error only
// where reportError is missing). Whatever reaches Sentry as a hydration ERROR
// is then dropped by the `ewiapp` project's Inbound Filter — so without this
// there is no way to tell whether the #1236/#1238/#1242 clock sweep worked.
//
// This taps BOTH paths (a window "error" listener and a console.error wrap)
// and reports a MESSAGE event worded so the inbound filter cannot match it;
// the React error number lives in the `hydration_kind` tag. One report per
// kind+route per page load. The scoreboard is the Sentry search
// `message:"Client hydration mismatch observed"` grouped by those tags.
//
// `route` is the page the server rendered (read once at install, before
// hydration), not the URL at report time: on a slow phone the user can navigate
// before hydration finishes, React then redraws, and a report filed under the
// page they moved to reads as a real mismatch (EWIAPP-2B). `hydration_nav` is
// 'moved' when the URL changed since load (`route_at_report` names it; the
// fingerprint gains 'nav-during-hydration' so these group apart), else 'none'.
//
// Like pre-init-capture.ts, the console / target / kickLoad / onReady
// indirection keeps this unit-testable and keeps the SDK out of the eager
// instrumentation-client bundle.

import type { CaptureTarget } from './pre-init-capture'
import type { RedrawSnapshot } from './hydration-redraw'
import type { HydrationLocation } from './hydration-locate'

export const HYDRATION_SIGNAL_MESSAGE = 'Client hydration mismatch observed'

export type HydrationKind = '418' | '423' | '425' | 'hydration'

// 418 = React 19's single mismatch error; 423/425 are the React 18 numbers,
// kept so a mismatched bundle still reports.
const MINIFIED_RE = /Minified React error #(418|423|425)\b/
// Unminified (dev) wording. Deliberately narrow: a bare "did not match" would
// fire on app logs like "Password did not match".
const TEXT_RE = /Hydration failed|server rendered (?:HTML|text)|error while hydrating/i

function textOf(a: unknown): string {
  if (a instanceof Error) return a.message
  return typeof a === 'string' ? a : ''
}

export function classifyHydrationArgs(args: unknown[]): HydrationKind | null {
  for (const a of args) {
    const s = textOf(a)
    const m = s.match(MINIFIED_RE)
    if (m) return m[1] as HydrationKind
    if (TEXT_RE.test(s)) return 'hydration'
  }
  return null
}

/** The EWIAPP-27/28 crash: React's streaming `$RS` script found its Suspense
 *  placeholder gone (a mismatch redrew that subtree mid-stream). */
export function isStreamingRsCrash(e: { message: string; frames: Array<string | undefined> }): boolean {
  return (
    /reading 'parentNode'/.test(e.message) &&
    e.frames.some((f) => f === '$RS' || (typeof f === 'string' && f.endsWith('.$RS')))
  )
}

/** Collapse ids so one page groups as one route. */
export function routeTemplate(pathname: string): string {
  return pathname
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}(?=\/|$)/gi, '/:id')
    .replace(/\/\d{3,}(?=\/|$)/g, '/:n')
}

export type HydrationSentry = {
  captureMessage(
    message: string,
    context: {
      level: 'warning'
      tags: Record<string, string>
      fingerprint: string[]
      extra?: Record<string, string | number>
    },
  ): unknown
}

/** Names WHERE a mismatch happened (./hydration-redraw.ts + ./hydration-locate.ts).
 *  take() must run synchronously inside the tap — React's swap is only still
 *  pending in the observer until the current task ends; describe() is the lazy,
 *  async half and may reject (a failed chunk load). */
export type HydrationLocator = {
  take(): RedrawSnapshot | null
  describe(snap: RedrawSnapshot): Promise<HydrationLocation | null>
}

/** `hydration_where` when the locator could not name a place. */
export const WHERE_NO_REDRAW = 'no-redraw-seen'
export const WHERE_LOCATE_FAILED = 'locate-failed'

type TappedFn = ((...args: unknown[]) => void) & { __hydrationTap?: true }

/**
 * Install the hydration signal ONCE per console. The original console.error is
 * always called first, with identical args.
 *
 * A signal is marked reported only AFTER captureMessage ran on an initialised
 * SDK: it waits on onReady (whose callbacks survive a failed chunk load and
 * drain on the first successful init, sentry-lazy.ts:43-95). `pending` stops a
 * repeat from queueing a second callback, and a repeat still re-kicks the load
 * so a retry can succeed (Codex R6). Nothing here may throw: it runs inside
 * console.error and inside sentry-lazy's ready-callback drain loop.
 */
export function installHydrationTap(opts: {
  console: { error: (...args: unknown[]) => void }
  target: CaptureTarget
  kickLoad: () => void
  onReady: (cb: (sentry: HydrationSentry) => void) => void
  pathname: () => string
  /** Optional: when given, the report also says where the mismatch was. */
  locator?: HydrationLocator
}): void {
  const { console: con, target, kickLoad, onReady, pathname, locator } = opts
  const orig = con.error as TappedFn
  if (orig.__hydrationTap) return

  // The page the server rendered: install runs before hydration. The RAW path
  // is kept only to tell whether the user moved (two ids of one template are
  // different pages); nothing but templates ever leaves this function.
  let loadPath: string | null = null
  let loadRoute = ''
  try {
    loadPath = pathname()
    loadRoute = routeTemplate(loadPath)
  } catch {
    loadPath = null // Unknown load route: report under the current one, not moved.
  }

  const reported = new Set<string>() // captured this page load (kind+load route+route now+moved)
  const pending = new Set<string>() // waiting for a SUCCESSFUL SDK init

  const signal = (args: unknown[]) => {
    try {
      const kind = classifyHydrationArgs(args)
      if (!kind) return
      const nowPath = pathname()
      const nowRoute = routeTemplate(nowPath)
      const route = loadPath === null ? nowRoute : loadRoute
      const moved = loadPath !== null && nowPath !== loadPath
      // `moved` is part of the key: it changes the fingerprint, so a moved and an
      // unmoved report of one template are different signals.
      const key = `${kind}:${route}:${nowRoute}:${moved ? 'moved' : 'none'}`
      if (reported.has(key)) return
      if (!pending.has(key)) {
        pending.add(key)
        // NOW, not when the SDK is ready: React's swap is still pending in the
        // observer only until this task ends.
        let snap: RedrawSnapshot | null = null
        if (locator) {
          try {
            snap = locator.take()
          } catch {
            // No location this time; the count still goes out.
          }
        }
        const send = (Sentry: HydrationSentry, where?: { tag: string; loc?: HydrationLocation }) => {
          if (reported.has(key)) return
          try {
            Sentry.captureMessage(HYDRATION_SIGNAL_MESSAGE, {
              level: 'warning',
              tags: {
                hydration_kind: kind,
                route,
                hydration_nav: moved ? 'moved' : 'none',
                ...(moved && { route_at_report: nowRoute }),
                ...(where && { hydration_where: where.tag }),
              },
              // Unchanged by the location, so every event keeps its Sentry issue.
              fingerprint: moved
                ? ['hydration-mismatch', kind, route, 'nav-during-hydration']
                : ['hydration-mismatch', kind, route],
              ...(where?.loc && {
                extra: {
                  hydration_server: where.loc.server,
                  hydration_client: where.loc.client,
                  hydration_redraws: where.loc.groups,
                },
              }),
            })
            reported.add(key)
          } catch {
            // Leave it unreported so the next occurrence retries.
          } finally {
            pending.delete(key)
          }
        }
        const capture = (Sentry: HydrationSentry) => {
          if (reported.has(key)) return
          if (!locator) return send(Sentry)
          if (!snap) return send(Sentry, { tag: WHERE_NO_REDRAW })
          const taken = snap
          new Promise<HydrationLocation | null>((resolve) => resolve(locator.describe(taken))).then(
            (loc) => send(Sentry, loc ? { tag: loc.where, loc } : { tag: WHERE_NO_REDRAW }),
            () => send(Sentry, { tag: WHERE_LOCATE_FAILED }),
          )
        }
        try {
          onReady(capture)
        } catch {
          pending.delete(key) // never strand it: a later occurrence re-queues
        }
      }
      kickLoad()
    } catch {
      // Monitoring must never break the page it is monitoring.
    }
  }

  const tapped: TappedFn = (...args: unknown[]) => {
    orig.apply(con, args)
    signal(args)
  }
  tapped.__hydrationTap = true
  con.error = tapped

  target.addEventListener('error', (e: Event) => {
    const ee = e as unknown as { error?: unknown; message?: unknown }
    signal([ee.error, ee.message])
  })
}

type ExceptionEventLike = {
  exception?: { values?: Array<{ value?: string; stacktrace?: { frames?: Array<{ function?: string }> } }> }
  tags?: Record<string, unknown>
}

/** Sentry `beforeSend` step: tag the $RS crash shape so it can be counted next
 *  to the hydration signal. Never drops or re-fingerprints the event, so
 *  EWIAPP-28 keeps grouping. */
export function tagStreamingRsCrash<E extends ExceptionEventLike>(event: E): E {
  const hit = event.exception?.values?.some((v) =>
    isStreamingRsCrash({
      message: v.value ?? '',
      frames: v.stacktrace?.frames?.map((f) => f.function) ?? [],
    }),
  )
  if (hit) event.tags = { ...event.tags, hydration_suspected: 'rs-parentnode' }
  return event
}
