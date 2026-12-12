// Page gate for the admin-only SA payroll surfaces (approval queue, DMC detail,
// compliance matrix). Owner decision 2026-10-01: non-admins lose these pages
// entirely — every SA account carries the `supervisor` role, and ~97 non-admin
// supervisors (field supervisors + SAs) used to be able to read every SA's pay.
//
// - signed out            → /login
// - not an admin          → their OWN SA payroll page (redirect, never a 403 wall)
// - admin, view denied    → null: the caller renders its "Not authorised." card
//                           (the reports-admin classification axis only narrows admins)
// - admin with view       → the access snapshot

import { redirect } from 'next/navigation'
import { getAdminAccess, type AdminAccess } from '@/lib/admin-rbac/access'
import { canUseSaPayrollAdmin } from './admin-access'

export const SA_OWN_PAYROLL_PATH = '/dashboard/reports/securityassistant/payroll'

export async function gateSaPayrollAdminPage(): Promise<AdminAccess | null> {
  const access = await getAdminAccess()
  if (!access) redirect('/login')
  if (!access.isAdmin) redirect(SA_OWN_PAYROLL_PATH)
  return canUseSaPayrollAdmin(access) ? access : null
}

// ── Viewer for the SA's OWN payroll surfaces (sheet, print, stats, stats PDF) ──
// Owner decision 2026-10-01: seeing another SA's sheet / the all-SA roll-up is
// admin-only. "Elevated" is the SAME rule as gateSaPayrollAdminPage (admin who
// can VIEW reports-admin); everyone else — SAs, field supervisors (every SA
// carries the `supervisor` role) and admins denied the section — is forced to
// their OWN record. Admins denied the section are treated as non-elevated
// (self-only, or the page's no-record state) rather than shown "Not authorised",
// because these pages double as the SA's own portal.

import { findEmployeeIdForUser } from '@/lib/auth'

export type SaViewer = {
  userId: string
  access: AdminAccess
  /** May pick another SA, see the roll-up, print or PDF another SA's sheet. */
  elevated: boolean
  /** employees.id this account IS — alias-aware (user_id OR linked_user_ids). */
  ownEmployeeId: string | null
}

/** null = signed out (pages redirect to /login, the PDF route answers 401). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function resolveSaViewer(supabase: any): Promise<SaViewer | null> {
  const access = await getAdminAccess()
  if (!access) return null
  const elevated = canUseSaPayrollAdmin(access)
  const ownEmployeeId = await findEmployeeIdForUser(supabase, access.userId)
  return { userId: access.userId, access, elevated, ownEmployeeId }
}
