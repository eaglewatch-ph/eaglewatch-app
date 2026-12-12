// lib/store-shifts/clients.ts
// Client-parameterized config for the shared store-shifts calculation core
// (spec §4.2). Pure and client-safe — no server-only imports — so 'use client'
// components may import a config directly.
//
// RSC TRAP: a config carries FUNCTIONS. NEVER pass one across a Server→Client
// component boundary as a prop (not serializable; crashes at SSR render and
// only `next build` / a browser load catches it). Client components must
// import the config module themselves.
import { MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'
import { brandForPsName } from './ps-brands'

export interface ClientShiftConfig {
  /** clients.name filter value used by the loader */
  clientName: string
  displayName: string
  routeBase: string
  /** region display order; the core always appends 'Combined' */
  regions: string[]
  regionForArea: (area: string | null) => string
  /** long-form label for PDF/print surfaces (falls back to the raw region) */
  regionLabel?: (region: string) => string
  /** true → client runs no night shifts; a night IDOF is a DQ anomaly */
  dayOnly: boolean
  brandFor?: (detName: string) => string
  basis: 'windows-only' | 'windows-first-idof-fallback'
}

export const MCDO_CONFIG: ClientShiftConfig = {
  clientName: MCDO_CLIENT_NAME,
  displayName: "McDonald's",
  routeBase: '/dashboard/reports/securityassistant/mcdonalds',
  regions: ['NCR', 'Region 3'],
  regionForArea: (area) => (area === 'NCR' ? 'NCR' : 'Region 3'),
  regionLabel: (r) => (r === 'Region 3' ? 'Region 3 (Central Luzon)' : r),
  dayOnly: false,
  basis: 'windows-only',
}

const PS_AREAS = ['NCR', 'Luzon', 'Visayas', 'Mindanao']

export const PS_CONFIG: ClientShiftConfig = {
  clientName: 'Planet Sports',
  displayName: 'Planet Sports',
  routeBase: '/dashboard/reports/securityassistant/planet-sports',
  regions: PS_AREAS,
  regionForArea: (area) => (area && PS_AREAS.includes(area) ? area : 'Other'),
  dayOnly: true,
  brandFor: brandForPsName,
  basis: 'windows-first-idof-fallback',
}

/** Region display order for a client's shift matrices/snapshots: the config's
 *  regions first, then any region present in the data but not configured (e.g.
 *  a fallback like PS 'Other'), then always 'Combined' last. Shared by
 *  summarize()/aggregate()/snapshot so the three never drift. */
export function buildRegionOrder(configRegions: string[], items: Array<{ region: string }>): string[] {
  const order = [...configRegions]
  for (const it of items) if (!order.includes(it.region)) order.push(it.region)
  order.push('Combined')
  return order
}
