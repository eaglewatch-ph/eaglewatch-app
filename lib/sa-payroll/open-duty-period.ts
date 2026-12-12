// lib/sa-payroll/open-duty-period.ts
//
// Resolve a requested `?period=` id to its CANONICAL SA period, independently of any scan window.
// The deduped period list holds ONE id per window, so a link carrying the other batch's id can never be found
// in it; and a window built only from the initially selected periods could never learn the requested one is older.

import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { SaPeriod } from './periods'
import { readFailed } from './read-failed'
import { UUID_RE } from '@/lib/uuid'

export type RequestedPeriod = { status: 'found'; period: SaPeriod } | { status: 'unknown' } | { status: 'unavailable' }

export async function resolveRequestedPeriod(supabase: SupabaseClient, periodId: string, allPeriods: SaPeriod[]): Promise<RequestedPeriod> {
  const direct = allPeriods.find((p) => p.id === periodId)
  if (direct) return { status: 'found', period: direct }
  // Not a UUID: PostgREST would answer 22P02 (an error), which must not read as "unavailable".
  if (!UUID_RE.test(periodId)) return { status: 'unknown' }
  let row: { id: string; start_date: string; end_date: string } | null
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await (supabase as any).from('payroll_periods').select('id, start_date, end_date').eq('id', periodId).maybeSingle()
    if (readFailed(res)) { console.error('[sa-payroll] requested period lookup failed', res.error); return { status: 'unavailable' } }
    row = res.data ?? null
  } catch (e) {
    console.error('[sa-payroll] requested period lookup failed', e)
    return { status: 'unavailable' }
  }
  if (!row) return { status: 'unknown' }
  const canonical = allPeriods.find((p) => p.start_date === row!.start_date && p.end_date === row!.end_date)
  return canonical ? { status: 'found', period: canonical } : { status: 'unknown' }
}
