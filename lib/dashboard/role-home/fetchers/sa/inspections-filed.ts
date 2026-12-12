import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { currentSaPeriod, readSaPeriods } from '@/lib/sa-payroll/periods'
import { readFailed } from '@/lib/sa-payroll/read-failed'

/** A failed read is unknown, never "0 filed": the card says so instead of showing a count. */
export type SaInspectionsFiled = { ok: true; total: number } | { ok: false }

/** Frozen, shared: nothing can mutate the "could not read" answer for the next caller. */
const UNAVAILABLE: Readonly<{ ok: false }> = Object.freeze({ ok: false as const })

/**
 * The window the card counts in: the current SA (B2) payroll period, else the newest one, else (a SUCCESSFUL read that
 * found no periods at all) the trailing 30 PHT days. `null` when the periods could not be read — the caller must not
 * substitute the 30-day window for that, or a read failure would show a plausible-looking count for the wrong window.
 */
async function resolvePeriod(
  supabase: SupabaseClient,
): Promise<{ startIso: string; endIso: string } | null> {
  const periodsRead = await readSaPeriods(supabase)
  if (!periodsRead.ok) return null
  const today = getRequestTodayPHT()
  const period = currentSaPeriod(periodsRead.periods, today) ?? periodsRead.periods[0]
  if (period) {
    return {
      startIso: phtDayBoundsUtc(period.start_date).gteUtc,
      endIso: phtDayBoundsUtc(period.end_date).lteUtc,
    }
  }
  return {
    startIso: phtDayBoundsUtc(addDaysPHT(today, -30)).gteUtc,
    endIso: phtDayBoundsUtc(today).lteUtc,
  }
}

/**
 * Count the SA's filed inspections across all 4 inspection tables in the current payroll period window.
 *
 * Tables:
 *   sa_inspections_sp               — McDonalds SP (store_id → detachments)
 *   sa_inspections_planet_sports_sp — Planet Sports SP (store_id)
 *   sa_inspections_det              — Other detachment (detachment_id)
 *   sa_inspections_planet_sports_det — Planet Sports det (detachment_id)
 *
 * All 4 share the columns: sa_id, submitted_at, review_status. Queries run in parallel; counts are summed.
 *
 * Strict: a failed periods read, or ANY one of the four counts failing (`error`, or status 0 — supabase-js resolves
 * failures rather than throwing), returns `{ ok: false }`. Summing three good counts and a failed fourth would show a
 * confident, too-low number.
 */
export async function getSaInspectionsFiled(
  supabase: unknown,
  saEmployeeId: string,
): Promise<SaInspectionsFiled> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = supabase as any
    const period = await resolvePeriod(sb as SupabaseClient)
    if (!period) return UNAVAILABLE
    const tables = [
      'sa_inspections_sp',
      'sa_inspections_planet_sports_sp',
      'sa_inspections_det',
      'sa_inspections_planet_sports_det',
    ] as const

    const results = await Promise.all(
      tables.map((t) =>
        Promise.resolve(
          sb
            .from(t)
            .select('id', { count: 'exact', head: true })
            .eq('sa_id', saEmployeeId)
            .gte('submitted_at', period.startIso)
            .lte('submitted_at', period.endIso)
            .is('deleted_at', null),
        ) as Promise<{ count: number | null; error: unknown; status?: number }>,
      ),
    )
    // A null count with no error is not a zero either.
    if (results.some((r) => readFailed(r) || typeof r.count !== 'number')) return UNAVAILABLE
    return { ok: true, total: results.reduce((a, r) => a + (r.count as number), 0) }
  } catch {
    return UNAVAILABLE
  }
}
