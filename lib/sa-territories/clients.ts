// The clients the Territories tool serves. Plain serialisable config (no functions), so a server page can hand it to the
// client component as a prop. The client id is never part of it: it is resolved server-side from `key` (load.ts).
import { MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'
import { PS_CONFIG } from '@/lib/store-shifts/clients'

export type TerritoryClientKey = 'mcdo' | 'planet_sports'

/** The Region select's one grouped option, besides the areas as stored. Membership matches the Dashboard's
 *  `regionForArea` (lib/store-shifts/clients.ts). */
export interface RegionGroup {
  /** Select / `?region=` value. A stored area spelled the same is covered by this option. */
  value: string
  label: string
  /** The group is every store whose area is not exactly one of these, a missing area included. */
  excluded: readonly string[]
  hideWhenEmpty: boolean
}

export interface TerritoryClientConfig {
  key: TerritoryClientKey
  /** `clients.name` in the database. */
  clientName: string
  /** How user-facing text names the client. */
  label: string
  territoriesHref: string
  manpowerHref: string
  /** What that Manpower page calls its move-a-store-to-a-group button. */
  manpowerMoveLabel: string
  /** The "McDo group" facet reads `mcdo_stores.region`; only McDonald's stores carry one. */
  showGroupFacet: boolean
  /** Only McDonald's stores carry a store code (read from `mcdo_stores`); an import for another client must match on store name. */
  hasStoreCodes: boolean
  /** "Luzon = the owner's Region 3 pool" describes the McDonald's SA pool only. */
  luzonIsRegion3: boolean
  regionGroup: RegionGroup
  /** No night shifts: no shift / length filters and no night column. */
  dayOnly: boolean
  /** The store list filters by brand (derived from the store name). */
  hasBrandFacet: boolean
  /** Which man-hours this client's totals show: duty-window (scheduled) hours, or IDOF-authorized hours. */
  manHoursBasis: 'scheduled' | 'authorized'
}

export const TERRITORY_CLIENTS: Record<TerritoryClientKey, TerritoryClientConfig> = {
  mcdo: {
    key: 'mcdo',
    clientName: MCDO_CLIENT_NAME,
    label: "McDonald's",
    territoriesHref: '/dashboard/reports/securityassistant/mcdonalds/territories',
    manpowerHref: '/dashboard/reports/securityassistant/mcdonalds/manpower',
    manpowerMoveLabel: 'Move',
    showGroupFacet: true,
    hasStoreCodes: true,
    luzonIsRegion3: true,
    regionGroup: { value: 'Region 3', label: 'Region 3 (outside NCR)', excluded: ['NCR'], hideWhenEmpty: false },
    dayOnly: false,
    hasBrandFacet: false,
    manHoursBasis: 'scheduled',
  },
  planet_sports: {
    key: 'planet_sports',
    clientName: 'Planet Sports',
    label: 'Planet Sports',
    territoriesHref: '/dashboard/reports/securityassistant/planet-sports/territories',
    manpowerHref: '/dashboard/reports/securityassistant/planet-sports/manpower',
    manpowerMoveLabel: 'Assign group',
    showGroupFacet: false,
    hasStoreCodes: false,
    luzonIsRegion3: false,
    regionGroup: { value: 'Other', label: 'Other', excluded: PS_CONFIG.regions, hideWhenEmpty: true },
    dayOnly: true,
    hasBrandFacet: true,
    manHoursBasis: 'authorized',
  },
}

export const MCDO_TERRITORY_CLIENT = TERRITORY_CLIENTS.mcdo
export const PLANET_SPORTS_TERRITORY_CLIENT = TERRITORY_CLIENTS.planet_sports

export function isTerritoryClientKey(v: unknown): v is TerritoryClientKey {
  return typeof v === 'string' && Object.hasOwn(TERRITORY_CLIENTS, v)
}

/** Every client's Territories page: a write there can change what each of them shows (the actions revalidate all). */
export const TERRITORIES_PATHS: readonly string[] = Object.values(TERRITORY_CLIENTS).map((c) => c.territoriesHref)
