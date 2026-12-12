// lib/guard-guide/app-links.ts
//
// Who sees an in-app "do it in EagleWatch" link in the Guard Guide. Pure and client-safe: it imports only the
// role helper, so nothing from guard-guide.ts (which holds the supervisor-only sections) rides along.
import { isAdminRole } from '@/lib/roles'

/** Who a link is meant for: the pages it opens are gated the same way (see `canSeeAppLink`). */
export type AppLinkAudience = 'guard' | 'supervisor'

/**
 * `supervisorPosition`: the viewer's own employee row holds a supervisor-type position. It widens the TOPICS they
 * may read (guideAudience) but never the in-app links below, which stay role-based because the pages behind them are.
 */
export type GuideViewer = { roles: readonly string[]; previewGuard: boolean; supervisorPosition?: boolean }

/**
 * May this viewer see an in-app link meant for `audience`? The link shows only when its destination opens.
 *  - guard pages (/dashboard/reports/guard/**): the `guard` role, or the admin tier.
 *  - supervisor portal (requireSupervisorOrAdminPage, lib/auth.ts): the `supervisor` role (SAs hold it too) or the
 *    admin tier, and never while an admin previews the guide as a guard (they must see exactly what a guard sees).
 * No viewer fails closed.
 */
export function canSeeAppLink(audience: AppLinkAudience, viewer: GuideViewer | undefined): boolean {
  if (!viewer) return false
  const { roles } = viewer
  if (audience === 'guard') return roles.includes('guard') || isAdminRole(roles)
  if (viewer.previewGuard) return false
  return roles.includes('supervisor') || isAdminRole(roles)
}

/**
 * Should a HIDDEN supervisor link leave a plain-text hint ("ask your Supervisor to file it")? Only for the one reader
 * who reads the supervisor topics yet lacks the role to open the pages: a guard-role SIC (supervisorPosition). Never for
 * a plain guard (they never see supervisor topics or hints), an admin previewing as a guard, or no viewer (fails closed).
 */
export function appLinkFallback(audience: AppLinkAudience, viewer: GuideViewer | undefined): boolean {
  if (!viewer || audience !== 'supervisor') return false
  return !!viewer.supervisorPosition && !viewer.previewGuard && !canSeeAppLink(audience, viewer)
}

/**
 * The small tag on a link, telling the reader who it is for. Supervisor links always carry one (a supervisor reading a
 * guard topic must know a guard will not see it); a guard link carries one only for a viewer without the `guard` role
 * (the admin tier), who would otherwise take it for their own.
 */
export function appLinkTag(audience: AppLinkAudience, viewer: GuideViewer | undefined): string | null {
  if (audience === 'supervisor') return 'Supervisors'
  return viewer?.roles.includes('guard') ? null : 'Guards'
}
