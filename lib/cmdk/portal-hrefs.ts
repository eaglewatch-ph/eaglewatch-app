// lib/cmdk/portal-hrefs.ts
//
// Hrefs for the supervisor / SA palette's people + site hits. Pure and separate from
// portal-search.ts because a 'use server' file may only export async functions. The
// supervisor site href is what portalScopeHref('/dashboard/supervisors-portal/roster', {}, { det })
// builds (components/nav/portal-nav-config.tsx; pinned equal in the tests) — replicated here so a
// server module does not pull in that file's icon imports.

import { MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'
import { MCDO_CONFIG, PS_CONFIG } from '@/lib/store-shifts/clients'

export type PortalKind = 'supervisor' | 'sa'

export type SiteForHref = { id: string; name: string; clientName: string | null }

const SUPERVISOR_ROSTER = '/dashboard/supervisors-portal/roster'
const SA_SOUNDOFF = '/dashboard/reports/securityassistant/soundoff'

export function personHref(portal: PortalKind, employeeId: string): string {
  return portal === 'supervisor'
    ? `/dashboard/supervisors-portal/guards/${employeeId}`
    : `/dashboard/reports/securityassistant/uir/guards/${employeeId}/history`
}

// The one place the SA site landing is decided (owner decision 2026-10-09, "Stores list,
// pre-filtered"). The client is told apart by clients.name — the key the SA portal's per-client
// loaders and configs use (MCDO_CLIENT_NAME, PS_CONFIG.clientName) — never by the site's own name.
export function saSiteHref(site: Pick<SiteForHref, 'name' | 'clientName'>): string {
  if (site.clientName === MCDO_CLIENT_NAME) {
    return `${MCDO_CONFIG.routeBase}/stores?${new URLSearchParams({ q: site.name }).toString()}`
  }
  if (site.clientName === PS_CONFIG.clientName) return `${PS_CONFIG.routeBase}/soundoff`
  return SA_SOUNDOFF
}

export function siteHref(portal: PortalKind, site: SiteForHref): string {
  return portal === 'supervisor'
    ? `${SUPERVISOR_ROSTER}?${new URLSearchParams({ det: site.id }).toString()}`
    : saSiteHref(site)
}
