// lib/settings/landing-options.ts
// Client-safe curated whitelist of "default landing page" targets.
// Used by the Display settings form (role-filtered <select>) AND by the
// /dashboard redirect (validated on read — never redirect to a stored value
// that isn't on this list; redirect() follows absolute URLs => open-redirect).
import { hasRole, isAdminRole } from '@/lib/roles'
import type { UserRole } from '@/types/auth'

export type LandingOption = {
  value: string
  label: string
  /** If set, only users carrying this role (or admin-family for 'admin') see/keep it. */
  requiredRole?: UserRole
}

// Curated; not exhaustive. Add targets here as needed (PR body flags this list
// as a product question for the owner to extend).
export const LANDING_OPTIONS: LandingOption[] = [
  { value: '/dashboard/notifications', label: 'Notifications (Inbox)' },
  { value: '/dashboard/admin/deployment/guard-movement', label: 'Guard Movement', requiredRole: 'admin' },
  { value: '/dashboard/admin/deployment/guard-request', label: 'Guard Requests', requiredRole: 'admin' },
  { value: '/dashboard/admin/human-resources/employees', label: 'Employees', requiredRole: 'admin' },
  { value: '/dashboard/admin/clients/detachments', label: 'Detachments', requiredRole: 'admin' },
  { value: '/dashboard/admin/manhour', label: 'Manhour', requiredRole: 'admin' },
  { value: '/dashboard/supervisors-portal', label: 'Supervisors Portal', requiredRole: 'supervisor' },
  { value: '/dashboard/reports/securityassistant', label: 'SA Home', requiredRole: 'sa' },
  { value: '/dashboard/reports/securityassistant/soundoff', label: 'Sound-off & Inspection', requiredRole: 'sa' },
  { value: '/dashboard/reports/guard', label: 'Guard Home', requiredRole: 'guard' },
  { value: '/dashboard/reports/guard/soundoff', label: 'Guard Sound-off', requiredRole: 'guard' },
]

function canAccess(opt: LandingOption, roles: UserRole[]): boolean {
  if (!opt.requiredRole) return true
  // 'admin' means the admin tier (isAdminRole), not the injected role bit: a DM-only / Super-only profile qualifies.
  if (opt.requiredRole === 'admin') return isAdminRole(roles)
  return hasRole(roles, opt.requiredRole)
}

/** Options the given roles may choose in the Display form. */
export function landingOptionsForRoles(roles: UserRole[]): LandingOption[] {
  return LANDING_OPTIONS.filter((o) => canAccess(o, roles))
}

// Per-role home, used as the landing fallback now that the Overview stub is gone.
// Order matters: admins also carry 'supervisor'/etc. on multi-role accounts, so
// check the most-privileged role first.
export function roleHomePath(roles: UserRole[]): string {
  if (isAdminRole(roles)) return '/dashboard/admin'
  if (hasRole(roles, 'supervisor')) return '/dashboard/supervisors-portal'
  if (hasRole(roles, 'sa')) return '/dashboard/reports/securityassistant'
  if (hasRole(roles, 'guard')) return '/dashboard/reports/guard'
  return '/dashboard/notifications'
}

/** Resolve a stored value to a safe path to redirect to (fallback = role home). */
export function resolveLandingPath(
  stored: string | null | undefined,
  roles: UserRole[],
): string {
  if (!stored) return roleHomePath(roles)
  const opt = LANDING_OPTIONS.find((o) => o.value === stored)
  if (!opt || !canAccess(opt, roles)) return roleHomePath(roles)
  return opt.value
}

/** What to store from a form choice: null for "role home or invalid", else the value. */
export function normalizeLandingChoice(
  choice: string | null | undefined,
  roles: UserRole[],
): string | null {
  const home = roleHomePath(roles)
  const resolved = resolveLandingPath(choice, roles)
  return resolved === home ? null : resolved
}
