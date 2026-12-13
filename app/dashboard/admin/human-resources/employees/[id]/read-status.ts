/** True when a Supabase read could not be trusted: a returned error, or a network failure (`{ error, status: 0 }`, sometimes with no error
 *  object). A missing row or an empty list is a legitimate answer, not a failure. The profile then shows an alert, never an empty panel. */
export function readFailed(res: { error?: unknown; status?: number } | null | undefined): boolean {
  return Boolean(res?.error) || res?.status === 0
}
