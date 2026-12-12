// app/dashboard/reports/securityassistant/soundoff/duplicate-check.ts
// The SA sound-off duplicate check, used by submitSASoundoff. A plain module
// (not 'use server') so it is not its own POST endpoint and can be unit tested.

import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

// Duplicate detection. Mirrors the guard-side rule:
//   - start / end: same shift + same type within the last 6h (loose enough
//     to allow a second NS Start filed the next evening of the same Manila
//     calendar date — two real shifts that just happen to share a date).
//   - day_off: one per Asia/Manila calendar date.
// DS and NS in the same day are fine because they're different shift values.
export async function findDuplicateSASoundoff(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  saId: string,
  type: string,
  shift: string | null,
): Promise<{ id: string; type: string; shift: string | null; submitted_at: string } | null> {
  let q = supabase
    .from('sa_soundoffs')
    .select('id, type, shift, submitted_at')
    .eq('sa_id', saId)
    .eq('type', type)
    .is('deleted_at', null)
  if (type === 'day_off') {
    // The PHT day, not the UTC one: naive `T00:00Z`..`T23:59Z` bounds missed
    // every day-off filed before 8 AM Manila, which let an SA file a second one
    // (2026-08-23 7:41 AM twice 10 s apart; 2026-09-06 7:54 and 8:36 AM). The
    // guard-side check was fixed the same way in #578.
    const { gteUtc, lteUtc } = phtDayBoundsUtc(getRequestTodayPHT())
    q = q.gte('submitted_at', gteUtc).lte('submitted_at', lteUtc)
  } else {
    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()
    q = q.gte('submitted_at', sixHoursAgo)
    if (shift) q = q.eq('shift', shift)
  }
  const { data } = await q.order('submitted_at', { ascending: false }).limit(1).maybeSingle()
  return data ?? null
}
