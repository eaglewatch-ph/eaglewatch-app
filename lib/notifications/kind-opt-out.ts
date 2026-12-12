// lib/notifications/kind-opt-out.ts
//
// The one definition of "this user switched this notice off". Only OPTIONAL kinds (OPTIONAL_NOTIFICATIONS) can be switched off; a mandatory
// kind ignores the blob. The DB twin is public.optional_notification_kinds() (20261029100200_notification_center_honours_optouts.sql);
// lib/notifications/__tests__/optional-kinds-parity.test.ts keeps the two lists equal.
import { OPTIONAL_NOTIFICATIONS, type NotificationKind } from '@/lib/guard-requests/types'
import { chunkIds } from '@/lib/supabase/chunked-in'

export type PrefsBlob = Record<string, unknown> | null | undefined

/** `known: false` means the preferences could not be read. It is NOT "nobody opted out": every caller must choose a direction (N4: deliver,
 *  N2: do not admit the live row) and say why. */
export type OptOutRead = { known: true; ids: Set<string> } | { known: false }

export function kindOptedOut(prefs: PrefsBlob, kind: string): boolean {
  return OPTIONAL_NOTIFICATIONS.has(kind as NotificationKind) && prefs?.[kind] === false
}

export function optedOutKinds(prefs: PrefsBlob): string[] {
  return [...OPTIONAL_NOTIFICATIONS].filter((k) => prefs?.[k] === false)
}

/** Users (of `userIds`) who switched `kind` off: ONE chunked read of user_notification_preferences (h12: at most 50 ids per .in(); one row per
 *  user, so no paging). STRICT: a returned `error`, a network failure (supabase-js resolves `{ error, status: 0 }`), a missing `data`, a rejected or
 *  thrown request in ANY chunk gives `{ known: false }`. A user without a preferences row is a real answer (not opted out). `admin` is the
 *  service-role client (prefs are own-row RLS). Never logs error text. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function readOptedOutUserIds(admin: any, userIds: string[], kind: string): Promise<OptOutRead> {
  if (userIds.length === 0 || !OPTIONAL_NOTIFICATIONS.has(kind as NotificationKind)) return { known: true, ids: new Set() }
  const results = await Promise.all(chunkIds(userIds).map(async (chunk) => {
    try {
      return (await admin.from('user_notification_preferences').select('user_id, prefs').in('user_id', chunk)) as
        { data: { user_id: string; prefs: PrefsBlob }[] | null; error?: unknown; status?: number }
    } catch {
      return null
    }
  }))
  const ids = new Set<string>()
  for (const r of results) {
    if (!r || r.error || r.status === 0 || !Array.isArray(r.data)) return { known: false }
    for (const row of r.data) if (kindOptedOut(row.prefs, kind)) ids.add(row.user_id)
  }
  return { known: true, ids }
}
