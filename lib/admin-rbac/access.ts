// lib/admin-rbac/access.ts
//
// Computes an AdminAccess snapshot for the current request and exposes
// pure helpers for gating decisions.
//
// getAdminAccess() is cached per request via React's `cache()` — the
// sidebar + page-level checks all hit it but only one DB lookup fires.

import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyProfileRead } from '@/lib/auth'
import { isAdminRole } from '@/lib/roles'
import type { AdminClassification } from './sections'

/** Scope of a restriction row. 'all' is the legacy whole-section deny;
 *  'write' is the new accounting-read-only shape; 'read' is the symmetric
 *  counterpart. Mirrors the DB CHECK constraint. */
export type RestrictedAction = 'all' | 'read' | 'write'

export type AdminAccess = {
  userId: string
  roles: string[]
  isSuperAdmin: boolean
  isDepartmentManager: boolean
  isAdmin: boolean              // admin tier: isAdminRole(roles) = admin / super_admin / department_manager
  /** True only when the profile's status is 'active'. An inactive/pending/rejected session still gets a
   *  snapshot (null means signed out) but with roles [] — which reads as a non-admin, so the section gates in
   *  require.ts check this BEFORE their non-admin pass-through. */
  isActive: boolean
  /** True when the profile query itself failed (transient), so `isActive` is false for want of an answer, not because the
   *  account is deactivated. Still fail-closed (roles []), but the section gates report it as retryable, never as
   *  'Your account is not active.' Absent/false everywhere else. */
  profileReadFailed?: boolean
  classifications: AdminClassification[]
  /** Departments this user manages (per-dept manager routing target). */
  managerClassifications: AdminClassification[]
  /** Set of "classification:section_key:action" strings — O(1) membership
   *  test. The action axis is included so 'all' / 'read' / 'write'
   *  restrictions can be queried independently. */
  restrictions: Set<string>
}

function restrictionKey(classification: string, sectionKey: string, action: RestrictedAction): string {
  return `${classification}:${sectionKey}:${action}`
}

type RestrictionRow = { classification: string; section_key: string; restricted_action: RestrictedAction }

/** The restriction matrix is tiny (single-digit rows) and shared by every
 *  classification, so it is read whole rather than filtered — but it must not
 *  be read in SERIES with the profile the way it used to be. Split out so the
 *  snapshot below can Promise.all the two. */
async function readRestrictions(): Promise<RestrictionRow[]> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error, status } = await (supabase as any)
    .from('admin_section_restrictions')
    .select('classification, section_key, restricted_action')
  // Fail closed: an empty matrix means "nothing is restricted" (canViewSection admits every classified admin), so a
  // failed read must never be mistaken for one. A request that got no response at all comes back as { data: null, error: null, status: 0 }
  // (supabase-js), so status 0 and a non-array payload fail too. The message is constant (no error text, h14).
  if (error || status === 0 || !Array.isArray(data)) throw new Error('Could not load the admin section restrictions.')
  return data as RestrictionRow[]
}

const cached = cache(async (): Promise<AdminAccess | null> => {
  const user = await getAuthUser()  // local JWT verification — no auth-server call
  if (!user) return null

  // The profile read is shared with every other gate in the request via
  // getMyProfile()'s React cache, so on any rendered page it has already been
  // issued by the dashboard layout and resolves here for free.
  //
  // Super admins and department managers bypass classification outright in
  // canViewSection / canEditSection / canEditSettings, so the matrix can never
  // change their answer — and it has to be read AFTER the profile to know
  // that. There is no way to both issue the query eagerly and not pay for it:
  // starting it in parallel and discarding the result saves nothing.
  //
  // The trade: a super admin or department manager now makes ONE read instead
  // of two, on every request. A CLASSIFIED admin who reaches this cold — a
  // bare server action, with no layout render to have warmed getMyProfile() —
  // pays two serial reads where it used to be one parallel wave. That is a
  // ~40ms hop on a five-row table, against a round trip saved on every page
  // the owner's own super-admin session loads.
  const { profile: fetched, readFailed } = await getMyProfileRead()
  // A deactivated (or still pending) profile grants nothing, even while its session and
  // middleware's 60s profile cookie are still warm. Mirrors the DB's is_active_user().
  const profile = fetched?.status === 'active' ? fetched : null

  const roles = profile?.roles ?? []
  const bypassesClassification =
    roles.includes('super_admin') || roles.includes('department_manager')

  // The matrix is only ever consulted per classification (canViewSection / canEditSection loop over them), so a
  // profile with none — guard, SA, supervisor, an unclassified admin — can never get a different answer from it.
  // Skipping the read for them keeps readRestrictions' fail-closed throw on the classified admins it protects,
  // instead of failing every non-admin request when the read errors (#1795), and saves a read per such request.
  const classifications = (profile?.admin_classifications ?? []) as AdminClassification[]
  const needsMatrix = !bypassesClassification && classifications.length > 0
  const restrictionRows = needsMatrix ? await readRestrictions() : []

  type Row = RestrictionRow
  const restrictions = new Set<string>(
    ((restrictionRows ?? []) as Row[]).map((r) =>
      restrictionKey(r.classification, r.section_key, r.restricted_action),
    ),
  )

  return {
    userId: user.id,
    roles,
    isSuperAdmin: roles.includes('super_admin'),
    isDepartmentManager: roles.includes('department_manager'),
    isAdmin: isAdminRole(roles),
    isActive: profile !== null,
    profileReadFailed: readFailed,
    classifications,
    managerClassifications: (profile?.manager_classifications ?? []) as AdminClassification[],
    restrictions,
  }
})

export async function getAdminAccess(): Promise<AdminAccess | null> {
  return cached()
}

