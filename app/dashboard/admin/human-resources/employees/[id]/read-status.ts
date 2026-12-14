/** True when a Supabase read could not be trusted: a returned error, or a network failure (`{ error, status: 0 }`, sometimes with no error
 *  object). A missing row or an empty list is a legitimate answer, not a failure. The profile then shows an alert, never an empty panel. */
export function readFailed(res: { error?: unknown; status?: number } | null | undefined): boolean {
  return Boolean(res?.error) || res?.status === 0
}

/** The accessibility block's "could not be read" state: the employee read or the head count did not come back trusted, or the
 *  count reply carries no count (a head-count reply with no count is unavailable, never a confirmed zero). */
export function accessibilityStatusFailed(
  empRes: { error?: unknown; status?: number } | null | undefined,
  countRes: { error?: unknown; status?: number; count?: number | null } | null | undefined,
): boolean {
  return readFailed(empRes) || readFailed(countRes) || countRes?.count == null
}
