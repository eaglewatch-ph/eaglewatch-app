import { isAdminRole } from '@/lib/roles'

/**
 * Who may open a guard's Deviations page (`/dashboard/employees/[id]/deviations`) from the "Guards with no UIR" modal.
 * That page's own gate (canViewDutyPattern, lib/dtr/duty-pattern-access.ts) is the source of truth and this mirrors it, never
 * widens it: the admin tier opens any guard; an SA / supervisor opens a guard whose HOME detachment is in their actionable scope
 * (own, alias-aware, plus head clients) or who has a sound-off / DTR row the viewer's own session can read (a borrowed guard);
 * anyone else would be redirected to /dashboard, so the modal links to the UIR history instead.
 * Plain data only (it crosses the RSC boundary); the server-side loader is lib/uir/deviations-link-loader.ts (this file is
 * imported by a client component, so it must stay free of server imports).
 */
export type DeviationsLinkAccess = {
  /** Admin tier: every guard. */
  all: boolean
  /** The viewer's actionable detachments (own + head): a guard homed here is theirs. */
  detachmentIds: string[]
  /** Listed guards homed elsewhere that the viewer can nevertheless read a sound-off / DTR row of (the page's row probe). */
  guardIds: string[]
}

/** Fail-closed default for a caller that does not thread the access through: no "See days" link anywhere. */
export const NO_DEVIATIONS_ACCESS: DeviationsLinkAccess = { all: false, detachmentIds: [], guardIds: [] }

/** Pure: the viewer's roles + scope facts → what the Deviations page would admit. */
export function deviationsLinkAccess(
  roles: readonly string[],
  scopeDetachmentIds: readonly string[],
  rowVisibleGuardIds: readonly string[] = [],
): DeviationsLinkAccess {
  if (isAdminRole(roles)) return { all: true, detachmentIds: [], guardIds: [] }
  // 'supervisor' alone is not admin: it reaches the page only through scope or a readable row, like an SA.
  if (!roles.includes('sa') && !roles.includes('supervisor')) return NO_DEVIATIONS_ACCESS
  return { all: false, detachmentIds: Array.from(new Set(scopeDetachmentIds)), guardIds: Array.from(new Set(rowVisibleGuardIds)) }
}

/** True when the viewer can open this guard's Deviations page. */
export function canOpenGuardDeviations(
  access: DeviationsLinkAccess,
  guardId: string,
  homeDetachmentId: string | null | undefined,
): boolean {
  if (access.all) return true
  if (homeDetachmentId && access.detachmentIds.includes(homeDetachmentId)) return true
  return access.guardIds.includes(guardId)
}
