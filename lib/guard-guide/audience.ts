// lib/guard-guide/audience.ts
//
// Who sees which part of the Guard Guide. Pure and client-safe: it imports
// only the role helpers and a TYPE from guard-guide.ts, so the supervisor-only
// sections never ride along into a client bundle.
import { isAdminRole } from '@/lib/roles'
import type { Audience } from './guard-guide'

/**
 * Supervisors and SAs (and the admin tier) read every section; everyone else is
 * a guard. Supervisors also hold `guard`, so they are checked first.
 *
 * `supervisorPosition` is true when the viewer's OWN employee row holds a supervisor-type position
 * (Supervisor Reliever, Assistant Detachment Commander ...). Those staff often sign in with only the `guard`
 * role but must read the supervisor topics. It only ever widens to the supervisor view for that person; the
 * pages pass it from loadViewerSupervisorPosition (the signed-in user's own row), never from the request.
 */
export function guideAudience(
  roles: readonly string[] | null | undefined,
  supervisorPosition = false,
): Audience {
  if (roles?.includes('supervisor') || roles?.includes('sa') || isAdminRole(roles)) return 'supervisor'
  return supervisorPosition ? 'supervisor' : 'guard'
}

/**
 * The admin tier can always open the guide; guards, supervisors and SAs only
 * while the GUARD_GUIDE_ENABLED switch is on.
 */
export function canReachGuide(roles: readonly string[] | null | undefined, enabled: boolean): boolean {
  if (isAdminRole(roles)) return true
  if (!enabled) return false
  return !!roles && (roles.includes('guard') || roles.includes('supervisor') || roles.includes('sa'))
}

/** The query param and value an admin uses to preview the guide as a guard sees it. */
export const PREVIEW_AUDIENCE_PARAM = 'audience'
export const PREVIEW_AS_GUARD = 'guard'

/**
 * The audience to render for this request. `?audience=guard` is honoured ONLY for the admin tier and
 * only ever NARROWS (supervisor -> guard): it can never widen, and for everyone else the param is
 * ignored entirely, so a guard cannot reach supervisor sections with any value of it.
 */
export function resolveGuideAudience(
  roles: readonly string[] | null | undefined,
  requested: string | string[] | undefined,
  supervisorPosition = false,
): { audience: Audience; previewGuard: boolean } {
  const previewGuard = isAdminRole(roles) && requested === PREVIEW_AS_GUARD
  return { audience: previewGuard ? 'guard' : guideAudience(roles, supervisorPosition), previewGuard }
}

/** `?audience=guard` while previewing, '' otherwise: appended to every guide link so the preview sticks. */
export function previewQuery(previewGuard: boolean): string {
  return previewGuard ? `?${PREVIEW_AUDIENCE_PARAM}=${PREVIEW_AS_GUARD}` : ''
}

/** The guide's name for this audience: the supervisor view (supervisors, SAs, the admin tier) covers more than guards'
 *  duty, so the home heading and the breadcrumb say so. The admin `?audience=guard` preview resolves to 'guard'. */
export function guideTitle(audience: Audience): string {
  return audience === 'supervisor' ? 'Supervisor & SA Guide' : 'Guard Guide'
}

/** The URL segment of the guide (…/reports/guard/guide): the key its breadcrumb step is renamed by. */
export const GUIDE_BREADCRUMB_SEGMENT = 'guide'
