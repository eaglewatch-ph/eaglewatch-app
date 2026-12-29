// lib/critical-incidents/filing-role.ts
// Who may FILE a Critical Incident. Client-safe (no server imports) so the list
// page, the /new page and gateCiFiling share one rule.
// The table's INSERT policy holds the same rule (migration 20270319100100): change both together.
import { isAdminRole } from '@/lib/roles'

export const CI_FILING_DENIED = 'Only Security Assistants and admins can file a Critical Incident.'

/** An SA, or an admin-tier account. Supervisors read cases shared with them
 *  (D15b) but never file; guards never file. Every SA profile also carries
 *  'supervisor', so the test is on 'sa' itself. */
export function canFileCi(roles: readonly string[] | null | undefined): boolean {
  return !!roles && (roles.includes('sa') || isAdminRole(roles))
}
