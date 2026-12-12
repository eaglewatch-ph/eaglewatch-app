// app/dashboard/settings/actions.ts
'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { guardOwnPrefWrite } from '@/lib/settings/pref-write-guard'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { OPTIONAL_NOTIFICATIONS } from '@/lib/guard-requests/types'
import { invalidateBellCache } from '@/lib/notifications/bell-cache'
import { writeNotificationPrefsMerged, type PrefsColumns } from '@/lib/notifications/prefs-write'
import { kindsForLogin, OWNER_DIGEST_KIND, ownerDigestViewerFields } from '@/lib/notifications/kind-audience'
import { sanitizeTableDensity, sanitizeTheme } from '@/lib/settings/display-prefs'
import { normalizeLandingChoice } from '@/lib/settings/landing-options'
import type { UserRole } from '@/types/auth'
import { activeRolesOf } from '@/lib/roles'

type Result = { ok: boolean; error?: string }

// A database error's own text never reaches the screen (h34): userFacingDbError redacts it to this sentence.
const SAVE_FAILED = 'Could not save — check your connection and try again.'

/** Trim + cap a free-text phone number; empty => null. */
function cleanPhone(raw: string | null | undefined): string | null {
  if (!raw) return null
  const t = raw.trim()
  if (!t) return null
  return t.slice(0, 32)
}

/** One strict own-row read for the settings saves. A returned error, a network failure (`{ error, status: 0 }`) and a thrown/rejected
 *  request all give null = FAILED. A missing row is { data: null }, a legitimate answer. Logs constant text only (h14) and never returns error text. */
async function strictOwnRead<T>(run: () => PromiseLike<{ data: T | null; error?: unknown; status?: number }>): Promise<{ data: T | null } | null> {
  try {
    const res = await run()
    if (res.error || res.status === 0) { console.error('[settings] a save-time read failed'); return null }
    return { data: res.data ?? null }
  } catch {
    console.error('[settings] a save-time read threw')
    return null
  }
}

/**
 * Save notification preferences: per-kind optional toggles + the wired Email
 * channel + phone number. In-app is always on; SMS/Viber/WhatsApp are not
 * written here (UI is "coming soon") so they keep their column defaults.
 *
 * Partial by design: the form sends only what the user changed in THIS tab. A kind left out of `prefs`, an `undefined` channelEmail and an
 * `undefined` phoneNumber all keep their stored value (a `null` phoneNumber clears it), so a stale second tab cannot overwrite a change made elsewhere.
 */
// authz-ok: self-scoped — guardOwnPrefWrite (ownerId must equal auth user, refused while impersonating) runs before any read or write; every read and write is keyed user_id: user.id (RLS own_prefs_all).
export async function saveNotificationPrefs(ownerId: string, input: {
  prefs?: Record<string, boolean>
  channelEmail?: boolean
  phoneNumber?: string | null
}): Promise<Result> {
  const supabase = await createClient()
  const sb: any = supabase
  const g = await guardOwnPrefWrite(sb, ownerId)
  if ('error' in g) return { ok: false, error: g.error }
  const user = { id: g.userId }

  // ALL reads must succeed before anything is written: a failed roles read would otherwise become roles = [] (which audienceRolesFor maps to
  // EVERY audience). The registry read says whether the owner digest's in-app copy is on (then the whole admin tier keeps its switch); a missing
  // row is a legitimate answer (in-app off), an unreadable one fails the save. The view read says whether this login can still see an owner-digest
  // row (an admin keeps the switch while it does, see KIND_NARROWING); an unreadable one fails the save too. The STORED prefs are read (strictly)
  // by the writer below, together with the write, so the merge runs against the row it replaces.
  const [profileRead, registryRead, rowsRead] = await Promise.all([
    strictOwnRead<{ roles: string[] | null; status: string; manager_classifications: string[] | null }>(() => sb.from('profiles').select('roles, status, manager_classifications').eq('id', user.id).maybeSingle()),
    strictOwnRead<{ channels: string[] | null }>(() => sb.from('notification_registry').select('channels').eq('source', 'admin').eq('key', OWNER_DIGEST_KIND).maybeSingle()),
    strictOwnRead<{ id: string }[]>(() => sb.from('v_notification_center').select('id').eq('source', 'admin').eq('key', OWNER_DIGEST_KIND).eq('archived', false).limit(1)),
  ])
  if (!profileRead || !profileRead.data) return { ok: false, error: SAVE_FAILED }
  // A profile that is not active has no roles (activeRolesOf gives [], which audienceRolesFor also maps to EVERY audience): refuse, write nothing.
  if (profileRead.data.status !== 'active') return { ok: false, error: SAVE_FAILED }
  if (!registryRead || !rowsRead) return { ok: false, error: SAVE_FAILED }
  const profile = profileRead.data
  const sent = input.prefs ?? {}

  const result = await writeNotificationPrefsMerged(sb, user.id, (storedRow) => {
    const stored = storedRow?.prefs ?? null // null = no row yet: nothing to merge with
    const allowed = new Set<string>(kindsForLogin({ roles: activeRolesOf(profile), managerClassifications: profile.manager_classifications ?? [], ...ownerDigestViewerFields({ channels: registryRead.data?.channels, registryUnreadable: false, visibleRows: rowsRead.data, rowsUnreadable: false, storedPrefs: stored, prefsUnreadable: false }) }))

    // Merge, never replace blindly (#1876): start from every STORED boolean of a known optional kind, then let the client overwrite only the kinds inside
    // the caller's own audience that it actually sent. A kind the client left out (or one outside the audience) keeps its stored value, and the write
    // replaces the whole object, so nothing stored is lost. Non-optional / unknown keys are dropped — never trust the client blob.
    const cleaned: Record<string, boolean> = {}
    for (const kind of OPTIONAL_NOTIFICATIONS) {
      if (typeof stored?.[kind] === 'boolean') cleaned[kind] = stored[kind] as boolean
      if (allowed.has(kind) && kind in sent) cleaned[kind] = !!sent[kind]
    }

    // A column the caller did not send keeps its stored value; a first-ever row takes today's defaults (email on, no phone).
    const cols: PrefsColumns = { prefs: cleaned }
    if (input.channelEmail !== undefined) cols.channel_email = !!input.channelEmail
    else if (!storedRow) cols.channel_email = true
    if (input.phoneNumber !== undefined) cols.phone_number = cleanPhone(input.phoneNumber)
    else if (!storedRow) cols.phone_number = null
    return cols
  })
  if (!result.ok) {
    if (result.reason === 'write') {
      console.error('[settings] notification prefs save failed', result.error)
      return { ok: false, error: userFacingDbError(result.error as Parameters<typeof userFacingDbError>[0], SAVE_FAILED) }
    }
    // An unreadable stored row and a row that kept changing under us (both logged by the writer) show the same retry text.
    return { ok: false, error: SAVE_FAILED }
  }

  // The switches change what the bell shows (v_notification_center hides a switched-off kind): drop this user's cached bell so it hides at once.
  invalidateBellCache(user.id)
  revalidatePath('/dashboard/settings')
  return { ok: true }
}

