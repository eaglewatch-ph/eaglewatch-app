// The reads behind the list, the tab strip and the site page (server). Every read throws when it does not answer.
import 'server-only'
import type { ExitSnapshotRow } from '@/lib/employees/supervisor-changes'
import type { PositionHistoryRow } from '@/lib/employees/supervisor-periods'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { RemovalRecords } from './changes'
import { loadOrderFacts } from './facts'
import { buildPromotionList, siteStatusOf, type PromotionList } from './list-build'
import { loadSiteOrders } from './records'
import { loadSignatories } from './signatories'
import type { FactSite, SavedOrder, SiteOrderStatus } from './types'

export type { PromotionList, PromotionListSite } from './list-build'

/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase client boundary */
const PERIOD_COLUMNS = 'id, employee_id, detachment_id, detachment_name, position, started_on, ended_on, reason, end_reason, source, merged_away, '
  + 'evidence_order_id, created_at, created_by, closed_by, detachments!detachment_id(name)'
const EXIT_COLUMNS = 'id, employee_id, detachment_id, detachment_name, exit_status, exited_at'

/** What says why someone on a saved order is gone: read only for those who are no longer on that site today. */
export async function loadRemovalRecords(supabase: any, orders: readonly SavedOrder[], sites: readonly FactSite[]): Promise<RemovalRecords> {
  const here = new Set(sites.flatMap((s) => s.lines.map((l) => `${s.id}:${l.employeeId}`)))
  const gone = [...new Set(orders.filter((o) => o.state !== 'cancelled').flatMap((o) => o.sites.flatMap((s) =>
    s.lines.flatMap((l) => (l.employeeId && !here.has(`${s.detachmentId}:${l.employeeId}`) ? [l.employeeId] : [])))))]
  const [periods, exits] = await Promise.all([
    selectAllInChunks<PositionHistoryRow>(gone, (chunk) =>
      supabase.from('supervisor_position_history').select(PERIOD_COLUMNS).in('employee_id', chunk)),
    selectAllInChunks<ExitSnapshotRow>(gone, (chunk) =>
      supabase.from('supervisor_exit_snapshots').select(EXIT_COLUMNS).in('employee_id', chunk)),
  ])
  return { periods, exits }
}

export async function loadPromotionList(supabase: any, today: string): Promise<PromotionList> {
  const [facts, signatories] = await Promise.all([loadOrderFacts(supabase, 'all', today), loadSignatories(supabase)])
  const { orders, waivers } = await loadSiteOrders(supabase, facts.sites.map((s) => s.id))
  const records = await loadRemovalRecords(supabase, orders, facts.sites)
  return buildPromotionList({ facts, orders, waivers, records, signatories, today })
}

export interface SiteStatusDetail {
  /** Today's people of the detachment; `lines` is empty for a closed one or one with nobody to list. */
  site: FactSite
  status: SiteOrderStatus
  /** Every order naming the detachment, cancelled ones too. */
  orders: SavedOrder[]
}

export async function loadSiteDetail(supabase: any, siteId: string, today: string): Promise<SiteStatusDetail> {
  const { orders, waivers } = await loadSiteOrders(supabase, [siteId])
  // The comparison reads whole orders, so the other sites of these orders too.
  const ids = [...new Set([siteId, ...orders.flatMap((o) => o.sites.flatMap((s) => (s.detachmentId ? [s.detachmentId] : [])))])]
  const facts = await loadOrderFacts(supabase, ids, today)
  const records = await loadRemovalRecords(supabase, orders, facts.sites)
  const site = facts.sites.find((s) => s.id === siteId)
  if (!site) throw new Error('The detachment was not found.')
  return { site, status: siteStatusOf(siteId, { facts, orders, waivers, records, today }), orders }
}

/** loadSiteDetail's status alone. */
export async function loadSiteStatus(supabase: any, siteId: string, today: string): Promise<SiteOrderStatus> {
  return (await loadSiteDetail(supabase, siteId, today)).status
}
