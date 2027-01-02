// Links from the client Dashboards into Territories. Pure and client-safe: one builder for the drill-downs and for the
// forward of an old Dashboard link that carries the store list's filters, so the key names cannot drift.
import { PS_CONFIG } from '@/lib/store-shifts/clients'
import { searchParamsToQuery } from '@/lib/store-shifts/list-url-state'
import { parsePsStoreFilters, psHasActiveFilters } from '@/lib/store-shifts/ps-store-filters'
import { hasActiveFilters, parseStoreFilters } from '@/lib/store-shifts/store-filters'
import { TERRITORY_CLIENTS, type TerritoryClientConfig, type TerritoryClientKey } from './clients'
import { SA_PARAM } from './sa-param'
import { DEFAULT_LIST_FILTERS, writeListFilters, type TerritoryListFilters } from './store-list'
import type { FacetFilter } from './types'

type LinkFilters = Partial<TerritoryListFilters> & {
  /** An SA's name as the Dashboard wrote it, or `none` (sa-param.ts). */
  sa?: string
}

/** The client's Territories page with these filters. A filter left out (or one the client does not use) writes no key. */
export function territoriesHref(client: TerritoryClientConfig, filters: LinkFilters, period?: { from?: string; to?: string }): string {
  const { sa, ...list } = filters
  const sp = new URLSearchParams()
  writeListFilters(sp, { ...DEFAULT_LIST_FILTERS, ...list }, client)
  if (sa) sp.set(SA_PARAM, sa)
  if (period?.from) sp.set('from', period.from)
  if (period?.to) sp.set('to', period.to)
  const query = sp.toString()
  return query ? `${client.territoriesHref}?${query}` : client.territoriesHref
}

const regionFilter = (value: string): FacetFilter => (value === 'all' ? { kind: 'all' } : { kind: 'value', value })
const saFilter = (sa: string) => (sa === 'all' ? undefined : sa)

/** The McDonald's Dashboard's list filters as Territories filters; null when none is set. */
function fromMcdoKeys(sp: URLSearchParams): LinkFilters | null {
  const parsed = parseStoreFilters(sp)
  const f = { ...parsed, sa: parsed.sa || 'all' }
  if (!hasActiveFilters(f)) return null
  return {
    region: regionFilter(f.region),
    shift: f.shift,
    hours: f.hours,
    issuesOnly: f.issuesOnly,
    noWindowOnly: f.noWindowOnly,
    q: f.q,
    sa: saFilter(f.sa),
  }
}

/** The same for Planet Sports, whose area key is Territories' `region`. An area no store can be in is the default. */
function fromPsKeys(sp: URLSearchParams): LinkFilters | null {
  const parsed = parsePsStoreFilters(sp)
  const areas = [...PS_CONFIG.regions, TERRITORY_CLIENTS.planet_sports.regionGroup.value]
  const f = { ...parsed, area: areas.includes(parsed.area) ? parsed.area : 'all', brand: parsed.brand || 'all', sa: parsed.sa || 'all' }
  if (!psHasActiveFilters(f)) return null
  return {
    region: regionFilter(f.area),
    brand: f.brand,
    issuesOnly: f.issuesOnly,
    noWindowOnly: f.noWindowOnly,
    q: f.q,
    sa: saFilter(f.sa),
  }
}

/**
 * Where an old Dashboard link with store-list filters now lives; null = it stays on the Dashboard. The Dashboard's own
 * parsers decide, so a garbage or default value does not forward, and a View-as-SA link (`as`) never does. `page`,
 * `wpage` and `asof` are dropped; `from` / `to` go along.
 */
export function territoriesForwardHref(
  clientKey: TerritoryClientKey,
  searchParams: Record<string, string | string[] | undefined>,
): string | null {
  const sp = new URLSearchParams(searchParamsToQuery(searchParams))
  if (sp.has('as')) return null
  const filters = clientKey === 'mcdo' ? fromMcdoKeys(sp) : fromPsKeys(sp)
  if (!filters) return null
  return territoriesHref(TERRITORY_CLIENTS[clientKey], filters, { from: sp.get('from') ?? undefined, to: sp.get('to') ?? undefined })
}
