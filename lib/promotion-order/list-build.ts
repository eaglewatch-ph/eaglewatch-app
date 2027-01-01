// Today's facts and the saved orders put together: one status per detachment. No reads here (server only for the hash).
import { compareOrder, removalReason, type RemovalRecords } from './changes'
import { effectiveCommander } from './commander'
import type { OrderFacts } from './facts'
import { buildOrderLines } from './lines'
import { orderReadiness, type ReadinessInput } from './readiness'
import { statusOrderOf, type OrderWaiver } from './records'
import { newestOrder, siteOrderStatus } from './status'
import type { FactSite, ReadinessItem, SavedOrder, SiteCommander, SiteOrderStatus, SiteStatus } from './types'

export interface ListInput {
  facts: OrderFacts
  orders: readonly SavedOrder[]
  waivers: readonly OrderWaiver[]
  records: RemovalRecords
  signatories: ReadinessInput['signatories']
  today: string
}

export interface PromotionListSite {
  id: string
  name: string
  location: string
  clientName: string | null
  area: string | null
  mainId: string | null
  /** Names of the people who go on the order, for search. */
  people: string[]
  /** The site's own commander; a sub without one shows its main's and `onMainOrder`. */
  commander: SiteCommander
  onMainOrder: boolean
  status: SiteOrderStatus
  readiness: ReadinessItem[]
  /** The other detachments on the same newest order. */
  sharedWith: { id: string; name: string }[]
}

export interface PromotionList {
  sites: PromotionListSite[]
  counts: Record<SiteStatus, number>
  /** People on the listed sites with no "Supervisor since" date. */
  withoutSupervisorSince: number
}

export const ordersNaming = (orders: readonly SavedOrder[], siteId: string) =>
  orders.filter((o) => o.sites.some((s) => s.detachmentId === siteId))

/** Where one detachment stands. `site` is null (or closed) when there is nothing of today to compare. */
export function siteStatusOf(siteId: string, input: Omit<ListInput, 'signatories'>): SiteOrderStatus {
  const { facts, records, today } = input
  const own = ordersNaming(input.orders, siteId)
  const newest = newestOrder(own.map((o) => ({ ...statusOrderOf(o), order: o })))
  let difference = null
  if (newest && (newest.order.kind === 'app' || newest.order.peopleListed)) {
    // The whole order: today's lines for all of its sites that are still open, in the order's own site order.
    const open = [...new Set(newest.order.sites.map((s) => s.detachmentId))]
      .flatMap((id) => facts.sites.filter((s) => s.id === id && s.status !== 'terminated'))
    const built = buildOrderLines(open, (ids, employeeId) =>
      facts.standardFor(ids, employeeId, facts.comparisonDayFor(ids, employeeId, newest.madeOn)))
    const found = compareOrder(newest.order.sites, built.sites, {
      peopleOnly: newest.order.kind === 'paper',
      removalReason: (employeeId, detachmentId) => removalReason({ employeeId, detachmentId, since: newest.madeOn }, records),
    }).find((c) => c.detachmentId === siteId)
    difference = found ?? null
  }
  return siteOrderStatus({
    today,
    orders: own.map(statusOrderOf),
    difference,
    waivers: input.waivers.filter((w) => w.detachmentId === siteId),
  })
}

export function buildPromotionList(input: ListInput): PromotionList {
  const { facts, orders, signatories } = input
  const listed = facts.sites.filter((s) => s.lines.length > 0)
  const counts: Record<SiteStatus, number> = { none: 0, outdated: 0, waiting: 0, signed: 0 }
  const sites = listed.map((site: FactSite): PromotionListSite => {
    const status = siteStatusOf(site.id, input)
    counts[status.status] += 1
    const commander = effectiveCommander(facts.sites, site)
    const newest = status.newest && orders.find((o) => o.id === status.newest?.id)
    const shared = new Map((newest ? newest.sites : []).flatMap((s) =>
      s.detachmentId && s.detachmentId !== site.id ? [[s.detachmentId, s.name] as const] : []))
    return {
      id: site.id, name: site.name, location: site.location, clientName: site.clientName, area: site.area, mainId: site.mainId,
      people: site.lines.map((l) => l.name),
      commander,
      onMainOrder: site.commander.kind === 'none' && commander.kind !== 'none',
      status,
      readiness: orderReadiness({ sites: [{ ...site, commander }], printed: buildOrderLines([site], (ids, id) =>
        facts.standardFor(ids, id, input.today)).printed, signatories }),
      sharedWith: [...shared].map(([id, name]) => ({ id, name })),
    }
  })
  const blank = new Set(listed.flatMap((s) => s.lines.filter((l) => !l.supervisorSince).map((l) => l.employeeId)))
  return { sites, counts, withoutSupervisorSince: blank.size }
}
