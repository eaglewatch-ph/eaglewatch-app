// lib/notifications/kind-audience.ts
import { DEPARTMENT_SCOPE_KEYS } from '@/lib/deployment-stats/digest-scopes'
import { isAdminRole } from '@/lib/roles'
import { KIND_AUDIENCE, NOTIFICATION_KINDS, type AudienceRole, type NotificationKind } from '@/lib/guard-requests/types'

const ALL: AudienceRole[] = ['admin', 'supervisor', 'sa', 'guard']

/** The audiences a login belongs to. Admin = the admin tier via isAdminRole (retired `admin` included), never a literal check.
 *  A login with NO recognised role (e.g. only the retired discipline_officer) gets every audience: an empty Settings page is worse. */
export function audienceRolesFor(roles: readonly string[] | null | undefined): AudienceRole[] {
  const out: AudienceRole[] = []
  if (isAdminRole(roles)) out.push('admin')
  for (const r of ['supervisor', 'sa', 'guard'] as const) if (roles?.includes(r)) out.push(r)
  return out.length > 0 ? out : [...ALL]
}

export function kindsForAudience(audience: readonly AudienceRole[]): NotificationKind[] {
  return NOTIFICATION_KINDS.filter((k) => KIND_AUDIENCE[k].some((a) => audience.includes(a)))
}

/** What Settings knows about a login when it decides which switches to list. */
export type KindViewer = {
  roles: readonly string[]
  managerClassifications: readonly string[]
  /** The owner kind's registry channels include `in_app` (see ownerDigestInAppFrom): its in-app copy is ONE broadcast row every admin-tier login sees. */
  ownerDigestInApp: boolean
  /** This login can still SEE at least one non-archived owner-digest row in v_notification_center (rows written while in-app was on stay visible until the 90-day archive). */
  ownerDigestRowsVisible: boolean
  /** This login's STORED pref for the owner kind is false: v_notification_center now hides those rows from it, so ownerDigestRowsVisible cannot see them; it keeps the switch to undo the opt-out. */
  ownerDigestOptedOut: boolean
}

/** The registry key (source 'admin') of the owner weekly digest; Settings reads its `channels` to fill KindViewer.ownerDigestInApp. */
export const OWNER_DIGEST_KIND = 'deployment_stats.weekly_digest' satisfies NotificationKind

/** KindViewer.ownerDigestInApp from the owner kind's registry `channels` (a missing row = null = in-app off). */
export function ownerDigestInAppFrom(channels: unknown): boolean {
  return Array.isArray(channels) && channels.includes('in_app')
}

/** The three owner-digest fields of KindViewer. The ONE place both Settings callers (page.tsx, saveNotificationPrefs) compute them, so they cannot drift.
 *  - channels: the registry row's `channels` (a missing row = null = in-app off).
 *  - visibleRows: the rows of `v_notification_center` (source 'admin', key OWNER_DIGEST_KIND, archived = false, limit 1) read AS the login; null/empty = none visible.
 *  - storedPrefs: the login's stored `user_notification_preferences.prefs` (null = no row yet); only an explicit `false` is an opt-out.
 *  - prefsUnreadable (optional): the page could not read the stored prefs row (error or status 0), so a stored opt-out cannot be seen. It FAILS OPEN too:
 *    ownerDigestOptedOut = true keeps the switch listed. The save never passes it (it refuses the whole save on an unreadable read).
 *  - registryUnreadable / rowsUnreadable: a read failed. The page passes true (it FAILS OPEN: an extra switch is harmless, a hidden one would block an opt-out
 *    of a copy the login can still see) and reports ownerDigestInApp = true; the save fails on an unreadable read instead, so it never reaches here with true. */
export function ownerDigestViewerFields(input: {
  channels: unknown
  registryUnreadable: boolean
  visibleRows: unknown
  rowsUnreadable: boolean
  storedPrefs: unknown
  prefsUnreadable?: boolean
}): Pick<KindViewer, 'ownerDigestInApp' | 'ownerDigestRowsVisible' | 'ownerDigestOptedOut'> {
  const stored = input.storedPrefs && typeof input.storedPrefs === 'object' ? (input.storedPrefs as Record<string, unknown>)[OWNER_DIGEST_KIND] : undefined
  return {
    ownerDigestInApp: input.registryUnreadable || input.rowsUnreadable ? true : ownerDigestInAppFrom(input.channels),
    ownerDigestRowsVisible: Array.isArray(input.visibleRows) && input.visibleRows.length > 0,
    ownerDigestOptedOut: input.prefsUnreadable === true || stored === false,
  }
}

/**
 * Per-kind narrowing on top of the role-level KIND_AUDIENCE, for kinds whose real recipients are finer than "the admin tier".
 * A hidden switch can never be changed (saveNotificationPrefs uses the same set). Keep each rule in step with the kind's registry
 * audience (lib/notifications/audience.ts ROLE_FOR; mirrored in kind-audience.test.ts against registry-audience.json).
 * - owner kind: registry audience `owner` = super_admin for the EMAIL. Its in-app copy (registry channels include `in_app`) is one
 *   broadcast row every admin-tier login sees, and the reader's own switch is the only way to hide it (v_notification_center), so
 *   with in-app on the whole admin tier keeps the switch. Turning in-app off later does not take the switch from an admin-tier login
 *   while it still matters: it keeps it when it can still SEE a non-archived owner-digest row (ownerDigestRowsVisible; the rows stay
 *   until the 90-day archive) or when its stored pref is false (ownerDigestOptedOut; the view hides the rows from it, so it must be able
 *   to undo the opt-out). A super admin always keeps it.
 * - department kind: the send emails audience members (whatever the registry audience: department_manager_global, or class_manager
 *   targets such as "Deployment Manager") whose manager classifications include a digest scope; class_manager recipients are admin-tier only
 *   (resolve-audience.ts profileFilterFor), so the switch rule and the send match. So any admin-tier
 *   login with a digest-scope classification keeps this switch, department_manager role or not. A super admin who is also such a
 *   manager keeps it too: they get the department email whenever they opt out of the owner one.
 */
export const KIND_NARROWING: Partial<Record<NotificationKind, (who: KindViewer) => boolean>> = {
  'deployment_stats.weekly_digest': (who) =>
    who.roles.includes('super_admin') || (isAdminRole(who.roles) && (who.ownerDigestInApp || who.ownerDigestRowsVisible || who.ownerDigestOptedOut)),
  'deployment_stats.weekly_digest_department': (who) =>
    isAdminRole(who.roles) && who.managerClassifications.some((c) => (DEPARTMENT_SCOPE_KEYS as readonly string[]).includes(c)),
}

/** The kinds Settings lists (and saveNotificationPrefs accepts) for a login: its role audiences, then the per-kind narrowing. */
export function kindsForLogin(who: KindViewer): NotificationKind[] {
  return kindsForAudience(audienceRolesFor(who.roles)).filter((k) => KIND_NARROWING[k]?.(who) ?? true)
}
