// lib/admin-rbac/require.ts
//
// Convenience wrappers — redirect to /dashboard when access is denied.
// Use in server components (layouts, page.tsx) and server actions.

import { redirect } from 'next/navigation'
import { getAdminAccess, canViewSection, canEditSection, canEditSettings } from './access'
import type { AdminAccess } from './access'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'

/** Denial for a signed-in session whose profile is not 'active' (deactivated, pending, rejected). */
export const INACTIVE_ACCOUNT_ERROR = 'Your account is not active.'

/** The profile could not be read (transient). Fails closed like a denial, but carries `retryAfter` — the offline replay
 *  handler (lib/offline/handlers/form-data-redirect.ts) retries only a result with it, so a queued submission of a real,
 *  active user is not failed for good with a false "not active" message. Same shape as filing-gates' UNVERIFIED. */
export const PROFILE_READ_RETRY = { ...ROLE_CHECK_RETRY } as const

/** A section-gate refusal. `retryAfter` is set only for a failed profile read (PROFILE_READ_RETRY). */
export type SectionGateDeny = { ok: false; error: string; retryAfter?: number }

export async function requireAdminSection(sectionKey: string): Promise<AdminAccess> {
  const access = await getAdminAccess()
  if (!canViewSection(access, sectionKey)) redirect('/dashboard')
  return access as AdminAccess
}

/**
 * Server-action equivalent of requireAdminSection for WRITE paths. Returns
 * a discriminated result instead of redirecting — callers (server actions)
 * propagate the `{ ok: false, error }` shape the rest of the codebase uses.
 *
 * Use from any server action that mutates a section's primary tables.
 *
 * Non-admin callers (supervisors, SAs, guards) bypass the classification
 * gate — the action's own role-check (requireSupervisorOrAdmin etc.) is
 * what authorizes them. This wrapper only narrows ADMINS, where
 * classifications apply.
 */
export async function requireSectionEdit(
  sectionKey: string,
): Promise<{ ok: true; access: AdminAccess } | SectionGateDeny> {
  const access = await getAdminAccess()
  if (!access) return { ok: false, error: 'Not signed in' }
  // Before the non-admin pass-through: an inactive session has roles [] and would otherwise look like one. A failed
  // profile read looks the same but is retryable, not a verdict on the account.
  if (access.profileReadFailed) return { ok: false, ...PROFILE_READ_RETRY }
  if (!access.isActive) return { ok: false, error: INACTIVE_ACCOUNT_ERROR }
  if (!access.isAdmin) return { ok: true, access }
  if (!canEditSection(access, sectionKey)) {
    return { ok: false, error: 'Read-only access for your classification' }
  }
  return { ok: true, access }
}

/**
 * Server-action gate for sections whose tables are ADMIN-ONLY at the RLS layer.
 *
 * `requireSectionEdit` deliberately passes non-admins through (line 33) — the
 * action's own role check is what authorizes them. That is correct for tables
 * supervisors may legitimately write. It is WRONG for a table whose RLS is
 * `roles && ARRAY['admin']`: a plain supervisor clears
 * `requireSupervisorOrAdmin() + requireSectionEdit()`, reaches the query, and
 * fails at RLS with a misleading "could not save" error instead of an honest
 * "not allowed". Server actions are directly callable, so the app-layer check
 * has to be explicit rather than inherited from whoever renders the page.
 *
 * Pass `label` to name the thing being written in the denial message
 * (e.g. 'manage loyalty awards' -> "Only admins can manage loyalty awards").
 *
 * Rate limiting stays in the calling action (the enforcement ratchet in
 * __tests__/rate-limit-enforcement.test.ts keys on an import from
 * @/lib/rate-limit/wrap, and folding it in here would blind that scan).
 */
