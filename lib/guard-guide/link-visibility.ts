// lib/guard-guide/link-visibility.ts
//
// The ONE answer to "should this page show a link to the Guard Guide?" for every
// entry point except the sidebar / Cmd-K (those go through `guideVisible` and
// isLinkVisible, which already hides an admin's unviewable href).
//
// A link is shown only when the destination would open: the role + release
// switch gate (canReachGuide) AND, for the admin tier, the same `reports-guard`
// section view the guide pages enforce. Without the second clause a restricted
// admin (or an admin who also holds `sa`: the `sa` exception covers only
// `reports-sa`) saw a link that redirected.
//
// Server-only on purpose: it reads the release switch (process.env) and takes the
// request's AdminAccess. Do not call canReachGuide directly from app/ or
// components/ (ratchet: lib/guard-guide/__tests__/link-ratchet.test.ts).
import 'server-only'
import { isAdminRole } from '@/lib/roles'
import { passesSectionView } from '@/lib/admin-rbac/require'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { canReachGuide } from './audience'
import { isGuardGuideEnabled } from './enabled'

export function canShowGuideLink(
  roles: readonly string[] | null | undefined,
  access: AdminAccess | null,
): boolean {
  if (!canReachGuide(roles, isGuardGuideEnabled())) return false
  if (!isAdminRole(roles)) return true
  // Admin tier: fail closed with no access (the page gate sends that to /login).
  return !!access && passesSectionView(access, 'reports-guard')
}
