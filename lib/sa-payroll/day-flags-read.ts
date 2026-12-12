// lib/sa-payroll/day-flags-read.ts
//
// Open day flags of one DMC. `client` is EITHER the service-role client (admin pages) OR the viewer's own session client: the table's
// SELECT policy admits the admin tier and the DMC's own SA (primary or linked login) and nobody else, so the SA's page reads through
// its session and RLS is the boundary there. A failed read is unknown, never "no flags": callers show "couldn't load", not an empty list.
import { readFailed } from '@/lib/sa-payroll/read-failed'

export type DayFlagRow = { id: string; dmcId: string; workDate: string; note: string; flaggedBy: string; flaggedAt: string }
export type OpenFlagsResult = { ok: true; flags: DayFlagRow[] } | { ok: false }

export async function loadOpenFlagsForDmc(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  dmcId: string,
): Promise<OpenFlagsResult> {
  try {
    // At most one OPEN flag per (dmc, day), so a half-month is <= 17 rows: no paging. Unique ordering (work_date, id).
    const r = await client
      .from('sa_payroll_day_flags')
      .select('id, dmc_id, work_date, note, flagged_by, flagged_at')
      .eq('dmc_id', dmcId)
      .is('cleared_at', null)
      .order('work_date', { ascending: true })
      .order('id', { ascending: true })
    if (readFailed(r) || !Array.isArray(r.data)) return { ok: false }
    return {
      ok: true,
      flags: (r.data as Record<string, string>[]).map((x) => ({
        id: x.id, dmcId: x.dmc_id, workDate: x.work_date, note: x.note, flaggedBy: x.flagged_by, flaggedAt: x.flagged_at,
      })),
    }
  } catch {
    return { ok: false }
  }
}

export function flagsByDate(flags: DayFlagRow[]): Record<string, DayFlagRow> {
  return Object.fromEntries(flags.map((f) => [f.workDate, f]))
}
