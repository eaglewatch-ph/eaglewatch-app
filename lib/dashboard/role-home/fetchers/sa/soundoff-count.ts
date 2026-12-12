import { IN_CHUNK_SIZE } from '@/lib/supabase/chunked-in'
import { todayPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'

/**
 * Head-count of guard sound-offs filed TODAY (PHT) across the given
 * detachments. Backs the SA stores-board "▲ N new" poll pill. Count only
 * (no row payload). RLS governs visibility. Chunks the detachment ids to
 * stay under the URL-length limit (CLAUDE.md).
 */
export async function getSaSoundoffTodayCount(
  supabase: unknown,
  detachmentIds: string[],
): Promise<number> {
  if (!detachmentIds.length) return 0
  // PHT "today" bounds.
  const { gteUtc: startIso, lteUtc: endIso } = phtDayBoundsUtc(todayPHT())

  let total = 0
  for (let i = 0; i < detachmentIds.length; i += IN_CHUNK_SIZE) {
    const chunk = detachmentIds.slice(i, i + IN_CHUNK_SIZE)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { count, error } = await (supabase as any)
      .from('guard_soundoffs')
      .select('id', { count: 'exact', head: true })
      .in('detachment_id', chunk)
      .gte('submitted_at', startIso)
      .lte('submitted_at', endIso)
      .is('deleted_at', null)
    if (error) throw error
    total += count ?? 0
  }
  return total
}
