// The orders as they would be saved now (server), and the request the database takes for them.
import { createHash } from 'node:crypto'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { sumAmounts } from './amount'
import { compareOrder, removalReason, type RemovalRecords } from './changes'
import { loadOrderFacts } from './facts'
import { formatLongDate } from './format-pure'
import { buildOrderLines, printedLinesOf, type BuiltSite } from './lines'
import { loadRemovalRecords } from './list'
import { ordersNaming } from './list-build'
import { orderReadiness } from './readiness'
import { loadSiteOrders, statusOrderOf } from './records'
import { CURRENT_LAYOUT } from './sheet'
import { loadSignatories } from './signatories'
import { newestOrder } from './status'
import type { AmountSource, DraftSet, FactSite, ListedChange, OrderDraft, SavedOrder } from './types'

/** One order of `create_promotion_orders`' p_orders. The order of each array is the printed order. */
export interface CreateOrderPayload {
  order_date: string
  header: Record<string, unknown>
  layout_version: number
  changes: unknown[] | null
  allowance_before: string | null
  allowance_after: string | null
  sites: {
    detachment_id: string
    detachment_name: string
    location: string
    seen_order_id: string | null
    lines: {
      print_no: number
      employee_id: string | null
      name_printed: string
      position: string | null
      shift: string | null
      label_printed: string | null
      supervisor_since: string | null
      position_since: string | null
      client_amount: number | null
      agency_amount: number | null
      amount_printed: string | null
      amount_source: AmountSource
    }[]
  }[]
  signatures: { role_label: string; name_printed: string; title_printed: string | null }[]
}

/** What differs from the newest earlier order of each site, and what those earlier ones totalled; everyone on a site making its
 *  first order is added. A site whose earlier order cannot be compared (a paper without its people) is listed as not compared,
 *  and then there is no total from before. null only for a first order: no site has an earlier one. */
function againstPrevious(
  built: readonly BuiltSite[], previous: ReadonlyMap<string, SavedOrder>, records: RemovalRecords,
): Pick<OrderDraft, 'changes' | 'allowanceBefore'> {
  if (previous.size === 0) return { changes: null, allowanceBefore: null }
  const changes = new Map<string, ListedChange>()
  const before: { printNo: number; amount: string | null }[] = []
  let unknown = false
  // Someone on two sites of the order is said once.
  const add = (found: ReturnType<typeof compareOrder>) => {
    for (const change of found.flatMap((f) => f.changes)) changes.set(JSON.stringify(change), change)
  }
  for (const order of new Set(previous.values())) {
    const ids = built.filter((s) => previous.get(s.detachmentId) === order).map((s) => s.detachmentId)
    if (order.kind === 'paper' && !order.peopleListed) {
      unknown = true
      for (const { detachmentId, name } of built.filter((s) => ids.includes(s.detachmentId))) {
        changes.set(detachmentId, { kind: 'notCompared', name })
      }
      continue
    }
    const saved = order.sites.filter((s) => s.detachmentId && ids.includes(s.detachmentId))
    for (const line of printedLinesOf(saved)) before.push({ printNo: before.length, amount: line.amount })
    add(compareOrder(saved, built.filter((s) => ids.includes(s.detachmentId)), {
      peopleOnly: order.kind === 'paper',
      removalReason: (employeeId, detachmentId) => removalReason({ employeeId, detachmentId, since: order.madeOn }, records),
    }))
  }
  const first = built.filter((s) => !previous.has(s.detachmentId))
  add(compareOrder(first.map((s) => ({ ...s, lines: [] })), first))
  return { changes: [...changes.values()], allowanceBefore: unknown ? null : sumAmounts(before) }
}

/** Over everything that will be printed and the order each site was shown beside, but not the "generated" time. */
function draftFingerprint(orders: readonly OrderDraft[]): string {
  const printed = orders.map(({ readiness: _readiness, header: { generatedAt: _generatedAt, ...header }, ...order }) => ({ ...order, header }))
  return createHash('sha256').update(JSON.stringify(printed)).digest('hex')
}

