// lib/manhour/single-post-recon-query.ts — fetch the single-post recon views (service-role admin client).
import type { SupabaseClient } from '@supabase/supabase-js'
import type { DtrRow, SoundoffRow } from '@/lib/manhour/single-post-recon'
import { addDaysPHT, eachDayPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchAllRows, fetchAllRowsConcurrent } from '@/lib/dashboard/fetch-all-rows'
import { runWindowed } from '@/lib/supabase/chunked-in'

/** Sound-off windows read at once on the all-sites read. */
const SOUNDOFF_WINDOWS_AT_ONCE = 5
/** Days per window for the Ends filed after the range: a request over months of them nears the API's 8 s limit. */
const LATE_END_WINDOW_DAYS = 30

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
 * function, so each OFFSET page would redo the whole period's work. One window per PHT day up to `to`, then 30-day windows up to
 * today, the last one with no upper bound, for the Ends filed later (after `to`, only an End can still belong to the range: a Start
 * or Day-off has its own date).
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
    const between = (start: string, end: string) =>
      soundoffQuery().gte('submitted_at', dayStart(start)).lt('submitted_at', dayStart(end))
    const windows = eachDayPHT(addDaysPHT(from, -1), to).map((day) => () => between(day, addDaysPHT(day, 1)))
    const today = getRequestTodayPHT()
    let lateFrom = addDaysPHT(to, 1)
    for (let next = addDaysPHT(lateFrom, LATE_END_WINDOW_DAYS); next <= today; next = addDaysPHT(next, LATE_END_WINDOW_DAYS)) {
      const start = lateFrom
      const end = next
      windows.push(() => between(start, end).eq('type', 'end'))
      lateFrom = next
    }
    const lastFrom = lateFrom
    windows.push(() => soundoffQuery().gte('submitted_at', dayStart(lastFrom)).eq('type', 'end'))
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
