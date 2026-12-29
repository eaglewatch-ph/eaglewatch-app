// lib/dmc/load-supervisor-view.ts — server-only. The reads only the supervisors' portal DMC makes. Callers pass sites their
// own access check admitted.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { addDaysPHT } from '@/lib/datetime/pht'
import { loadDmcGuardPool, type DmcPoolGuard } from '@/lib/dmc/guard-pool'
import { buildBlankDayFacts, type BlankDayFacts, type DarLine, type DutyRecord } from '@/lib/dmc/supervisor-view'
import type { DmcSiteStatus } from '@/lib/dmc/cell-types'

/**
 * Each site's rostered guards: assigned to it, on duty or borrowed, not a placeholder (every employee type). Taken from the
 * "Add Guard" pool when the site is in it; a site the pool does not cover (no client) is read with the same loader.
 */
export async function loadRosteredGuards(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  input: { detachmentIds: string[]; pool: DmcPoolGuard[]; poolDetachmentIds: string[]; periodStart: string; periodEnd: string },
): Promise<Map<string, DmcPoolGuard[]>> {
  const covered = new Set(input.poolDetachmentIds)
  const missing = input.detachmentIds.filter((id) => !covered.has(id))
  const extra = missing.length
    ? await loadDmcGuardPool(supabase, { detachmentIds: missing, periodStart: input.periodStart, periodEnd: input.periodEnd })
    : []
  const bySite = new Map<string, DmcPoolGuard[]>(input.detachmentIds.map((id) => [id, []]))
  for (const g of [...input.pool, ...extra]) {
    if (g.addability === 'on_duty') bySite.get(g.detachmentId)?.push(g)
  }
  return bySite
}

/**
 * What tells "Off" from "not recorded" on a rostered guard's empty date. null when ANY of the reads failed (logged): the grid
 * then keeps its "x" everywhere.
 */
export async function loadBlankDayFacts(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  input: { detachmentIds: string[]; guardIds: string[]; periodStart: string; periodEnd: string; today: string },
): Promise<BlankDayFacts | null> {
  const { detachmentIds, guardIds, periodStart, periodEnd, today } = input
  if (guardIds.length === 0) return buildBlankDayFacts([], [], [])
  // Only a day before today can read "Off".
  const yesterday = addDaysPHT(today, -1)
  const linesTo = periodEnd < yesterday ? periodEnd : yesterday
  try {
    // Service role on purpose: row security hides a guard's record at a site outside the viewer's scope, and a hidden record
    // would read as "Off". The guard ids are rostered guards of the admitted sites; only the record's date and site are read.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const [lines, records, starts] = await Promise.all([
      linesTo < periodStart
        ? []
        : fetchAllRows<DarLine>(() =>
          supabase
            .from('dar_entries')
            .select('id, detachment_id, work_date, guard_id, draft_or_submitted')
            // wide-scope-ok: supervisor-portal scope, max 26 detachments
            .in('detachment_id', detachmentIds)
            .gte('work_date', periodStart)
            .lte('work_date', linesTo)
            .order('work_date')),
      selectAllInChunks<DutyRecord>(guardIds, (chunk) =>
        admin
          .from('dtr_entries')
          .select('id, guard_id, work_date, detachment_id')
          .in('guard_id', chunk)
          .gte('work_date', periodStart)
          .lte('work_date', periodEnd)),
      selectAllInChunks<{ id: string; start_date: string | null }>(guardIds, (chunk) =>
        supabase.from('employees').select('id, start_date').in('id', chunk)),
    ])
    return buildBlankDayFacts(lines, records, starts)
  } catch (e) {
    console.error('[dmc] blank-day read failed', e)
    return null
  }
}

type DmcDocRow = {
  detachment_id: string; signed_at: string | null; sign_method: string | null; client_id: string | null
  detachments: { client_id: string | null } | null
}

/**
 * The signed status per site for the period; a site with no document is absent from the map. A failed read is
 * "unavailable" for every site, never "not signed", and never throws into the chart. `detachmentIds` must be sites the
 * portal's access check admitted.
 *
 * The session read of dmc_documents is limited by RLS to dmc_viewer_detachment_ids(). The portal's own gate
 * (detachment_supervisors rows of the resolved employee) can admit a viewer that helper does not (for example a login
 * linked to two primary employee rows), so the session read returned nothing and the chip wrongly said "not signed"
 * (#2540). So the status comes from the service client, reading ONLY signed_at / sign_method (never the document;
 * client_id only for the check below). Like the staff policy, a non-admin sees only a row of the store's CURRENT client (a
 * store that moved clients must not show the old client's signature); the current client is embedded in the same query.
 * payroll_periods stays on the session client: any active user reads it.
 */
export async function loadSiteDmcStatuses(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  input: { detachmentIds: string[]; periodStart: string; periodEnd: string; isAdmin: boolean },
): Promise<Map<string, DmcSiteStatus>> {
  const { detachmentIds, periodStart, periodEnd, isAdmin } = input
  const unavailable = () => new Map<string, DmcSiteStatus>(detachmentIds.map((id) => [id, { state: 'unavailable' }]))
  const out = new Map<string, DmcSiteStatus>()
  if (detachmentIds.length === 0) return out
  try {
    const { data: ppRow, error: ppErr } = await supabase
      .from('payroll_periods')
      .select('period_code')
      .lte('start_date', periodStart)
      .gte('end_date', periodEnd)
      .limit(1)
      .maybeSingle()
    if (ppErr) return unavailable()
    const periodCode = (ppRow as { period_code: string } | null)?.period_code
    if (!periodCode) return out
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (createAdminClient() as any)
      .from('dmc_documents')
      .select('detachment_id, signed_at, sign_method, client_id, detachments!detachment_id(client_id)')
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', detachmentIds)
      .eq('period_code', periodCode)
      .eq('period_type', 'payroll')
      .is('voided_at', null)
    if (error) return unavailable()
    // One live document per site and period (dmc_documents_live_uniq).
    for (const doc of (data ?? []) as DmcDocRow[]) {
      // The store's CURRENT client rides in this same statement (as the policy checks it), not a snapshot taken earlier
      // in the render. Without it, ownership is unknown: unavailable, never "not signed".
      if (!isAdmin && (!doc.detachments || Array.isArray(doc.detachments))) {
        out.set(doc.detachment_id, { state: 'unavailable' })
      } else if (isAdmin || doc.client_id === doc.detachments?.client_id) {
        out.set(doc.detachment_id, doc.signed_at ? { state: 'signed', method: doc.sign_method } : { state: 'unsigned' })
      }
    }
    return out
  } catch {
    return unavailable()
  }
}