/** One draft per entry of `orders`, built from today's people. Throws on any read that does not answer. */
export async function buildDrafts(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  supabase: any,
  orders: { siteIds: string[] }[],
  orderDate: string,
  today: string,
): Promise<DraftSet> {
  const allIds = [...new Set(orders.flatMap((o) => o.siteIds))]
  const [facts, saved, signatories] = await Promise.all([
    loadOrderFacts(supabase, allIds, today),
    loadSiteOrders(supabase, allIds),
    loadSignatories(supabase),
  ])
  const newest = new Map<string, SavedOrder>()
  for (const id of allIds) {
    const found = newestOrder(ordersNaming(saved.orders, id).map((o) => ({ ...statusOrderOf(o), order: o })))
    if (found) newest.set(id, found.order)
  }
  const records = newest.size > 0 ? await loadRemovalRecords(supabase, [...new Set(newest.values())], facts.sites) : { periods: [], exits: [] }
  const generatedAt = formatPhtDateTime(new Date(), 'mediumZone')

  const drafts = orders.map(({ siteIds }): OrderDraft => {
    const sites = [...new Set(siteIds)].map((id): FactSite => facts.sites.find((s) => s.id === id)!)
    const built = buildOrderLines(sites, (ids, employeeId) => facts.standardFor(ids, employeeId, today))
    const previous = new Map(sites.flatMap((s) => {
      const order = newest.get(s.id)
      return order ? [[s.id, order] as const] : []
    }))
    return {
      orderDate,
      header: {
        siteNames: sites.map((s) => s.name),
        location: sites.map((s) => s.location).filter(Boolean).join(' · ') || '—',
        dateText: formatLongDate(orderDate),
        generatedAt,
      },
      layoutVersion: CURRENT_LAYOUT,
      sites: built.sites.map((s) => ({ ...s, seenOrderId: previous.get(s.detachmentId)?.id ?? null })),
      printed: built.printed,
      signatures: signatories.map(({ roleLabel, name, title }) => ({ roleLabel, name, title })),
      ...againstPrevious(built.sites, previous, records),
      allowanceAfter: sumAmounts(built.printed),
      readiness: orderReadiness({ sites, printed: built.printed, signatories }),
      minDate: [...previous.values()].map((o) => o.orderDate).sort().at(-1) ?? null,
    }
  })
  return { orders: drafts, fingerprint: draftFingerprint(drafts) }
}

/** An amount column is a number: a literal such as "Pro-Rated" has none. */
const numeric = (amount: string | null): number | null => {
  const n = amount === null ? NaN : Number(amount)
  return Number.isFinite(n) ? n : null
}

export function toCreatePayload(draftSet: DraftSet): CreateOrderPayload[] {
  return draftSet.orders.map((order) => ({
    order_date: order.orderDate,
    header: { ...order.header },
    layout_version: order.layoutVersion,
    changes: order.changes,
    allowance_before: order.allowanceBefore,
    allowance_after: order.allowanceAfter,
    sites: order.sites.map((site) => ({
      detachment_id: site.detachmentId,
      detachment_name: site.name,
      location: site.location ?? '',
      seen_order_id: site.seenOrderId,
      lines: site.lines.map((l) => ({
        print_no: l.printNo,
        employee_id: l.employeeId,
        name_printed: l.name,
        position: l.position,
        shift: l.shift,
        label_printed: l.label,
        supervisor_since: l.supervisorSince,
        position_since: l.positionSince,
        client_amount: numeric(l.client),
        agency_amount: numeric(l.agency),
        amount_printed: l.amount,
        amount_source: l.source,
      })),
    })),
    signatures: order.signatures.map((s) => ({ role_label: s.roleLabel, name_printed: s.name, title_printed: s.title })),
  }))
}
