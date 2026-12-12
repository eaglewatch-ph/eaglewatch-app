import { findEmployeeIdForUserOrThrow } from '@/lib/auth'
import { loadTodayLock, type TodayLock } from '@/lib/sa-payroll/today-lock'

// The new sound-off page's SA lookup and lock read, split out so the "a failed employee read is UNKNOWN, not 'no banner'" rule
// is testable. A swallowed read error would come back as a null SA, which reads as "no SA record, nothing to warn about".

export type SaForLock = { saId: string | null; lookupFailed: boolean }

/** The page calling resolveSaForLock. A fixed set, each with its own constant log line below, so no free text can reach the log. */
export type LockSurface = 'sa-soundoff' | 'sa-inspection'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function resolveSaForLock(supabase: any, userId: string, surface: LockSurface): Promise<SaForLock> {
  try {
    return { saId: await findEmployeeIdForUserOrThrow(supabase, userId), lookupFailed: false }
  } catch {
    if (surface === 'sa-inspection') console.error('[sa-inspection] new page: employee lookup failed')
    else console.error('[sa-soundoff] new page: employee lookup failed')
    return { saId: null, lookupFailed: true }
  }
}

/** null: no SA record (an admin, say): no banner, no reads. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function lockForSa(supabase: any, sa: SaForLock, today: string, now: number): Promise<TodayLock | null> {
  if (sa.lookupFailed) return { state: 'unknown' }
  if (!sa.saId) return null
  return loadTodayLock(supabase, sa.saId, today, now)
}