/** Pure: does this access permit viewing the given section?
 *  SuperAdmin and Department Manager bypass classification checks. A 'read'
 *  or 'all' restriction on any of the caller's classifications denies. */
export function canViewSection(access: AdminAccess | null, sectionKey: string): boolean {
  if (!access) return false
  if (access.isSuperAdmin) return true
  if (access.isDepartmentManager) return true
  for (const cls of access.classifications) {
    const allowedHere = !access.restrictions.has(restrictionKey(cls, sectionKey, 'all'))
                     && !access.restrictions.has(restrictionKey(cls, sectionKey, 'read'))
    if (allowedHere) return true
  }
  return false
}

/** Pure: does this access permit MUTATING the given section?
 *  SuperAdmin and Department Manager bypass. For everyone else,
 *  membership in AT LEAST ONE classification that permits the write
 *  grants the edit — mirrors canViewSection's "any allowing
 *  classification wins" semantics. */
export function canEditSection(access: AdminAccess | null, sectionKey: string): boolean {
  if (!access) return false
  if (access.isSuperAdmin) return true
  if (access.isDepartmentManager) return true
  for (const cls of access.classifications) {
    const allowedHere = !access.restrictions.has(restrictionKey(cls, sectionKey, 'all'))
                     && !access.restrictions.has(restrictionKey(cls, sectionKey, 'write'))
    if (allowedHere) return true
  }
  return false
}

/** Pure: can this access edit app settings? Super Admin OR Department Manager.
 *  (The Super Admin *role grant* itself is further gated to Super Admins only —
 *  see superAdminGrantBlocked in admin-classifications/actions-pure.ts.) */
export function canEditSettings(access: AdminAccess | null): boolean {
  return !!access && (access.isSuperAdmin || access.isDepartmentManager)
}

/** Pure: does this access manage the given department classification? */
export function isManagerOf(access: AdminAccess | null, classification: string): boolean {
  if (!access) return false
  return access.managerClassifications.includes(classification as AdminClassification)
}

/** Pure: does this access permit viewing the Discipline section / DO home? */
export function canViewDiscipline(access: AdminAccess | null): boolean {
  if (!access) return false
  return (
    access.isSuperAdmin ||
    access.isDepartmentManager ||
    access.roles.includes('discipline_officer') ||
    canViewSection(access, 'discipline')
  )
}

/** Pure: does this access permit EDITING IAS records (Section C sign gate)?
 *  Admits: super_admin / department_manager (bypass everything), the legacy
 *  `discipline_officer` role (kept for back-compat), and admins carrying the
 *  `discipline` classification who can edit the Discipline section (so a
 *  read-only restriction still blocks the mutate — view ≠ edit). */
export function canEditDiscipline(access: AdminAccess | null): boolean {
  if (!access) return false
  const isDisciplineStaff =
    access.classifications.includes('discipline') && canEditSection(access, 'discipline')
  return (
    access.isSuperAdmin ||
    access.isDepartmentManager ||
    access.roles.includes('discipline_officer') ||
    isDisciplineStaff
  )
}

/** Pure: who may act on (acknowledge / cancel) a Resignation movement the nightly run auto-filed (#2607 ruling f; owner 2026-11-29): an
 *  ACTIVE admin-tier account that is a super admin or department manager, or Discipline / Deployment staff (the legacy `discipline_officer`
 *  role, the `discipline` classification with Discipline edit, or the `deployment` classification) who can also EDIT the Deployment section,
 *  because Guard Movement is where the row lives (decision 11: the database, the action gate and the notice link never disagree). HR,
 *  medical and unclassified admins are refused. SQL twin: `resignation_sweep_actor_ok` (20270114100200); one case table runs through both. */
export function canActOnAutoFiledResignation(access: AdminAccess | null): boolean {
  if (!access || !access.isActive || !access.isAdmin) return false
  if (access.isSuperAdmin || access.isDepartmentManager) return true
  return (
    canEditSection(access, 'deployment') &&
    (access.roles.includes('discipline_officer') ||
      (access.classifications.includes('discipline') && canEditSection(access, 'discipline')) ||
      access.classifications.includes('deployment'))
  )
}

/** View gate for the Discipline section / DO home. View-analog of
 *  requireDisciplineEditor. */
export async function requireDisciplineViewer():
  Promise<{ ok: true; access: AdminAccess } | { ok: false; error: string }> {
  const access = await getAdminAccess()
  if (!access) return { ok: false, error: 'Not authenticated.' }
  return canViewDiscipline(access)
    ? { ok: true, access }
    : { ok: false, error: 'Only Discipline staff can view this.' }
}

/** Gate for IAS void/edit. The unified discipline gate — any of:
 *  - super_admin / department_manager (bypass everything), or
 *  - the legacy `discipline_officer` role, or
 *  - an admin carrying the `discipline` classification who can edit the
 *    Discipline section (so a discipline-section that's been set read-only
 *    for that classification still blocks the mutate — view ≠ edit).
 *  The classification + section-edit path keeps this consistent with the
 *  Discipline section gate (lib/admin-rbac/sections.ts `discipline`): the
 *  same people who own Discipline Cases can void/edit IAS.
 *  Inner boolean decision is `canEditDiscipline` — single source of truth. */
export async function requireDisciplineEditor():
  Promise<{ ok: true; access: AdminAccess } | { ok: false; error: string }> {
  const access = await getAdminAccess()
  if (!access) return { ok: false, error: 'Not authenticated.' }
  return canEditDiscipline(access)
    ? { ok: true, access }
    : { ok: false, error: 'Only Discipline staff can void or edit IAS records.' }
}
