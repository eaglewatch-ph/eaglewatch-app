// Server reads behind the Reconcile page's guard figures. Pure tally lives in coverage.ts.
import { selectAllInChunks, chunkIds } from '@/lib/supabase/chunked-in'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES } from '@/lib/employee-statuses'
import {
  tallyCoverage, applyLastSoundoffs, needsSoundoffLookback, LAST_SOUNDOFF_WINDOW_DAYS, ON_SHIFT_MAX_AGE_MS,
  type GuardCoverage, type PostedEmployee, type ShiftSoundoff,
} from '@/lib/mcdo-stores/coverage'

// The last-sound-off lookback is ONE grouped call per this many detachments (mcdo_last_soundoffs, migration 20261125100100). The ids
// travel in the RPC body, not a URL, so this only bounds one response (at most this many rows, under PostgREST's 1,000-row cap).
const LOOKBACK_CHUNK = 500
// Same employee-type rule as lib/staffing/on-duty.ts for a non-office detachment: guards and supervisors.
const POSTED_EMPLOYEE_TYPES = ['guard', 'supervisor']

/**
 * Posted + on-shift-now for every detachment given, plus "last sound-off" where nobody is on shift.
 * `supabase` is the RLS server client. Every read throws on error (the caller shows "unavailable"): a quietly
 * short result would show guarded stores as unguarded. `nowIso` is the request's server time, `today` its PHT date.
 */
export async function loadGuardCoverage(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachments: { id: string; status: string }[],
  today: string,
  nowIso: string,
): Promise<Map<string, GuardCoverage>> {
  const ids = detachments.map((d) => d.id)
  if (ids.length === 0) return new Map()
  const shiftSince = new Date(Date.parse(nowIso) - ON_SHIFT_MAX_AGE_MS).toISOString()

  const [posted, atThese] = await Promise.all([
    selectAllInChunks<PostedEmployee & { id: string }>(ids, (chunk) =>
      supabase.from('employees').select('id, full_name, detachment_id')
        .in('detachment_id', chunk).in('status', [...EMPLOYEE_ON_DUTY_COUNTED_STATUSES])
        .in('employee_type', POSTED_EMPLOYEE_TYPES)),
    // Only a Start filed in the last 24 h can still be "on shift now", and its End (if any) is later still.
    selectAllInChunks<ShiftSoundoff & { id: string }>(ids, (chunk) =>
      supabase.from('guard_soundoffs').select('id, guard_id, detachment_id, type, submitted_at')
        .in('detachment_id', chunk).is('deleted_at', null).in('type', ['start', 'end'])
        .gte('submitted_at', shiftSince)),
  ])
  // A guard's LAST start/end decides, wherever it was filed: an End (or a Start) at some other detachment after
  // the Start here ends this shift. Read those guards' recent start/ends too, and let pickOnShift pick the winner.
  const guardIds = [...new Set(atThese.map((s) => s.guard_id))]
  const byGuard = await selectAllInChunks<ShiftSoundoff & { id: string }>(guardIds, (chunk) =>
    supabase.from('guard_soundoffs').select('id, guard_id, detachment_id, type, submitted_at')
      .in('guard_id', chunk).is('deleted_at', null).in('type', ['start', 'end'])
      .gte('submitted_at', shiftSince))
  const recent = [...new Map([...atThese, ...byGuard].map((s) => [s.id, s])).values()]
  const coverage = tallyCoverage(ids, posted, recent, nowIso)

  const since = phtDayBoundsUtc(addDaysPHT(today, -(LAST_SOUNDOFF_WINDOW_DAYS - 1))).gteUtc
  const lookIds = detachments.filter((d) => needsSoundoffLookback(d.status, coverage.get(d.id)!)).map((d) => d.id)
  const lastIsoByDet = new Map<string, string>()
  // One indexed LIMIT 1 per id inside the database (idx_guard_soundoffs_det_submitted), SECURITY INVOKER so the caller's RLS still applies
  // to the sound-offs it can see. A failed call throws: a quietly short result would show guarded stores as never sounded off.
  const lookups = await Promise.all(chunkIds(lookIds, LOOKBACK_CHUNK).map((chunk) =>
    supabase.rpc('mcdo_last_soundoffs', { p_detachment_ids: chunk, p_since: since })))
  for (const res of lookups as { data: { detachment_id: string; last_submitted_at: string }[] | null; error: unknown }[]) {
    if (res.error || !Array.isArray(res.data)) throw new Error('mcdo-reconcile: last sound-off lookup failed')
    for (const row of res.data) lastIsoByDet.set(row.detachment_id, row.last_submitted_at)
  }
  applyLastSoundoffs(coverage, lastIsoByDet)
  return coverage
}
