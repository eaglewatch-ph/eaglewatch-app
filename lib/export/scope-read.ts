// Reads that DECIDE a viewer's scope (their roles, assignments, client, detachments)
// must fail CLOSED. supabase-js returns errors instead of throwing, and the
// natural `data ?? []` turns a failed read into "no roles" / "no assignments" —
// for roles that means "not a scoped SA" and the viewer sees the whole client; for
// assignments it silently produces an empty file. These helpers make a failed read
// loud: the export routes answer 500 and never fall back to a different set.

import { activeRolesOf } from '@/lib/roles'

export class ScopeReadError extends Error {
  constructor(what: string, detail?: string) {
    super(`scope read failed: ${what}${detail ? ` (${detail})` : ''}`)
    this.name = 'ScopeReadError'
  }
}

/** Throws ScopeReadError unless the PostgREST response is a real, successful answer. */
export function checkRead<T extends { error?: { message?: string } | null; status?: number }>(
  res: T,
  what: string,
): T {
  if (res.error || res.status === 0) throw new ScopeReadError(what, res.error?.message)
  return res
}

/** The viewer's roles; a failed profile read throws instead of reading as "no roles". */
export async function loadViewerRoles(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
): Promise<string[]> {
  const res = checkRead(await supabase.from('profiles').select('roles, status').eq('id', userId).single(), 'profile')
  return activeRolesOf(res.data as { roles: string[]; status: string } | null)
}

/** Response for a route when a scope read failed. Short, no internals. */
export function scopeReadFailedResponse(): Response {
  return new Response('Could not check your access just now. Please try again.', { status: 500 })
}
