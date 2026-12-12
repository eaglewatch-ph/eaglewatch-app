// lib/manhour/single-post-recon-query.ts — fetch the single-post recon views (service-role admin client).
import type { SupabaseClient } from '@supabase/supabase-js'
import type { DtrRow, SoundoffRow } from '@/lib/manhour/single-post-recon'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'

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

export async function fetchSinglePostReconData(
  admin: SupabaseClient,
  from: string,
  to: string,
  detachmentId?: string,
): Promise<{ dtrRows: DtrRow[]; soundoffRows: SoundoffRow[] }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = admin as any
  let dtrQ = sb.from('v_single_post_dtr').select('*').gte('work_date', from).lte('work_date', to)
  const bounds = submittedAtBounds(from)
  let soQ = sb.from('v_single_post_soundoffs').select('*').gte('work_date', from).lte('work_date', to)
    .gte('submitted_at', bounds.gteUtc)
  if (detachmentId) {
    dtrQ = dtrQ.eq('detachment_id', detachmentId)
    soQ = soQ.eq('detachment_id', detachmentId)
  }
  const [dtr, so] = await Promise.all([dtrQ, soQ])
  if (dtr.error) throw new Error(`single-post dtr: ${dtr.error.message}`)
  if (so.error) throw new Error(`single-post soundoffs: ${so.error.message}`)
  return { dtrRows: (dtr.data ?? []) as DtrRow[], soundoffRows: (so.data ?? []) as SoundoffRow[] }
}
