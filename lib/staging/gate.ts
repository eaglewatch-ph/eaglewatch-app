// Path rules for the staging gate in middleware.ts. Pure (edge-safe).

export const STAGING_DENIED_PATH = '/staging-denied'

/** `?r=` values the denied page understands besides a config problem code. */
export const STAGING_REASON_MAINTENANCE = 'maintenance'

/**
 * Paths a person who is not (yet) allowlisted must still reach under staging: the sign-in page, the OAuth callback and the
 * denied page (the matcher's static exclusions never reach middleware at all). Everything else needs an allowlisted
 * session, including /auth/training-invite and /auth/training-code and every other /auth/* page, and the Sentry tunnel
 * (/monitoring): on staging, error reports reach Sentry only from allowlisted sessions, so anonymous pre-sign-in errors
 * are not reported (an accepted trade-off; exempting the tunnel kept leaking past the gate one method or content type at a time).
 */
export function isStagingExemptPath(pathname: string): boolean {
  return (
    pathname === '/auth/callback' ||
    pathname === '/login' ||
    pathname === STAGING_DENIED_PATH
  )
}
