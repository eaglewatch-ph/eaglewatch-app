// The detachments a new order can cover (server): the chosen ones, those that share their newest order, their subs, and,
// unticked, the others under the same commander. Every read throws when it does not answer.
import 'server-only'
import { createHash } from 'node:crypto'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { getCommanderSites } from '@/lib/promotion-order/commander'
import { loadOrderFacts } from '@/lib/promotion-order/facts'
import { ordersNaming } from '@/lib/promotion-order/list-build'
import { loadSiteOrders, statusOrderOf } from '@/lib/promotion-order/records'
import { newestOrder } from '@/lib/promotion-order/status'
import type { FactSite, SavedOrder } from '@/lib/promotion-order/types'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { isUuid } from '@/lib/uuid'

export interface PickSite {
  id: string
  name: string
  /** The main detachment when this one is a live sub. */
  mainId: string | null
  /** The newest order naming it that is not cancelled. */
  lastOrderId: string | null
}

export interface LeftOut { id: string; name: string | null; why: 'unknown' | 'closed' | 'nobody' }

export interface PickSites {
  /** Every detachment that can be ticked. */
  sites: PickSite[]
  /** The ones ticked to begin with. */
  ticked: string[]
  leftOut: LeftOut[]
  /** The commander's name when one person commands every chosen detachment. */
  commander: string | null
  /** Today's people of `sites`, and of any chosen or related one without people. */
  facts: FactSite[]
  /** Changes when today's people do. */
  stamp: string
}

/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase client boundary */
async function newestBySite(supabase: any, ids: string[]): Promise<Map<string, SavedOrder>> {
  const { orders } = await loadSiteOrders(supabase, ids)
  return new Map(ids.flatMap((id) => {
    const found = newestOrder(ordersNaming(orders, id).map((o) => ({ ...statusOrderOf(o), order: o })))
    return found ? [[id, found.order] as const] : []
  }))
}

export async function loadPickSites(supabase: any, asked: string[], today: string): Promise<PickSites> {
  const wanted = [...new Set(asked)]
  const rows = await selectAllInChunks<{ id: string; name: string; status: string }>(wanted.filter(isUuid), (chunk) =>
    supabase.from('detachments').select('id, name, status').in('id', chunk))
  const byId = new Map(rows.map((r) => [r.id, r]))
  const leftOut: LeftOut[] = []
  const chosen: string[] = []
  for (const id of wanted) {
    const row = byId.get(id)
    if (!row) leftOut.push({ id, name: null, why: 'unknown' })
    else if (!(DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(row.status)) leftOut.push({ id, name: row.name, why: 'closed' })
    else chosen.push(id)
  }

  const shared = await newestBySite(supabase, chosen)
  const partners = [...new Set([...shared.values()].flatMap((o) => o.sites.flatMap((s) => (s.detachmentId ? [s.detachmentId] : []))))]
  const subs = await selectAllInChunks<{ id: string }>([...new Set([...chosen, ...partners])], (chunk) =>
    supabase.from('detachments').select('id').in('parent_detachment_id', chunk).in('status', [...DETACHMENT_ACTIVE_STATUSES]))

  // The others under each commander, asked once per commander.
  const theirs = new Set<string>()
  const commanders = new Map<string, string>()
  let uncommanded = false
  for (const id of chosen) {
    if (theirs.has(id)) continue
    const { commander, sites } = await getCommanderSites(id)
    if (commander.kind === 'none') uncommanded = true
    else commanders.set(commander.employeeId, commander.name)
    for (const site of sites) theirs.add(site.id)
  }

  const candidates = [...new Set([...chosen, ...partners, ...subs.map((s) => s.id), ...theirs])]
  const [facts, newest] = await Promise.all([loadOrderFacts(supabase, candidates, today), newestBySite(supabase, candidates)])
  const staffed = facts.sites.filter((s) => s.lines.length > 0)
  const chosenStaffed = staffed.filter((s) => chosen.includes(s.id))
  for (const id of chosen) {
    if (!chosenStaffed.some((s) => s.id === id)) leftOut.push({ id, name: byId.get(id)?.name ?? null, why: 'nobody' })
  }

  // Last time's detachments: the ones whose own newest order is still the one they share with a chosen detachment.
  const lastOrders = new Set(chosenStaffed.flatMap((s) => newest.get(s.id)?.id ?? []))
  const again = staffed.filter((s) => !chosen.includes(s.id) && lastOrders.has(newest.get(s.id)?.id ?? ''))
  const ticked = [...chosenStaffed, ...again].map((s) => s.id)
  ticked.push(...staffed.filter((s) => s.mainId && ticked.includes(s.mainId) && !ticked.includes(s.id)).map((s) => s.id))

  return {
    sites: staffed.map((s) => ({ id: s.id, name: s.name, mainId: s.mainId, lastOrderId: newest.get(s.id)?.id ?? null })),
    ticked,
    leftOut,
    commander: !uncommanded && commanders.size === 1 ? [...commanders.values()][0] : null,
    facts: facts.sites,
    stamp: createHash('sha256').update(JSON.stringify(facts.sites.map((s) => s.lines))).digest('hex'),
  }
}
