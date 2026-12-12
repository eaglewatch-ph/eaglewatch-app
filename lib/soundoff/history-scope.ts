// Pure, client-safe scoping rules for the guard Sound-off History page.
// No server-only imports (mirrors the lib/roles.ts convention) so it stays
// unit-testable and importable from anywhere.
import { isAdminRole } from '@/lib/roles'

export interface SoundoffHistoryScope {
  /**
   * Sees the broad cross-guard history (paired sessions across the org /
   * their detachments) rather than only their own submitted sound-offs.
   */
  canSeeAll: boolean
  /**
   * Must be limited to the viewer's assigned detachments. True for
   * supervisors and Security Assistants who are NOT full admins — they only
   * see sound-offs from detachments they're assigned to. False for true
   * admins (they see every detachment) and for plain guards (own rows only).
   */
  scopeToAssigned: boolean
  /**
   * The admin tier (admin / super_admin / department_manager) — nothing else. It carries NO edit meaning: whether a viewer may
   * edit or void a given row is a per-row right (lib/soundoff/staff-write-access), never a role flag. Used for admin-only
   * affordances such as the link to the guard's HR record.
   */
  isTrueAdmin: boolean
  isSA: boolean
  isGuard: boolean
}

/**
 * Decide what a viewer may see on the Sound-off History page from their roles.
 *
 * The bug this fixes: a Security Officer carries the `supervisor` role, which
 * the page previously treated as a full admin — so the only detachment-scoping
 * branch (`isSA && !isAdmin`) never ran and supervisors saw EVERY detachment's
 * sound-offs while the header still claimed "from assigned detachments".
 * Now supervisors and SAs are explicitly scoped to their assignments; only
 * true admins (admin / super_admin / department_manager) see everything.
 */
export function soundoffHistoryScope(
  roles: readonly string[] | null | undefined,
): SoundoffHistoryScope {
  const r = roles ?? []
  const isTrueAdmin = isAdminRole(r) // admin / super_admin / department_manager
  const isSupervisor = r.includes('supervisor')
  const isSA = r.includes('sa')
  const isGuard = r.includes('guard')
  const canSeeAll = isTrueAdmin || isSupervisor || isSA
  return {
    canSeeAll,
    scopeToAssigned: canSeeAll && !isTrueAdmin,
    isTrueAdmin,
    isSA,
    isGuard,
  }
}
