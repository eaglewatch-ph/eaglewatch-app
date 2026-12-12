// lib/sa-payroll/roster.ts
// The SA roster query used by the payroll/stats pages, extracted for the
// anomaly rules + period digest. Same shape, same dedupe.
//
// Permanent-out SAs (lib/employee-statuses.ts terminal set) are EXCLUDED by
// default — the anomaly rules must not count a dismissed SA in their
// denominators. The period digest opts in via `includePermanentOut` and then
// keeps only permanent-out SAs with real activity in the period (see
// hasPeriodActivity in period-digest.ts).

import type { SupabaseClient } from '@supabase/supabase-js'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { phtDateOf } from './duty-ledger'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export type SaRosterRow = { id: string; full_name: string; user_id: string | null; permanentOut: boolean }

/**
 * `{ ok:false }` on ANY read error (a failed read is unknown, never an empty roster).
 *
 * PAGED through `fetchAllRows` (unique `id` order appended on every page): the rows are ASSIGNMENT rows, not
 * distinct SAs — one SA can hold many detachment assignments — so an unpaged read silently truncates at
 * PostgREST's 1,000-row ceiling and an SA whose rows sit past it would vanish. The `seen` dedupe below runs only
 * AFTER every page is in.
 */
export async function readSaRoster(
  supabase: SupabaseClient,
  opts?: { includePermanentOut?: boolean },
): Promise<{ ok: true; roster: SaRosterRow[] } | { ok: false }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let data: any[]
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data = await fetchAllRows<any>(() => (supabase as any)
      .from('detachment_supervisors')
      .select('position, employees!employee_id(id, full_name, user_id, employee_type, status)')
      .eq('position', 'Security Assistant'))
  } catch (error) {
    console.error('[sa-payroll] SA roster read failed', error)
    return { ok: false }
  }
  const seen = new Set<string>()
  const out: SaRosterRow[] = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of data as any[]) {
    const e = r.employees
    if (!e || e.employee_type !== 'sa') continue
    const permanentOut = isPermanentOutStatus(e.status)
    if (permanentOut && !opts?.includePermanentOut) continue
    if (seen.has(e.id)) continue
    seen.add(e.id)
    out.push({ id: e.id, full_name: e.full_name, user_id: e.user_id ?? null, permanentOut })
  }
  out.sort((a, b) => a.full_name.localeCompare(b.full_name))
  return { ok: true, roster: out }
}

/** The RPC refuses more than this many ids per call (sa_first_soundoff_dates, migration 20261013080000). */
const FIRST_SOUNDOFF_CHUNK = 500

/**
 * PHT date of each SA's FIRST sound-off ever, or null for an SA with none.
 *
 * The left-censoring anchor for `computeObligations`' `firstActivityBySa`: a
 * payroll period that ended before this date could never have been submitted
 * (the ledger had nothing to pair), so the compliance matrix hatches it out
 * and the nudge/digest never chase it. MIN(submitted_at) per sa_id has no clean
 * PostgREST group-by spelling, so ONE `sa_first_soundoff_dates` RPC answers for
 * every SA at once (it used to be one request per SA, about 30). The RPC is SECURITY INVOKER, so RLS applies to the
 * caller exactly as it did to the per-SA reads.
 *
 * `null` for an SA = this SA is absent from the answer = no live sound-off (a real "never filed");
 * `{ ok:false }` = the read failed (an error, a status-0 network failure, or an answer that is not a list) - never a
 * partial map, which would read as "no pre-data exemption" and make every pre-data period look owed. Ids go in chunks
 * of 500 (the RPC's bound); the roster is ~30, so that is one request.
 */
export async function readFirstSoundoffDates(
  supabase: SupabaseClient,
  saIds: string[],
): Promise<{ ok: true; dates: Record<string, string | null> } | { ok: false }> {
  const unique = [...new Set(saIds)]
  const chunks: string[][] = []
  for (let i = 0; i < unique.length; i += FIRST_SOUNDOFF_CHUNK) chunks.push(unique.slice(i, i + FIRST_SOUNDOFF_CHUNK))
  const dates: Record<string, string | null> = Object.fromEntries(unique.map((id) => [id, null]))
  try {
    const answers = await Promise.all(chunks.map((p_sa_ids) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Promise.resolve((supabase as any).rpc('sa_first_soundoff_dates', { p_sa_ids }))))
    for (const { data, error } of answers) {
      if (error || !Array.isArray(data)) {
        console.error('[sa-payroll] first sound-off read failed', { code: error?.code, error })
        return { ok: false }
      }
      for (const r of data as Array<{ sa_id: string; first_at: string | null }>) {
        if (r.sa_id in dates && r.first_at) dates[r.sa_id] = phtDateOf(r.first_at)
      }
    }
  } catch (error) {
    console.error('[sa-payroll] first sound-off read failed', { error })
    return { ok: false }
  }
  return { ok: true, dates }
}
