// Filtering, grouping and ticking of the detachment list. Client-safe and pure.
import type { PromotionListSite } from '@/lib/promotion-order/list-build'
import type { SiteStatus } from '@/lib/promotion-order/types'

export interface ListFilters {
  /** Part of a detachment name, a commander name or an order number. */
  find: string
  status: SiteStatus | null
  client: string
  area: string
  /** The commander's id, `NO_COMMANDER`, or '' for all. */
  commander: string
}

export const NO_COMMANDER = 'none'

export interface CommanderGroup {
  id: string
  /** null = the detachments with no commander. */
  name: string | null
  sites: PromotionListSite[]
}

const commanderId = (site: PromotionListSite) => (site.commander.kind === 'none' ? NO_COMMANDER : site.commander.employeeId)

export function filterSites(sites: readonly PromotionListSite[], f: ListFilters): PromotionListSite[] {
  const needle = f.find.trim().toLowerCase()
  return sites.filter((s) =>
    (!f.status || s.status.status === f.status)
    && (!f.client || s.clientName === f.client)
    && (!f.area || s.area === f.area)
    && (!f.commander || commanderId(s) === f.commander)
    && (!needle || [s.name, s.commander.kind === 'none' ? null : s.commander.name, s.status.newest?.number, s.status.countsToday?.number]
      .some((text) => text?.toLowerCase().includes(needle))))
}

/** Detachments under their commander, commanders by name, "no commander" last. */
export function groupByCommander(sites: readonly PromotionListSite[]): CommanderGroup[] {
  const groups = new Map<string, CommanderGroup>()
  for (const site of sites) {
    const id = commanderId(site)
    const group = groups.get(id) ?? { id, name: site.commander.kind === 'none' ? null : site.commander.name, sites: [] }
    group.sites.push(site)
    groups.set(id, group)
  }
  for (const g of groups.values()) g.sites.sort((a, b) => a.name.localeCompare(b.name))
  return [...groups.values()].sort((a, b) =>
    Number(a.name === null) - Number(b.name === null) || (a.name ?? '').localeCompare(b.name ?? '') || a.id.localeCompare(b.id))
}

/** Detachments on one newest order count as one order. A hint only: the Make page decides. */
export function orderCount(ticked: readonly PromotionListSite[]): number {
  return new Set(ticked.map((s) => s.status.newest?.id ?? s.id)).size
}
