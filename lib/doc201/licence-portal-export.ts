// lib/doc201/licence-portal-export.ts
//
// The supervisor portal's Licences PDF / Excel routes share this: resolve the caller's roster scope (the same resolveRosterScope the portal
// pages use: a supervisor gets their own detachments, an admin only what ?det / ?dets / ?sup / ?view names, never "everything"), then read the
// filtered list through the service-role client with THAT scope. The route calls requireSupervisorOrAdmin() FIRST (route handlers run no
// layout gate); this adds the scope. An out-of-scope det / dets / sup is a constant 403; an out-of-scope `ids` entry or `detachment` filter
// simply matches nothing (loadLicenceExport intersects with the scoped list).
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveRosterScope, type RosterScopeAccess } from '@/lib/supervisors-portal/scope'
import { PORTAL_SCOPE_KEYS } from '@/components/nav/portal-nav-config'
import { loadLicenceExport, type LicenceExportData } from '@/lib/doc201/licence-export'

export const LICENCE_PORTAL_FORBIDDEN = 'Forbidden'
/** Message `requireSupervisorOrAdmin` throws for a signed-in account with neither role (lib/auth.ts). */
export const SUPERVISOR_GATE_FORBIDDEN_MESSAGE = 'Forbidden: supervisor or admin role required'

export async function loadPortalLicenceExport(
  searchParams: URLSearchParams, access: RosterScopeAccess, today: string,
): Promise<{ ok: true; data: LicenceExportData } | { ok: false; status: 400 | 403; error: string }> {
  const scopeParams: Record<string, string | undefined> = {}
  for (const k of PORTAL_SCOPE_KEYS) scopeParams[k] = searchParams.get(k) ?? undefined
  const scope = resolveRosterScope(scopeParams, access)
  if (!scope.ok) return { ok: false, status: 403, error: LICENCE_PORTAL_FORBIDDEN }
  return loadLicenceExport(searchParams, createAdminClient(), today, { all: false, detachmentIds: scope.scopeIds })
}
