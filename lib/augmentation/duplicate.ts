// Duplicate-augmentation detection. An augmentation report is considered a
// possible duplicate when an existing row matches on (augmenting_guard_id,
// detachment_id) and its date range [report_date, end_date] overlaps the
// range being filed, while still `review_status IN ('pending','approved')`
// (rejected/completed rows don't block a new filing).

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any

/**
 * True when the two inclusive date ranges [aStart, aEnd] and [bStart, bEnd]
 * overlap (touching at a boundary counts as overlapping). Dates are ISO
 * 'YYYY-MM-DD' strings, which compare lexicographically = chronologically.
 */
export function rangesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return aStart <= bEnd && bStart <= aEnd
}

export type DuplicateAugmentationMatch = {
  id: string
  report_date: string
  end_date: string
}

/**
 * Returns the first existing augmentation report for the same guard +
 * detachment whose date range overlaps the given range and is still
 * pending/approved, or null if none exists. Returns null if any of the
 * required fields are missing.
 */
export async function findDuplicateAugmentation(
  supabase: AnySupabase,
  {
    augmentingGuardId,
    detachmentId,
    startDate,
    endDate,
  }: {
    augmentingGuardId: string | null | undefined
    detachmentId: string | null | undefined
    startDate: string | null | undefined
    endDate: string | null | undefined
  }
): Promise<DuplicateAugmentationMatch | null> {
  if (!augmentingGuardId || !detachmentId || !startDate) return null
  const rangeEnd = endDate ?? startDate

  const { data } = await supabase
    .from('augmentation_reports')
    .select('id, report_date, end_date')
    .eq('augmenting_guard_id', augmentingGuardId)
    .eq('detachment_id', detachmentId)
    .in('review_status', ['pending', 'approved'])
    .order('report_date', { ascending: true })

  const rows = (data as { id: string; report_date: string; end_date: string | null }[] | null) ?? []
  for (const row of rows) {
    const rowEnd = row.end_date ?? row.report_date
    if (rangesOverlap(startDate, rangeEnd, row.report_date, rowEnd)) {
      return { id: row.id, report_date: row.report_date, end_date: rowEnd }
    }
  }
  return null
}
