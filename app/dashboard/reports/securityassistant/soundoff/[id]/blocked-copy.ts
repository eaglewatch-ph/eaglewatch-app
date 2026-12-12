// The "Not deleted" banner copy for ?blocked=payroll_submitted on the sound-off page (the redirect deleteSASoundoff issues).
// Whether the viewer owns the record is decided HERE on the server (alias-aware, service-role, fail closed to "not own"), never from the
// URL: the SA who owns the record is told to withdraw their submission; anyone else (an admin on someone else's record) keeps the reviewer copy.
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { ownSubmittedChangeMessage } from '@/lib/sa-payroll/soundoff-guard-errors'
import { submittedPeriodsMessage } from '@/lib/sa-payroll/corrections/commit'

/** Is the signed-in login (primary user_id or a linked alias) the SA this record belongs to? A failed or thrown lookup is `false`. */
export async function viewerOwnsRecord(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  userId: string,
  recordSaId: string,
): Promise<boolean> {
  try {
    const own = await loadOwnEmployeeIds(admin, userId)
    return own.ok && own.ids.has(recordSaId)
  } catch {
    return false
  }
}

/** `periods` are the plain period labels the page already filtered from the URL (display only: own-ness never comes from them). */
export function payrollSubmittedBlockMessage(own: boolean, periods: string[]): string {
  if (own) return ownSubmittedChangeMessage(periods[0] ?? null)
  return periods.length > 0
    ? submittedPeriodsMessage(periods)
    : 'This sound-off is in a payroll period that is already submitted. Ask an admin to send the period back first.'
}
