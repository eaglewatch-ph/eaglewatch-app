import { createClient } from '@/lib/supabase/server'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { requireSectionView } from '@/lib/admin-rbac/require'

// Gates for the CSV export routes under app/api/export/. Each returns null if
// authorized, or a Response (401/403) otherwise.
//
// There used to be a third, requireExportAccess() — admin + supervisor + sa —
// shared by up to eight routes. On 2026-10-06 the Google Sheets route and the
// four tracker exports (attendance, detachments, dtr, leave) were deleted (no
// page linked them, and with no scoping of their own they handed every site's
// rows to any SA or supervisor), and the two remediation exports moved to
// requireAdminExportAccess() to match their page (and, since 2026-11-12, its section view). Nothing was left on it.
//
// The other export routes (ci-stats, critical-incident, uir, uir-stats) gate on
// requireSaOrAdmin / requireSaSupervisorOrAdmin and never touch this file. Do
// not count routes by hand; app/api/export/__tests__/route-gate-matrix.test.ts
// pins the whole route→gate mapping and fails on a route that is not listed.

// The admin-tier gate for the admin-only CSV exports: the EMPLOYEE ROSTER
// (app/api/export/employees) and the two DATA REMEDIATION exports
// (detachment-remediation, stores-remediation). Admits isAdminRole — admin,
// super_admin or department_manager — i.e. exactly who requireAdmin() admits to
// the pages these exports hang off, so a department manager never opens the page
// and then gets a 403 from its own Export button.
//
// WHY THE ROSTER KEEPS A GATE OF ITS OWN. That route reads employees with
// the SERVICE-ROLE client, which column grants do not apply to — so once the
// employees column grant lands, this gate is the ONLY thing standing between a
// caller and the 25 columns the export emits, including birth date, contact
// number and the full home address of all 11,318 employees. Every other PII
// surface in the app is admin-gated; this makes the export match. Supervisors
// and SAs keep the exports gated on requireSaOrAdmin / requireSaSupervisorOrAdmin,
// and the remediation exports must not hand an SA or a supervisor every site's
// missing-contact list from a page they cannot open (nor requireExportAccess).
//
// Owner decision 2026-09-08 (roster), 2026-10-08 (admin tier, replacing the former
// literal-'admin' check and its requireAdminRoleExportAccess twin — identical once
// both follow the tier).
//
// SECTION VIEW ON TOP (owner decision 2026-11-12). The role rule above is unchanged, but an
// export must also require the same section VIEW as the page it hangs off: a route handler
// gets no layout gate, so an admin whose classification is barred from that section could
// otherwise still download its data. The caller names the section (employees ->
// 'human-resources', the two remediation exports -> 'clients', the key their pages resolve to
// under lib/admin-rbac/sections.ts); the parameter is required so a new export cannot skip it.
export async function requireAdminExportAccess(sectionKey: string): Promise<Response | null> {
  const denied = await requireRoles(isAdminRole)
  if (denied) return denied
  const view = await requireSectionView(sectionKey)
  // The role gate above just proved admin tier, so a snapshot that says "not an admin" (a deactivated or pending
  // profile that still holds a session, or an empty cached profile read) is inconsistent: deny it. Without this,
  // requireSectionView admits a non-admin as unclassified and the service-role export runs unnarrowed.
  if (!view.ok || !view.access.isAdmin) return new Response('Forbidden', { status: 403 })
  return null
}

async function requireRoles(admits: (roles: string[]) => boolean): Promise<Response | null> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return new Response('Unauthorized', { status: 401 })

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  if (!admits(roles)) {
    return new Response('Forbidden', { status: 403 })
  }
  return null
}
