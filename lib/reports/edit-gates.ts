// lib/reports/edit-gates.ts
//
// The report edit gates, extracted verbatim from updateSACriticalIncident /
// updateUir so the report actions and the AI grammar actions share ONE
// implementation (spec §3). Both names are in REAL_GATES
// (scripts/check-action-authz.mjs), so callers in other files are recognised.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin, assertSaUirAccess, type SaAccess } from '@/lib/auth'
import { isUirInOwnRowScope, UIR_OUTSIDE_YOUR_SITES } from '@/lib/uir/row-scope'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { isAdminRole, activeRolesOf } from '@/lib/roles'

export type CiEditRow = {
  submitted_by: string
  assigned_to: string | null
  photo_urls: string[]
  video_urls: string[] | null
  cctv_form_url: string | null
  status: string
  narrative_rev: number
}
export type CiEditGate = { ok: true; userId: string; isAdmin: boolean; row: CiEditRow } | { ok: false; error: string }

export async function assertCanEditCi(id: string): Promise<CiEditGate> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }

  const { data: existing } = await supabase
    .from('sa_critical_incidents')
    .select('submitted_by, photo_urls, video_urls, cctv_form_url, assigned_to, status, narrative_rev')
    .eq('id', id)
    .is('deleted_at', null)
    .single()
  if (!existing) return { ok: false, error: 'Incident not found.' }

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const isAdmin = isAdminRole(activeRolesOf(profile))
  const row = existing as unknown as CiEditRow

  // The case owner may edit a case they did not file — that is the point of
  // ownership, and the row policy allows it at the DB layer too.
  if (!isAdmin && user.id !== row.submitted_by && user.id !== row.assigned_to) {
    return { ok: false, error: 'You do not have permission to edit this incident.' }
  }
  // Classification axis on top of the role check: passes every non-admin,
  // narrows an admin whose classification is read-only on 'reports-sa'.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }
  return { ok: true, userId: user.id, isAdmin, row }
}

export type UirEditRow = {
  store_id: string | null
  detachment_id: string | null
  review_status: string
  narrative_rev: number
}
export type UirEditGate = { ok: true; access: SaAccess; row: UirEditRow } | { ok: false; error: string }

export async function assertCanEditUir(id: string): Promise<UirEditGate> {
  const access = await requireSaOrAdmin()
  const supabase = await createClient()
  const { data: existing } = await (supabase as any)
    .from('guard_uirs')
    .select('store_id, detachment_id, review_status, narrative_rev')
    .eq('id', id)
    .is('deleted_at', null)
    .maybeSingle() as { data: UirEditRow | null }
  if (!existing) return { ok: false, error: 'UIR not found.' }
  // OWN row scope, not assertSaUirAccess: a covered-site row filed from an own store must not edit through the store arm (R1-F1).
  if (!isUirInOwnRowScope(access, existing.store_id, existing.detachment_id)) {
    return { ok: false, error: assertSaUirAccess(access, existing.store_id, existing.detachment_id) ? UIR_OUTSIDE_YOUR_SITES : 'Access denied for this UIR.' }
  }
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }
  return { ok: true, access, row: existing }
}
