// app/dashboard/admin/deployment/expiring-files/overview/hard-copy-queries.ts
//
// Server loaders of the Overview "Hard copies outstanding" card (no 'use server': not entry points; the action file authorizes). Every read goes
// through the CALLER's client (the projection RPCs are SECURITY INVOKER, RLS applies). A failed read returns null so the card says so, never
// "0 outstanding" (badges rule).
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadCopyStatusList, loadHardCopyOverview as loadOverviewCounts, loadPromiseDeliveryState } from '@/lib/doc201/copy-status'
import type { PromiseDeliveryRow } from '@/lib/doc201/copy-badges'
import { loadEmployeeTypes } from '@/lib/doc201/employee-types'
import { canViewSection, type AdminAccess } from '@/lib/admin-rbac/access'
import {
  isCardRow, rollupHardCopyCounts, toOutstandingRow, toPromiseRow,
  type HardCopyDetachmentRow, type HardCopyView, type OutstandingFilter, type OutstandingRow, type PromiseRow,
} from './hard-copy-card'

/**
 * Delivery state of promise reminders is for HR: the admin tier AND view access to Deployment or Human Resources. This is the same rule the
 * SECURITY DEFINER function applies inside (doc201_promise_delivery_state), repeated here so a viewer outside it gets no column at all instead of
 * an empty one.
 */
export const canSeePromiseDelivery = (access: AdminAccess | null): boolean =>
  !!access && access.isAdmin && (canViewSection(access, 'deployment') || canViewSection(access, 'human-resources'))

/**
 * The Hard copies card (per-detachment roll-up of the counts, + names) AND the headline tile's past-due figure from ONE overview RPC (one run of the
 * projection, #2064). The past-due figure is the count of the Past due date list (promise_overdue rows of BOTH lanes, no expiry / detachment filter)
 * because the tile opens that list; it is NOT the sum of the card's overdue column. A failed read returns null parts ("unavailable" / "couldn't load"),
 * never 0 (badges rule); the loader itself never throws.
 */
export async function loadHardCopyOverview(today: string): Promise<{ card: HardCopyDetachmentRow[] | null; pastDue: number | null }> {
  try {
    const supabase = await createClient()
    const [overview, dets] = await Promise.all([
      loadOverviewCounts(supabase, today),
      fetchAllRows<{ id: string; name: string }>(() => (supabase as any).from('detachments').select('id, name').order('id', { ascending: true })),
    ])
    return { card: rollupHardCopyCounts(overview.counts, new Map(dets.map((d) => [d.id, d.name]))), pastDue: overview.pastDue }
  } catch (error) {
    console.error('[doc201] loadHardCopyOverview', { error })
    return { card: null, pastDue: null }
  }
}

/**
 * The rows behind ONE card number (a card column, optionally one detachment): the projection filtered by the column, kept to the card's own row
 * predicate (isCardRow). The projection is read in ONE statement (loadCopyStatusList: one consistent snapshot over only the columns the list reads, computed once instead of once per 100-row page; #1894, #3381). Undated documents are included, exactly
 * as the counts include them. null = the read failed (the view says so, never "nothing outstanding").
 */
export async function loadOutstandingHardCopies(
  filter: OutstandingFilter, detachmentId: string | null, today: string,
): Promise<OutstandingRow[] | null> {
  try {
    const supabase = await createClient()
    const rows = await loadCopyStatusList(supabase, { today, detachmentId, filter })
    const card = rows.filter(isCardRow)
    const types = await loadEmployeeTypes(supabase, card.map((r) => r.employee_id))
    return card.map((r) => toOutstandingRow(r, types.get(r.employee_id) ?? null))
  } catch (error) {
    console.error('[doc201] loadOutstandingHardCopies', { detachmentId, error })
    return null
  }
}

/**
 * The rows of the Overdue promises (promise_overdue, both lanes) or With supervisors (with_supervisor) view. Delivery state is attached only
 * when `showDelivery`; a delivery read that fails leaves the column empty rather than failing the list. null = the list itself failed.
 */
export async function loadHardCopyList(
  view: Exclude<HardCopyView, 'detachments'>, today: string, showDelivery: boolean,
): Promise<PromiseRow[] | null> {
  try {
    const supabase = await createClient()
    const rows = (await loadCopyStatusList(supabase, { today, filter: view === 'overdue' ? 'promise_overdue' : 'with_supervisor' }))
      .filter((r) => r.lane_state === 'active')
    const types = await loadEmployeeTypes(supabase, rows.map((r) => r.employee_id))
    const typeOf = (id: string) => types.get(id) ?? null
    if (!showDelivery) return rows.map((r) => toPromiseRow(r, undefined, typeOf(r.employee_id)))
    let delivery = new Map<string, PromiseDeliveryRow>()
    try {
      delivery = await loadPromiseDeliveryState(supabase, rows.map((r) => r.promise_id).filter((x): x is string => !!x))
    } catch (error) {
      console.error('[doc201] loadHardCopyList delivery', { error })
    }
    return rows.map((r) => {
      const d = r.promise_id ? delivery.get(r.promise_id) : undefined
      return toPromiseRow(r, d ? { state: d.state, sentAt: d.sent_at } : null, typeOf(r.employee_id))
    })
  } catch (error) {
    console.error('[doc201] loadHardCopyList', { error })
    return null
  }
}