/**
 * Save display preferences (own row, self-service).
 *
 * Partial by design: the form sends only what the user changed in THIS tab. An `undefined` field keeps its stored value (the upsert writes only
 * the given columns: an existing row keeps the others, a first row takes the column defaults), so a stale second tab cannot overwrite a change
 * made elsewhere. `defaultLandingPath: null` is a real choice (the role's home page).
 */
// authz-ok: self-scoped — guardOwnPrefWrite (ownerId must equal auth user, refused while impersonating) runs before any read or write; upsert keyed user_id: user.id with onConflict 'user_id'.
export async function saveDisplayPrefs(ownerId: string, input: {
  defaultLandingPath?: string | null
  tableDensity?: string
  theme?: string
}): Promise<Result> {
  const supabase = await createClient()
  const sb: any = supabase
  const g = await guardOwnPrefWrite(sb, ownerId)
  if ('error' in g) return { ok: false, error: g.error }
  const user = { id: g.userId }

  const cols: Record<string, unknown> = {}
  if (input.defaultLandingPath !== undefined) {
    // The landing choice is validated against the whitelist FOR THESE ROLES. A failed (or empty) read must not become roles = [], which would
    // resolve the stored choice to null and silently reset the user's landing page: refuse and write nothing.
    const profileRead = await strictOwnRead<{ roles: string[] | null; status: string }>(() => sb.from('profiles').select('roles, status').eq('id', user.id).maybeSingle())
    if (!profileRead || !profileRead.data) return { ok: false, error: SAVE_FAILED }
    // A non-active profile has no roles either (activeRolesOf gives []): same refusal, nothing written.
    if (profileRead.data.status !== 'active') return { ok: false, error: SAVE_FAILED }
    cols.default_landing_path = normalizeLandingChoice(input.defaultLandingPath, activeRolesOf(profileRead.data) as UserRole[])
  }
  if (input.tableDensity !== undefined) cols.table_density = sanitizeTableDensity(input.tableDensity)
  if (input.theme !== undefined) cols.theme = sanitizeTheme(input.theme)
  if (Object.keys(cols).length === 0) {
    // Nothing changed in this tab. Still revalidate: every ok result brings fresh props, which is what lets the form drop a pending recovery
    // refresh after an earlier lost response (noteServerReached in lib/ui/safe-refresh.ts) without leaving a stale baseline.
    revalidatePath('/dashboard/settings')
    return { ok: true }
  }

  const { error } = await sb
    .from('user_preferences')
    .upsert(
      { user_id: user.id, ...cols, updated_at: new Date().toISOString() },
      { onConflict: 'user_id' },
    )
  if (error) {
    console.error('[settings] display prefs save failed', error)
    return { ok: false, error: userFacingDbError(error, SAVE_FAILED) }
  }

  revalidatePath('/dashboard/settings')
  // Density/theme affect the dashboard shell on next navigation.
  revalidatePath('/dashboard', 'layout')
  return { ok: true }
}
