// Who may open a guard's Duty Pattern (app/dashboard/employees/[id]/consecutive-duty).
//
// The admin tier (isAdminRole) always may. 'supervisor' is NOT admin: sound-offs and DTR are row-scoped by RLS (rows
// filed at the viewer's own sites), so a supervisor / SA may open the page when the guard is theirs (home detachment in
// getSaActionableDetachmentIds: own, alias-aware, plus head clients) OR the guard has at least one sound-off / DTR row
// the viewer's own session can see (a borrowed guard homed elsewhere). RLS does the scoping of the probe; a failed read
// fails closed.
import { getSaActionableDetachmentIds } from '@/lib/dtr-scope'
import { isAdminRole } from '@/lib/roles'

export async function canViewDutyPattern(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  opts: { userId: string; roles: readonly string[]; guardId: string; guardDetachmentId: string | null },
): Promise<boolean> {
  const { userId, roles, guardId, guardDetachmentId } = opts
  if (isAdminRole(roles)) return true
  if (!roles.includes('sa') && !roles.includes('supervisor')) return false

  const allowed = await getSaActionableDetachmentIds(supabase, userId, false)
  if (guardDetachmentId && (allowed ?? []).includes(guardDetachmentId)) return true

  // Session client on purpose: only rows the viewer may already read can open the page.
  const dtr = await supabase.from('dtr_entries').select('id').eq('guard_id', guardId).limit(1)
  if (!dtr.error && Array.isArray(dtr.data) && dtr.data.length > 0) return true
  const soundoff = await supabase.from('guard_soundoffs').select('id').eq('guard_id', guardId).is('deleted_at', null).limit(1)
  return !soundoff.error && Array.isArray(soundoff.data) && soundoff.data.length > 0
}
