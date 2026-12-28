// lib/app-host.ts
//
// Which address this tab was opened from. Guards mostly use Vercel's default
// address (eaglewatch.vercel.app); the office uses ewiapp.eaglewatch.ph. A phone
// keeps its sign-in, unsent offline reports and form drafts PER ADDRESS, so the
// move to ewiapp is gradual (issue #2087). Two consumers share this mapping:
//   - Sentry's constant `app_host` tag (lib/monitoring/sentry-lazy.ts), so the
//     share of events per address is measurable;
//   - components/NewAddressBanner.tsx, which moves guards off the old address (to the identity check,
//     lib/moved-address.ts); app/api/public/health allows the old address to read its status.
// Pure and client-safe: no browser globals read at import time.

export const VERCEL_HOST = 'eaglewatch.vercel.app'
export const EWIAPP_HOST = 'ewiapp.eaglewatch.ph'

export type AppHostLabel = 'vercel' | 'ewiapp' | 'other'

/** Preview deployments, localhost and any other hostname are 'other'. */
export function appHostLabel(hostname: string | null | undefined): AppHostLabel {
  const host = (hostname ?? '').trim().toLowerCase()
  if (host === VERCEL_HOST) return 'vercel'
  if (host === EWIAPP_HOST) return 'ewiapp'
  return 'other'
}

/** Label for the current page; 'other' on the server or if the location is unreadable. Never throws. */
export function currentAppHost(): AppHostLabel {
  try {
    return typeof window === 'undefined' ? 'other' : appHostLabel(window.location.hostname)
  } catch {
    return 'other'
  }
}
