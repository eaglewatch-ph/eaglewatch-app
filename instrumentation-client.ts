// Sentry browser SDK — LAZY init. Next 15 auto-loads instrumentation-client.ts
// on every page (including guard phones), so anything imported at this module's
// top level ships in the First-Load critical-path bundle.
//
// To keep the ~50 kB Sentry SDK OUT of that bundle we do NOT import
// `@sentry/nextjs` here. Instead we:
//   1. synchronously install lightweight pre-init listeners that buffer
//      anything thrown before Sentry is ready (lib/monitoring/pre-init-capture.ts),
//   2. load + init Sentry on the first idle callback — or IMMEDIATELY on the
//      first uncaught error (an error is the strongest signal we need the SDK
//      now, and the tab may close before idle), and
//   3. tear down the temp listeners + replay the buffer the moment the SDK is
//      ready, by whoever triggered the load (see onSentryReady in
//      lib/monitoring/sentry-lazy.ts) — closing the double-report window when
//      app/global-error.tsx loads the SDK early.
// It also installs the hydration signal (lib/monitoring/hydration-signal.ts):
// React recovers from a #418 mismatch without an error event we keep, and the
// Sentry project drops hydration errors, so a tagged message is the only field
// evidence of how often mismatches happen. A MutationObserver that lives
// through page load (lib/monitoring/hydration-redraw.ts) lets that message also
// say WHERE the page broke; the comparison code is fetched only when one happens.
// A failed SDK fetch is retried on the next trigger instead of being cached.
// (PWA perf overhaul, PR11; hardened in PR11b.)

import { loadSentry, onSentryReady } from '@/lib/monitoring/sentry-lazy'
import { installPreInitCapture } from '@/lib/monitoring/pre-init-capture'
import { installHydrationTap, type HydrationLocator } from '@/lib/monitoring/hydration-signal'
import { installRedrawRecorder } from '@/lib/monitoring/hydration-redraw'
import { cancelPendingUrlDrafts, cancelUrlDraftsOnNavigation } from '@/lib/url-draft-registry'
import type { RouterTransitionType } from 'next'

if (typeof window !== 'undefined') {
  // loadSentry() de-dupes in-flight loads itself; the local flag only avoids
  // piling up .catch handlers on the happy path. On failure the flag resets
  // so a later trigger (next error, or nothing until reload) can retry. On
  // success it stays true — once Sentry's own globalHandlers are live, kickLoad
  // is never needed again.
  let inFlight = false
  const kickLoad = () => {
    if (inFlight) return
    inFlight = true
    loadSentry().catch(() => {
      inFlight = false
    })
  }

  // Records React's mismatch redraws while the page hydrates, so the signal
  // below can name the place. Stopped 30 s after `load`: every hydration is
  // over by then, and a client navigation never raises #418.
  let locator: HydrationLocator | undefined
  try {
    if (typeof MutationObserver === 'function') {
      const redraws = installRedrawRecorder({
        root: document,
        MutationObserver,
        now: () => performance.now(),
      })
      const stopLater = () => window.setTimeout(redraws.stop, 30_000)
      if (document.readyState === 'complete') stopLater()
      else window.addEventListener('load', stopLater, { once: true })
      locator = {
        take: redraws.take,
        describe: (snap) => import('@/lib/monitoring/hydration-locate').then((m) => m.locateMismatch(snap)),
      }
    }
  } catch {
    // Without it the signal still counts; it just cannot say where.
  }

  // Before the pre-init buffer, so a mismatch during the very first hydration
  // is seen. Stays installed for the page lifetime (it is cheap and dedupes).
  installHydrationTap({
    console,
    target: window,
    kickLoad,
    onReady: onSentryReady,
    pathname: () => window.location.pathname,
    locator,
  })
  installPreInitCapture({ target: window, kickLoad, onReady: onSentryReady })

  // Normal path: load on the first idle moment so the SDK never competes
  // with hydration on guard phones. The timeout caps the wait at 4 s.
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
  }
  if (typeof w.requestIdleCallback === 'function') {
    w.requestIdleCallback(kickLoad, { timeout: 4000 })
  } else {
    window.setTimeout(kickLoad, 2000)
  }
}

// Next calls this synchronously at the start of every App Router navigation. The
// page being left stays mounted until the next one loads, so a search still
// waiting there is dropped now, or its late write would pull the user back.
// Back and Forward (`traverse`) drop it even on the same pathname: that is another view.
// (No Sentry navigation trace: we dropped client tracing.)
export function onRouterTransitionStart(url: string, navigationType: RouterTransitionType) {
  if (navigationType === 'traverse') cancelPendingUrlDrafts()
  else cancelUrlDraftsOnNavigation(url)
}
