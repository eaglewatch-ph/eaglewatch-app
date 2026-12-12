// Which detachments may this viewer EDIT the DMC roster on (+ Add Guard / remove)? ONE rule, read by both
// consumers: `scopeError` in lib/dmc-add-guard.ts (the real gate on every roster action: it asks "is THIS
// detachment in the scope?") and `rosterEditableDetachmentIds` below (the page helper that decides which
// Add Guard buttons to draw: it filters the visible detachments by the same scope). Admin tier (admin | super_admin | department_manager) → all; supervisor →
// getSaActionableDetachmentIds (own detachments + every detachment of a client they head); SA → the detachments of the
// stores assigned to them PLUS the same actionable set (so an SA who heads a client, with no supervisor role, gets it too). Never fork the rule: a button
// shown here that scopeError refuses is a dead button ("You are not assigned to this detachment"). This helper
// grants nothing by itself, the server re-checks every press.
import 'server-only'
import type { createClient } from '@/lib/supabase/server'
import { getSaActionableDetachmentIds } from '@/lib/dtr-scope'
import { isAdminRole } from '@/lib/roles'
import { employeeForUser } from '@/lib/employees/employee-for-user'

type Supabase = Awaited<ReturnType<typeof createClient>>

/** `'all'` (admin tier) or the exact set of detachment ids the viewer may edit the roster of. */
export type RosterScope = 'all' | Set<string>

async function saStoreDetachmentIds(supabase: Supabase, userId: string): Promise<string[]> {
  // The SA is matched by user_id OR linked_user_ids (a second login of the same SA). This leg only ADDS
  // detachments, so no SA employee (or an unreadable lookup) contributes none: empty, never unrestricted.
  // employeeForUser: primary login wins, a lone alias is used, an ambiguous alias is no employee.
  const { row: emp, error: empErr } = await employeeForUser<{ id: string }>(supabase, userId, 'id', { types: ['sa'] })
  if (empErr) console.error('[roster-scope] SA employee lookup failed; no store detachments', empErr)
  if (empErr || !emp?.id) return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error: asgErr } = await (supabase as any)
    .from('sa_store_assignments')
    .select('store_id, stores!inner(detachment_id)')
    .eq('sa_id', emp.id)
  if (asgErr) { console.error('[roster-scope] SA store assignments read failed; no store detachments', asgErr); return [] }
  const out: string[] = []
  for (const row of (data ?? []) as Array<{ stores: { detachment_id: string | null } | Array<{ detachment_id: string | null }> | null }>) {
    const stores = Array.isArray(row.stores) ? row.stores : row.stores ? [row.stores] : []
    for (const s of stores) if (s.detachment_id) out.push(s.detachment_id)
  }
  return out
}

/** THE roster-scope rule. The admin tier short-circuits with no lookup; a supervisor/SA leg is only read for a user who has that role. */
export async function rosterScope(supabase: Supabase, userId: string, roles: readonly string[]): Promise<RosterScope> {
  if (isAdminRole(roles)) return 'all'
  const allowed = new Set<string>()
  if (roles.includes('supervisor') || roles.includes('sa')) {
    for (const id of (await getSaActionableDetachmentIds(supabase, userId, false)) ?? []) allowed.add(id)
  }
  if (roles.includes('sa')) {
    for (const id of await saStoreDetachmentIds(supabase, userId)) allowed.add(id)
  }
  return allowed
}

/** The subset of `detachmentIds` this viewer may edit the roster of. Admin tier: all of them. */
export async function rosterEditableDetachmentIds(
  supabase: Supabase, userId: string, roles: readonly string[], detachmentIds: readonly string[],
): Promise<string[]> {
  const scope = await rosterScope(supabase, userId, roles)
  if (scope === 'all') return [...detachmentIds]
  return detachmentIds.filter((id) => scope.has(id))
}
