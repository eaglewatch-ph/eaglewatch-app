// Client-side custom events via Vercel Web Analytics.
//
// Server-side Sentry shows a submit POST's server time, but nothing today
// measures what the SA in the field actually waits (mobile RTT + RSC payload
// download ride on top). Sentry browser tracing stays deliberately OFF (PWA
// perf overhaul — the tracing path drags the heaviest Sentry sub-packages
// into the client chunk), so field timing rides the ~1KB Vercel Analytics
// script that app/layout.tsx already mounts on Vercel deployments.
//
// No-ops when the Analytics script isn't mounted (local dev, `next start`
// smoke builds — window.va only exists behind VERCEL_ENV), so it never adds
// console noise there. The dynamic import keeps @vercel/analytics out of any
// page's First-Load bundle. Analytics must never break the form: all
// failures are swallowed.
export async function trackClientEvent(
  name: string,
  data: Record<string, string | number | boolean>,
): Promise<void> {
  if (typeof window === 'undefined' || !('va' in window)) return
  try {
    const { track } = await import('@vercel/analytics')
    track(name, data)
  } catch {
    /* never let analytics failures surface to the user */
  }
}
