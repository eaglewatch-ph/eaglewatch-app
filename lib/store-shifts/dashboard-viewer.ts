// Friendly role gate for the per-client Dashboards: a supervisor/guard who
// follows an old /store-shifts link is sent HOME, not shown a Forbidden error
// (requireSaOrAdmin throws). Mirrors SaHomeView's role read.
import 'server-only'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { hasRole, isAdminRole, activeRolesOf } from '@/lib/roles'
import type { UserRole } from '@/types/auth'

export async function resolveDashboardViewer(): Promise<{ isSa: boolean; isAdminViewer: boolean }> {
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const supabase = await createClient()
  const { data: profile } = await supabase.from('profiles').select('roles, status').eq('id', user.id).single<{ roles: UserRole[]; status: string }>()
  const roles = activeRolesOf(profile)
  const isSa = hasRole(roles, 'sa')
  // Same notion of admin as requireSaOrAdmin (lib/auth.ts): admin / super_admin / department_manager.
  const isAdminViewer = isAdminRole(roles)
  if (!isSa && !isAdminViewer) redirect('/dashboard')
  return { isSa, isAdminViewer }
}
