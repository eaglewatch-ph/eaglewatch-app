// lib/accessibility/address-check/read-gate.ts  (SERVER-ONLY)
//
// The gate in front of every admin-client read on the Submissions paths (the page's filtered list and the status labels, and the CSV export). The
// session-client reads those paths made before F6 were covered by row-level security; the check tables are service-role only, so the code must say who
// may see them. `requireAdminSection('deployment')` alone does not do it: it lets a non-admin through when no classification restricts them.
// Both halves are needed: an ACTIVE admin-tier account (inactive profiles read as roles [], so `isAdmin` is false for them) AND the Deployment view.
import 'server-only'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'

export async function addressCheckReadAllowed(): Promise<boolean> {
  const access = await getAdminAccess()
  return !!access && access.isAdmin && access.isActive && canViewSection(access, 'deployment')
}
