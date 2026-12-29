// lib/dmc/load-supervisor-view.ts — server-only. The reads only the supervisors' portal DMC makes. Callers pass sites their
// own access check admitted.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { addDaysPHT } from '@/lib/datetime/pht'
import { loadDmcGuardPool, type DmcPoolGuard } from '@/lib/dmc/guard-pool'
import { buildBlankDayFacts, type BlankDayFacts, type DarLine, type DutyRecord } from '@/lib/dmc/supervisor-view'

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
