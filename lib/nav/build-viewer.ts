// lib/nav/build-viewer.ts
//
// The NavViewer the sidebar and the dashboard layout both feed to lib/nav/visibility,
// built in ONE place so the group memory (layout) and the rendered sidebar can never
// disagree about which groups this person sees. Server-only by import (canSeeSectionLink
// reaches the access snapshot) — kept out of visibility.ts because that module is in the
// client bundle's graph (FavouritesProvider → pinned-pages → cmdk/pages → visibility).
import { canSeeSectionLink } from '@/lib/admin-rbac/require'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { hasSuperAdminRole, isAdminRole } from '@/lib/roles'
import { canOpenSevenDayApprovals } from '@/lib/seven-day/can-open-approvals'
import type { NavViewer } from '@/lib/nav/visibility'
import type { UserRole } from '@/types/auth'

/** `access` is the admin snapshot, or null for a non-admin (canView is then always false). */
export function buildNavViewer(opts: {
  roles: UserRole[]
  access: AdminAccess | null
  arrivalEnabled: boolean
  /** GUARD_GUIDE_ENABLED (lib/guard-guide/enabled). The admin tier sees the guide either way. */
  guideEnabled: boolean
}): NavViewer {
  const { roles, access, arrivalEnabled, guideEnabled } = opts
  return {
    roles,
    isAdmin: isAdminRole(roles),
    isSuperAdmin: hasSuperAdminRole(roles),
    arrivalEnabled,
    guideVisible: guideEnabled || isAdminRole(roles),
    sevenDayDecider: canOpenSevenDayApprovals(roles, access),
    canView: (k: string) => canSeeSectionLink(access, k),
  }
}