export async function requireAdminSectionEdit(
  sectionKey: string,
  label: string,
): Promise<{ ok: true; access: AdminAccess } | SectionGateDeny> {
  const gate = await requireSectionEdit(sectionKey)
  if (!gate.ok) return gate
  if (!gate.access.isAdmin) return { ok: false, error: `Only admins can ${label}` }
  return { ok: true, access: gate.access }
}

export async function requireSuperAdmin(): Promise<AdminAccess> {
  const access = await getAdminAccess()
  if (!access?.isSuperAdmin) redirect('/dashboard')
  return access
}

/**
 * Page-style gate for App Settings EDIT paths: Super Admin OR Department
 * Manager. Redirects to /dashboard when denied. (Viewing settings is broader —
 * gated by requireAdmin on the settings pages themselves.)
 */
export async function requireSettingsEdit(): Promise<AdminAccess> {
  const access = await getAdminAccess()
  if (!canEditSettings(access)) redirect('/dashboard')
  return access as AdminAccess
}

/**
 * Server-action variant of requireSettingsEdit — returns a discriminated result
 * instead of redirecting, so actions surfacing inline errors (useActionState)
 * show a message rather than navigating away.
 */
export async function requireSettingsEditAction(): Promise<
  { ok: true; access: AdminAccess } | { ok: false; error: string }
> {
  const access = await getAdminAccess()
  if (!access) return { ok: false, error: 'Not signed in' }
  if (!canEditSettings(access)) {
    return { ok: false, error: 'Only Super Admins and Department Managers can edit app settings.' }
  }
  return { ok: true, access }
}

/**
 * Super-admin gate for server ACTIONS (returns a result instead of redirecting).
 * Use this in delete/restore/purge actions, then create the service-role client.
 */
export async function requireSuperAdminAction(): Promise<
  { ok: true; userId: string } | { ok: false; error: string }
> {
  const access = await getAdminAccess()
  if (!access?.isSuperAdmin) return { ok: false, error: 'Forbidden — Super Admin only.' }
  return { ok: true, userId: access.userId }
}

/**
 * The one VIEW-axis predicate behind requireSectionViewPage, requireSectionView
 * and the Statistics actions' view gate. True when `access` may view `sectionKey`:
 * a non-admin always (their role gate authorizes them), an admin when their
 * classification can view the section.
 *
 * One exception (owner decision 2026-10-07): on `reports-sa` an admin who also
 * holds the `sa` role passes — their SA pages are authorized by the SA role,
 * exactly as for a non-admin SA (some accounts are `sa` + `admin`). It is scoped
 * to `reports-sa` so `sa` never lifts an admin restriction on `reports-admin`
 * or any other section, and it is a VIEW rule only: every write gate
 * (requireSectionEdit) still applies the classification to admins.
 */
const SA_ROLE_SECTIONS = new Set(['reports-sa'])

export function passesSectionView(access: AdminAccess, sectionKey: string): boolean {
  if (!access.isActive) return false
  if (!access.isAdmin) return true
  if (SA_ROLE_SECTIONS.has(sectionKey) && access.roles.includes('sa')) return true
  return canViewSection(access, sectionKey)
}

/**
 * Navigation twin of passesSectionView: should this viewer SEE a link to `sectionKey` (sidebar,
 * Cmd-K)? A nav link is shown iff its page would open, so it is canViewSection plus the one
 * exception the page gate carries — an admin holding the `sa` role sees the reports-sa links
 * (their pages open via requireSectionViewPage even with no classification able to view them).
 * Only `reports-sa` differs from canViewSection, and only for admins; a null access (the sidebar
 * passes none for non-admins) is still false, exactly as before.
 */
export function canSeeSectionLink(access: AdminAccess | null, sectionKey: string): boolean {
  if (canViewSection(access, sectionKey)) return true
  return !!access && access.isAdmin && SA_ROLE_SECTIONS.has(sectionKey) && passesSectionView(access, sectionKey)
}

