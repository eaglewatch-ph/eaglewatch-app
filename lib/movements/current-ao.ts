// lib/movements/current-ao.ts
//
// The guard's "current" Assignment Order: drives the profile header's "Print AO" shortcut
// (cross-section jump to the formal AO document).

import { excludeSystemFiledAos } from '@/lib/movements/system-filed'

/**
 * Latest LIVE Assignment Order a PERSON issued for this guard. Live = not void
 * (cancelled/withdrawn): admin AOs land in 'deployed', supervisor-filed ones in
 * 'acknowledged'/'pending'. System-filed AOs (the roster import's returns to duty, the
 * stale-leave sweep's closers) are bookkeeping with no AO document, so they never win.
 * Newest by effective_date then created_at. Returns the movement id, or null when the
 * guard has no live AO on record.
 */
export async function getCurrentAoMovementId(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  employeeId: string,
): Promise<string | null> {
  const { data } = await excludeSystemFiledAos(
    supabase
      .from('guard_movement_reports')
      .select('id')
      .eq('guard_id', employeeId)
      .eq('movement_type', 'assignment_order')
      .not('review_status', 'in', '("cancelled","withdrawn")'),
  )
    .order('effective_date', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return (data?.id as string | undefined) ?? null
}
