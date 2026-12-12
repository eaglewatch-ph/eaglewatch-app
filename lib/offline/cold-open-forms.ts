// lib/offline/cold-open-forms.ts
//
// The CLOSED, AUDITED allowlist of report forms that may be cold-opened while
// OFFLINE. The service worker (app/sw.ts) serves a cached shell for ONLY these
// paths (NetworkFirst); every other navigation stays NetworkOnly so guards
// never see stale operational data. Each form here was audited to embed NO live
// operational state — only roster + identity + static config. See spec
// docs/superpowers/specs/2026-06-13-pwa-cold-open-forms-design.md §3.
//
// IMPORTANT: this file must have ZERO imports. esbuild bundles it into the
// classic SW worker (scripts/pwa/build-sw.mjs), which has no tsconfig path
// alias and no React/runtime context. Pure data + a pure filter only.
//
// Adding a path here is a deliberate, reviewed act — the never-stale guard test
// in __tests__/cold-open-forms.test.ts asserts the exact set.

// The shell cache generation. The SW (Task 15) opens it by this name; sign-out deletes it.
export const SHELL_CACHE_NAME = 'offline-form-shells-v2'

export type ColdOpenRole = 'guard' | 'sa' | 'supervisor' | 'admin'

export interface ColdOpenForm {
  /** Pathname only (no query). The SW matches navigations on this. */
  path: string
  /** Hub display label. */
  label: string
  /** Which portal it belongs to (grouping + default-visibility). 'admin' is
   *  intentionally absent — admins access all portals, with no dedicated one. */
  portal: 'guard' | 'sa' | 'supervisor'
  /** Cached roles that may see this hub link. */
  roles: ColdOpenRole[]
  /** Form needs a `?det=` param + offline entry (PR3). */
  parameterized?: boolean
  /** Short note shown on the hub when a convenience degrades offline. */
  degradesOffline?: string
}

export const COLD_OPEN_FORMS: ColdOpenForm[] = [
  // ── Guard portal ──────────────────────────────────────────────────────────
  {
    path: '/dashboard/reports/guard/uir/new',
    label: 'File an incident report (UIR)',
    portal: 'guard',
    roles: ['guard'],
  },
  {
    path: '/dashboard/reports/guard/soundoff/new',
    label: 'File a sound-off',
    portal: 'guard',
    roles: ['guard'],
    degradesOffline: 'Start-time suggestion is off offline.',
  },
  // ── SA portal ────────────────────────────────────────────────────────────────
  {
    path: '/dashboard/reports/securityassistant/inspection/det/new',
    label: 'Inspect a detachment',
    portal: 'sa',
    roles: ['sa'],
  },
  {
    path: '/dashboard/reports/securityassistant/planet-sports/inspection/det/new',
    label: 'Inspect a detachment (Planet Sports)',
    portal: 'sa',
    roles: ['sa'],
  },
  {
    path: '/dashboard/reports/securityassistant/inspection/other/new',
    label: 'Log another activity',
    portal: 'sa',
    roles: ['sa'],
    degradesOffline: '"Time since last activity" is hidden offline.',
  },
  {
    path: '/dashboard/reports/securityassistant/critical-incident/new',
    label: 'Report a critical incident',
    portal: 'sa',
    roles: ['sa'],
  },
  {
    path: '/dashboard/reports/securityassistant/soundoff/new',
    label: 'File an SA sound-off',
    portal: 'sa',
    roles: ['sa'],
  },
  {
    path: '/dashboard/reports/securityassistant/mcdonalds/inspection/new',
    label: 'Inspect a store (McDonald’s)',
    portal: 'sa',
    roles: ['sa'],
    degradesOffline: '"Time since last" is hidden offline.',
  },
  {
    path: '/dashboard/reports/securityassistant/planet-sports/inspection/new',
    label: 'Inspect a store (Planet Sports)',
    portal: 'sa',
    roles: ['sa'],
    degradesOffline: '"Time since last" is hidden offline.',
  },
  // ── Supervisor portal — parameterized (PR3) ───────────────────────────────
  // Each requires ?det=<uuid> + pass requireSupervisorOrAdmin's membership gate.
  // The SW matches on pathname (query ignored) but NetworkFirst caches per full
  // URL, so a previously-opened ?det=X shell is available offline. The hub's
  // OfflineSupervisorReports picker supplies ?det from the supervisor's IDB
  // assignedDetachments. degradesOffline note: a det never opened online has no
  // cached shell and falls through to the /offline hub (accepted, spec §10).
  {
    path: '/dashboard/supervisors-portal/daily-reports/augmentation/new',
    label: 'Augmentation report',
    portal: 'supervisor',
    roles: ['supervisor'],
    parameterized: true,
    degradesOffline: 'Only detachments you opened online are ready offline.',
  },
  // Beyond 12 hours / Unmanned Post: the supervisor files it for a guard (the guard self-filing page is retired).
  // The literal path is BEYOND_12_NEW_PATH (lib/beyond-12/paths.ts); this file must stay import-free, and a test pins the match.
  {
    path: '/dashboard/supervisors-portal/daily-reports/beyond-12-hours/new',
    label: 'Beyond 12 hours report',
    portal: 'supervisor',
    roles: ['supervisor'],
    parameterized: true,
    degradesOffline: 'Only detachments you opened online are ready offline.',
  },
]

export const COLD_OPEN_FORM_PATHS: string[] = COLD_OPEN_FORMS.map((f) => f.path)

// Mirror of ADMIN_TIER_ROLES (lib/roles.ts). Duplicated on purpose: this file
// must stay import-free (see header), so it cannot import lib/roles. The
// "mirrors ADMIN_TIER_ROLES" test in __tests__/cold-open-forms.test.ts fails
// if the two ever drift.
const ADMIN_TIER: readonly string[] = ['admin', 'super_admin', 'department_manager']

/**
 * Forms to show on the offline hub for a user with the given cached roles.
 * - Unknown roles (identity not yet seeded) → the guard set (the primary offline
 *   users and the safe default).
 * - Admins (the admin tier: admin / super_admin / department_manager — not only
 *   the 'admin' role mergeAdminRoles injects, CLAUDE.md invariant #18) access
 *   every portal → all forms.
 * - Otherwise → forms whose roles intersect the cached roles.
 */
export function visibleColdOpenForms(
  forms: ColdOpenForm[],
  roles: string[] | null,
): ColdOpenForm[] {
  if (!roles || roles.length === 0) return forms.filter((f) => f.portal === 'guard')
  if (ADMIN_TIER.some((r) => roles.includes(r))) return forms
  return forms.filter((f) => f.roles.some((r) => roles.includes(r)))
}
