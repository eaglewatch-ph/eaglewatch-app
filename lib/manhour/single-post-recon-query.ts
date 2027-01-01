// lib/manhour/single-post-recon-query.ts — fetch the single-post recon views (service-role admin client).
import type { SupabaseClient } from '@supabase/supabase-js'
import type { DtrRow, SoundoffRow } from '@/lib/manhour/single-post-recon'
import { addDaysPHT, eachDayPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { fetchAllRows, fetchAllRowsConcurrent } from '@/lib/dashboard/fetch-all-rows'
import { runWindowed } from '@/lib/supabase/chunked-in'

/** Sound-off windows read at once on the all-sites read. */
const SOUNDOFF_WINDOWS_AT_ONCE = 5

/**
 * Coarse LOWER `submitted_at` bound for a work-date range, so the sound-off view's submitted_at index narrows the scan. There is
 * deliberately NO upper bound: an End anchors to its Start's work_date however old (soundoff_work_date), so an End filed days after
 * its in-range Start must still come back, even for an active store. The lower bound is safe because every row whose business day is
 * >= `from` has submitted_at >= the PHT midnight of `from`: a Start's day is its own PHT date and an End is filed after its Start.
 * One extra day of margin keeps it from ever being the tightest thing in play. work_date stays the exact filter.
 */
export function submittedAtBounds(from: string): { gteUtc: string } {
  return { gteUtc: phtDayBoundsUtc(addDaysPHT(from, -1)).gteUtc }
}

/**
 * Every DTR row and sound-off of the range, for one site or all single-post sites. Both views are paged past PostgREST's 1,000-row
 * response cap, and a lost page throws: a short read would invent and hide flags.
 *
 * The all-sites sound-offs are split by `submitted_at` instead of paged as one query: the view computes `work_date` per row with a
 * function, so each OFFSET page would redo the whole period's work. One window per PHT day up to `to`, then a tail with no upper
 * bound for the Ends filed later (after `to`, only an End can still belong to the range: a Start or Day-off has its own date).
 */
export async function fetchSinglePostReconData(
  admin: SupabaseClient,
  from: string,
  to: string,
  detachmentId?: string,
): Promise<{ dtrRows: DtrRow[]; soundoffRows: SoundoffRow[] }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = admin as any
  const dtrQuery = () => {
    const q = sb.from('v_single_post_dtr').select('*').gte('work_date', from).lte('work_date', to).order('work_date')
    return detachmentId ? q.eq('detachment_id', detachmentId) : q
  }
  const bounds = submittedAtBounds(from)
  const soundoffQuery = () => sb.from('v_single_post_soundoffs').select('*').gte('work_date', from).lte('work_date', to)
  const soundoffs = async (): Promise<SoundoffRow[]> => {
    if (detachmentId) {
      return fetchAllRows<SoundoffRow>(() => soundoffQuery().gte('submitted_at', bounds.gteUtc).eq('detachment_id', detachmentId))
    }
    const dayStart = (day: string) => phtDayBoundsUtc(day).gteUtc
    const windows = [
      ...eachDayPHT(addDaysPHT(from, -1), to).map((day) => () =>
        soundoffQuery().gte('submitted_at', dayStart(day)).lt('submitted_at', dayStart(addDaysPHT(day, 1)))),
      () => soundoffQuery().gte('submitted_at', dayStart(addDaysPHT(to, 1))).eq('type', 'end'),
    ]
    const batches = await runWindowed(windows, SOUNDOFF_WINDOWS_AT_ONCE, (window) => fetchAllRows<SoundoffRow>(window))
    return batches.flat()
  }
  const named = (label: string) => (e: Error): never => {
    throw new Error(`single-post ${label}: ${e.message}`, { cause: e })
  }
  const [dtrRows, soundoffRows] = await Promise.all([
    fetchAllRowsConcurrent<DtrRow>(dtrQuery).catch(named('dtr')),
    soundoffs().catch(named('soundoffs')),
  ])
  return { dtrRows, soundoffRows }
}
