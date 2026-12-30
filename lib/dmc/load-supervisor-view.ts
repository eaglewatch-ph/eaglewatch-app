// lib/dmc/load-supervisor-view.ts — server-only. The reads only the supervisors' portal DMC makes. Callers pass sites their
// own access check admitted.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadDmcGuardPool, type DmcPoolGuard } from '@/lib/dmc/guard-pool'
import { loadSoundoffAnchorRows } from '@/lib/dmc/load-soundoff-anchor-rows'
import { soundoffFetchWindow, soundoffWorkDates, type DmcAnchorRow } from '@/lib/dmc/soundoffs-by-guard-date'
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
 * The DAR lines of the period's dates through today (a day shift is judged the same evening; blankDays itself refuses "Off"
 * from today on). null when the read failed (logged). Callers read these BEFORE the duty cells: see the page.
 */
export async function loadDarLines(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  input: { detachmentIds: string[]; periodStart: string; periodEnd: string; today: string },
): Promise<DarLine[] | null> {
  const { detachmentIds, periodStart, periodEnd, today } = input
  const linesTo = periodEnd < today ? periodEnd : today
  if (linesTo < periodStart) return []
  try {
    return await fetchAllRows<DarLine>(() =>
      supabase
        .from('dar_entries')
        .select('id, detachment_id, work_date, guard_id, draft_or_submitted')
        // wide-scope-ok: supervisor-portal scope, max 26 detachments
        .in('detachment_id', detachmentIds)
        .gte('work_date', periodStart)
        .lte('work_date', linesTo)
        .order('work_date'))
  } catch (e) {
    console.error('[dmc] blank-day read failed', e)
    return null
  }
}

/**
 * What tells "Off" from "not recorded" on a rostered guard's empty date, and which dates have a submitted DAR. null when ANY of
 * the reads failed (logged; `lines` null = the DAR read did): the grid then keeps its "x" everywhere and judges no DAR-owned
 * date short.
 */
export async function loadBlankDayFacts(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  input: {
    /** loadDarLines of the sites shown. They are used even with no rostered guard: they also decide whether a DAR-owned date
     *  is judged short. */
    lines: DarLine[] | null
    guardIds: string[]; periodStart: string; periodEnd: string
    /** The page's all-site sound-off rows (loadSoundoffAnchorRows) for the guards with a sound-off on screen. */
    anchorRows: readonly DmcAnchorRow[]
  },
): Promise<BlankDayFacts | null> {
  const { lines, guardIds, periodStart, periodEnd, anchorRows } = input
  if (!lines) return null
  try {
    // Service role on purpose: row security hides a guard's record at a site outside the viewer's scope, and a hidden record
    // would read as "Off". The guard ids are rostered guards of the admitted sites; only the record's date and site are read.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    // A rostered guard with no sound-off on screen may still have one at another site.
    const read = new Set(anchorRows.map((r) => r.guard_id))
    const [records, starts, otherRows] = await Promise.all([
      selectAllInChunks<DutyRecord>(guardIds, (chunk) =>
        admin
          .from('dtr_entries')
          .select('id, guard_id, work_date, detachment_id')
          .in('guard_id', chunk)
          .gte('work_date', periodStart)
          .lte('work_date', periodEnd)),
      selectAllInChunks<{ id: string; start_date: string | null }>(guardIds, (chunk) =>
        supabase.from('employees').select('id, start_date').in('id', chunk)),
      loadSoundoffAnchorRows(guardIds.filter((id) => !read.has(id)), soundoffFetchWindow(periodStart, periodEnd)),
    ])
    // Dated by the grid's own rule: a night End belongs to its Start's date. The rule has no site term.
    const rows = [...anchorRows, ...otherRows].map((r) => ({ ...r, detachment_id: null }))
    const workDates = soundoffWorkDates(rows)
    return buildBlankDayFacts(lines, records, starts, rows.map((r) => ({ guard_id: r.guard_id, work_date: workDates.get(r.id)! })))
  } catch (e) {
    console.error('[dmc] blank-day read failed', e)
    return null
  }
}

type DmcDocRow = {
  detachment_id: string; period_code: string; period_start: string; period_end: string
  signed_at: string | null; sign_method: string | null; client_id: string | null
  detachments: { client_id: string | null } | null
}

/**
 * The signed status per site for the period; a site with no document is absent from the map. The period is the one of the
 * site's OWN batch, and the document must carry that period's code and dates (codes repeat across batches, and a period's
 * dates can move under its code). A failed read is "unavailable" for every site, never "not signed", and never throws into
 * the chart. `sites` must be sites the portal's access check admitted.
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
  input: { sites: { id: string; batchId: string | null }[]; periodStart: string; periodEnd: string; isAdmin: boolean },
): Promise<Map<string, DmcSiteStatus>> {
  const { sites, periodStart, periodEnd, isAdmin } = input
  const detachmentIds = sites.map((s) => s.id)
  const unavailable = () => new Map<string, DmcSiteStatus>(detachmentIds.map((id) => [id, { state: 'unavailable' }]))
  const out = new Map<string, DmcSiteStatus>()
  const batchIds = [...new Set(sites.map((s) => s.batchId).filter((b): b is string => !!b))]
  if (batchIds.length === 0) return out
  try {
    const { data: periods, error: ppErr } = await supabase
      .from('payroll_periods')
      .select('batch_id, period_code, start_date, end_date')
      // wide-scope-ok: one batch per site at most, max 26 sites
      .in('batch_id', batchIds)
      .lte('start_date', periodStart)
      .gte('end_date', periodEnd)
      .order('start_date')
      .order('id')
    if (ppErr) return unavailable()
    type Period = { batch_id: string; period_code: string; start_date: string; end_date: string }
    const periodOfBatch = new Map<string, Period>()
    for (const p of (periods ?? []) as Period[]) if (!periodOfBatch.has(p.batch_id)) periodOfBatch.set(p.batch_id, p)
    const periodOfSite = new Map<string, Period>()
    for (const s of sites) {
      const p = s.batchId ? periodOfBatch.get(s.batchId) : undefined
      if (p) periodOfSite.set(s.id, p)
    }
    if (periodOfSite.size === 0) return out
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (createAdminClient() as any)
      .from('dmc_documents')
      .select('detachment_id, period_code, period_start, period_end, signed_at, sign_method, client_id, detachments!detachment_id(client_id)')
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', detachmentIds)
      .in('period_code', [...new Set([...periodOfSite.values()].map((p) => p.period_code))])
      .eq('period_type', 'payroll')
      .is('voided_at', null)
    if (error) return unavailable()
    // One live document per site and period (dmc_documents_live_uniq).
    for (const doc of (data ?? []) as DmcDocRow[]) {
      const p = periodOfSite.get(doc.detachment_id)
      if (!p || doc.period_code !== p.period_code || doc.period_start !== p.start_date || doc.period_end !== p.end_date) continue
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