/**
 * READ-axis counterpart to requireSectionEdit — the member of this family that
 * was missing, and the reason ~39 read actions under classified admin sections
 * reached no classification gate at all: there was nothing for them to call.
 * `requireAdminSection` redirects (right for a page, wrong for an action) and
 * `requireSectionEdit` is the WRITE axis (denying a read-only admin a read the
 * matrix never meant to deny), so authors correctly reached for neither and the
 * section axis was simply skipped.
 *
 * Same non-admin passthrough as requireSectionEdit (line 33): supervisors, SAs
 * and guards are authorized by the action's own role gate, and this wrapper
 * only narrows ADMINS by classification. That is what makes it safe to pair
 * onto a MIXED-audience action (`requireSaOrAdmin() + requireSectionView(key)`)
 * as well as an admin-only one — unlike bare `canViewSection`, which returns
 * false for every non-admin because their `classifications` array is empty.
 *
 * Pair it with the role gate, never in place of one: this answers WHICH admin,
 * the role gate answers whether the caller is an admin at all.
 *
 * Uses passesSectionView, so `reports-sa` carries that predicate's one exception: an admin who
 * also holds the `sa` role passes (see its JSDoc) — view gates only, never a write gate.
 */
export async function requireSectionView(
  sectionKey: string,
): Promise<{ ok: true; access: AdminAccess } | SectionGateDeny> {
  const access = await getAdminAccess()
  if (!access) return { ok: false, error: 'Not signed in' }
  if (access.profileReadFailed) return { ok: false, ...PROFILE_READ_RETRY }
  if (!access.isActive) return { ok: false, error: INACTIVE_ACCOUNT_ERROR }
  if (!passesSectionView(access, sectionKey)) {
    return { ok: false, error: 'Your classification does not have access to this section' }
  }
  return { ok: true, access }
}

/**
 * Throwing form of requireSectionView, for the many read actions whose return
 * type carries no error shape (`Promise<ExportRow[]>`, `Promise<string>`).
 * Throwing is how those actions already degrade — `requireAdmin()` throws
 * `Forbidden: admin role required` — so this keeps one failure mode per action
 * rather than inventing a second. Do NOT widen a plain return type to a result
 * shape just to carry the denial; callers do not expect it.
 */
export async function assertSectionView(sectionKey: string): Promise<AdminAccess> {
  const gate = await requireSectionView(sectionKey)
  // A failed profile read (retryAfter) is not a refusal: no "Forbidden" prefix, so it reads as the transient error it is.
  if (!gate.ok) throw new Error(gate.retryAfter != null ? gate.error : `Forbidden: ${gate.error}`)
  return gate.access
}

/**
 * PAGE form of requireSectionView: redirects instead of returning a result.
 * No session → /login; a session whose profile is not active → /pending. An ADMIN whose classification cannot view `sectionKey`
 * → /dashboard (see passesSectionView for the `sa` + `admin` exception on
 * `reports-sa`). Everyone else passes — SAs, supervisors and guards hold no
 * classifications, and the page's own role check is what authorizes them
 * (same non-admin passthrough as requireSectionView). NOT a classification check
 * for non-admins. A transient profile-read failure is reported, not guessed at: the page throws (error boundary).
 * Call it FIRST in the page, before any data read; the SA-pages ratchet test
 * (__tests__/sa-pages-section-gate.test.ts) enforces that.
 */
export async function requireSectionViewPage(sectionKey: string): Promise<AdminAccess> {
  const access = await getAdminAccess()
  if (!access) redirect('/login')
  // A failed profile read is not a deactivation: /pending would bounce an active user to /dashboard and drop the deep
  // link. Throw (constant message, h14) so the error boundary offers a retry, as readRestrictions does.
  if (access.profileReadFailed) throw new Error(PROFILE_READ_RETRY.error)
  if (!access.isActive) redirect('/pending')
  if (!passesSectionView(access, sectionKey)) redirect('/dashboard')
  return access
}
