// app/dashboard/admin/settings/admin-classifications/queries.ts
//
// DB readers for the Admin Classifications settings page.

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import type { AdminClassification } from '@/lib/admin-rbac/sections'

export type AdminUserRow = {
  id: string
  fullName: string
  email: string
  roles: string[]
  /** profiles.status: a non-'active' admin stays listed (owner decision 2026-12-11, #2230) but is tagged and not counted. */
  status: string
  classifications: AdminClassification[]
  managerClassifications: AdminClassification[]
}

export type RestrictionRow = {
  classification: AdminClassification
  sectionKey: string
  /** 'all' = whole-section deny (legacy); 'read' / 'write' = per-action. */
  action: 'all' | 'read' | 'write'
}

/** Read by the server: every caller checks for an admin before calling. */
export async function listAdminUsers(): Promise<AdminUserRow[]> {
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin as any)
    .from('profiles')
    .select('id, full_name, email, roles, status, admin_classifications, manager_classifications')
    .or('roles.cs.{admin},roles.cs.{super_admin},roles.cs.{department_manager}')
    .order('full_name', { ascending: true, nullsFirst: false })
  if (error) throw error
  return ((data ?? []) as Array<{
    id: string
    full_name: string | null
    email: string | null
    roles: string[] | null
    status: string | null
    admin_classifications: string[] | null
    manager_classifications: string[] | null
  }>).map((r) => ({
    id: r.id,
    fullName: r.full_name ?? '—',
    email: r.email ?? '—',
    roles: r.roles ?? [],
    status: r.status ?? '',
    classifications: (r.admin_classifications ?? []) as AdminClassification[],
    managerClassifications: (r.manager_classifications ?? []) as AdminClassification[],
  }))
}

export async function listRestrictions(): Promise<RestrictionRow[]> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('admin_section_restrictions')
    .select('classification, section_key, restricted_action')
  if (error) throw error
  return ((data ?? []) as Array<{ classification: string; section_key: string; restricted_action: 'all' | 'read' | 'write' }>).map((r) => ({
    classification: r.classification as AdminClassification,
    sectionKey: r.section_key,
    action: r.restricted_action,
  }))
}

// Counts only ACTIVE super_admins (status = 'active'): an inactive or pending one passes no database gate, and the database floor
// (trg_super_admin_floor, issue #2119) counts the same way.
export async function countSuperAdmins(): Promise<number> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count, error } = await (supabase as any)
    .from('profiles')
    .select('id', { count: 'exact', head: true })
    .contains('roles', ['super_admin'])
    .eq('status', 'active')
  if (error) throw error
  return count ?? 0
}
