// lib/guard-guide/paths.ts
//
// The Guard Guide's route and the supervisors' anchor into it. Pure and import-free, so lib/nav (sidebar config)
// and components can share one definition. components/nav/portal-nav-config.tsx re-exports the path and href.

/** The guide lives outside the supervisors-portal route tree (dashboard chrome), like My Critical Incidents. */
export const GUARD_GUIDE_PATH = '/dashboard/reports/guard/guide'

/** The signed-in viewer's own offline copy of the guide (GET; middleware gives it its own 401 / 503 contract). */
export const GUIDE_OFFLINE_ROUTE = '/api/offline/guard-guide'

/** Element id of the "For supervisors & SAs" group on the guide page (GuideIndex sets it; the supervisor href jumps to it). */
export const SUPERVISOR_GUIDE_ANCHOR_ID = 'for-supervisors'

/** Supervisor / SA entry into the same guide page: jumps to the "For supervisors & SAs" group. */
export const SUPERVISOR_GUIDE_HREF = `${GUARD_GUIDE_PATH}#${SUPERVISOR_GUIDE_ANCHOR_ID}`

/** True for the guide home and any section under it (the pages the service worker answers with the offline reader). */
export function isGuideNavigationPath(pathname: string): boolean {
  return pathname === GUARD_GUIDE_PATH || pathname.startsWith(`${GUARD_GUIDE_PATH}/`)
}

/**
 * The service worker's fallback matcher for the guide's own URLs. Serwist hands a fallback matcher `{ request, event, error }` and NO
 * `url` (the param type is HandlerDidErrorCallbackParam), so the path is computed here from the request. Import-free: app/sw.ts
 * bundles it with esbuild, which has no `@/` alias.
 */
export function guideFallbackMatcher({ request }: { request: Request }): boolean {
  return (request.destination === 'document' || request.mode === 'navigate') && isGuideNavigationPath(new URL(request.url).pathname)
}
