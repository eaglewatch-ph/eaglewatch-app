// lib/soundoff/soundoff-inspection-routes.ts
//
// Every URL of the SA "Sound-off & Inspection" page, in one client-safe module:
// the four tabs, the tabless Planet Sports detachment list, and the detail /
// new bases that deliberately stayed at their old client addresses (offline
// cold-open caching, share links, payroll + activity links and sent emails all
// point at them). Pages, server actions, the tab bar, dashboard cards and the
// sound-off row link builders import from here so a list URL cannot drift.
//
// Every value is spelled out in full — no `${base}/…` composition — so
// lib/nav/__tests__/dashboard-links.test.ts can resolve each literal.
import { isAdminRole } from '@/lib/roles'

export const SOUNDOFF_PATH = '/dashboard/reports/securityassistant/soundoff'

/** List pages: three inspection tabs + the tabless Planet Sports detachment list. The Other Detachments list keeps its original address
 *  (its detail / new / share / offline / payroll links never moved); only its header and sidebar row joined this page. */
export const INSPECTION_LIST_PATH = {
  mcdo: '/dashboard/reports/securityassistant/soundoff/inspection/mcdonalds',
  planet_sports: '/dashboard/reports/securityassistant/soundoff/inspection/planet-sports',
  planet_sports_det: '/dashboard/reports/securityassistant/soundoff/inspection/planet-sports/detachments',
  other_det: '/dashboard/reports/securityassistant/inspection/det',
} as const

/** Detail (`${base}/${id}`) and new (`${base}/new`) pages — these did NOT move.
 *  Each bare base is also an old LIST url, now a next.config.ts redirect. */
export const INSPECTION_DETAIL_BASE = {
  mcdo: '/dashboard/reports/securityassistant/mcdonalds/inspection', // legacy-path-ok: detail/new base, always suffixed
  planet_sports: '/dashboard/reports/securityassistant/planet-sports/inspection', // legacy-path-ok: detail/new base, always suffixed
  planet_sports_det: '/dashboard/reports/securityassistant/planet-sports/inspection/det', // legacy-path-ok: detail/new base, always suffixed
} as const

export type SoundoffTabKey = 'soundoff' | 'mcdo' | 'planet_sports' | 'other_det'

export const SOUNDOFF_TABS: readonly { key: SoundoffTabKey; label: string; href: string }[] = [
  { key: 'soundoff', label: 'Sound-off', href: SOUNDOFF_PATH },
  { key: 'mcdo', label: "McDonald's Inspection", href: INSPECTION_LIST_PATH.mcdo },
  { key: 'planet_sports', label: 'Planet Sports Inspection', href: INSPECTION_LIST_PATH.planet_sports },
  { key: 'other_det', label: 'Other Detachments Inspection', href: INSPECTION_LIST_PATH.other_det },
]

/**
 * Which tab is lit for `pathname`. Sound-off, McDonald's and Other Detachments match EXACTLY
 * (Sound-off is the root of every other path here). Planet Sports also owns
 * everything below it — that is the tabless detachment list. Sound-off's own
 * new/[id]/edit pages render no tab bar, so they return null.
 */
export function activeSoundoffTab(pathname: string): SoundoffTabKey | null {
  if (pathname === SOUNDOFF_PATH) return 'soundoff'
  if (pathname === INSPECTION_LIST_PATH.mcdo) return 'mcdo'
  if (pathname === INSPECTION_LIST_PATH.other_det) return 'other_det'
  const ps = INSPECTION_LIST_PATH.planet_sports
  if (pathname === ps || pathname.startsWith(ps + '/')) return 'planet_sports'
  return null
}

/** Who may open the inspection tabs: the admin tier or a security assistant.
 *  Supervisors were dropped on purpose (owner decision 2026-10-05). */
export function canOpenSoundoffInspection(roles: readonly string[] | null | undefined): boolean {
  return isAdminRole(roles) || (roles ?? []).includes('sa')
}

/** What an inspection write action returns when the profile read that feeds
 *  canOpenSoundoffInspection FAILED (a DB error — not "no such profile", which
 *  stays a fail-closed "Not allowed."). The offline replay handler
 *  (lib/offline/handlers/form-data-redirect.ts) retries only a result carrying
 *  `retryAfter`, so this keeps a transient error from dropping a real SA's queued
 *  submission as permanently failed. */
export const ROLE_CHECK_RETRY = {
  error: 'Could not verify your access right now. Please try again.',
  retryAfter: 30,
} as const
