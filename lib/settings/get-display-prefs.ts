// lib/settings/get-display-prefs.ts
// Server-only reads for the current user's display prefs + roles. Used by the
// dashboard layout (density default), the /dashboard landing redirect, and the
// Settings page. React-cache()'d to dedupe within a single request.
import 'server-only'
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyActiveRoles } from '@/lib/auth'
import {
  DEFAULT_DISPLAY_PREFS, sanitizeTableDensity, sanitizeTheme,
  type DisplayPrefs,
} from '@/lib/settings/display-prefs'
import { sanitizeNavOpenGroups } from '@/lib/settings/nav-open-groups'
import { sanitizePinnedPages } from '@/lib/settings/pinned-pages'
import { notificationPrefsReadFailed as ownRowReadFailed } from '@/lib/settings/notification-prefs-read'
import type { UserRole } from '@/types/auth'

export type DisplayPrefsRead = {
  prefs: DisplayPrefs
  /** The own-row read could not be trusted (a returned error or a network failure). `prefs` is then the defaults, NOT what is stored. */
  readFailed: boolean
}

/**
 * The prefs plus whether the read failed. Only the Settings page needs the flag: its Display tab must not show defaults it would then save over
 * the real values. The shell callers use getDisplayPrefs below and keep falling back to the defaults.
 */
export const getDisplayPrefsRead = cache(async (): Promise<DisplayPrefsRead> => {
  const user = await getAuthUser()
  if (!user) return { prefs: DEFAULT_DISPLAY_PREFS, readFailed: false }

  const supabase = await createClient()
  const res = await (supabase as any)
    .from('user_preferences')
    .select('default_landing_path, table_density, theme, nav_open_groups, single_key_shortcuts, pinned_pages')
    .eq('user_id', user.id)
    .maybeSingle()
  const { data, error } = res

  // A returned error and a network failure ({ error, status: 0 }, sometimes without an error object) are both a failed read; a missing row is not.
  const readFailed = ownRowReadFailed(res)
  if (readFailed) console.error('[display-prefs] read failed', { code: error?.code, error })
  if (!data) return { prefs: DEFAULT_DISPLAY_PREFS, readFailed }
  return {
    readFailed,
    prefs: {
      defaultLandingPath: data.default_landing_path ?? null,
      tableDensity: sanitizeTableDensity(data.table_density),
      theme: sanitizeTheme(data.theme),
      navOpenGroups: sanitizeNavOpenGroups(data.nav_open_groups),
      // Only an explicit false turns the keys off; a missing/odd value keeps the default.
      singleKeyShortcuts: data.single_key_shortcuts !== false,
      pinnedPages: sanitizePinnedPages(data.pinned_pages),
    },
  }
})

/** The prefs only (defaults after a failed read): the dashboard layout and the landing redirect. */
export const getDisplayPrefs = cache(async (): Promise<DisplayPrefs> => (await getDisplayPrefsRead()).prefs)

export const getCurrentUserRoles = cache(async (): Promise<UserRole[]> => {
  // Reads through the shared per-request profile snapshot rather than issuing
  // its own `profiles` query — this is the first gate to run on a dashboard
  // render, so it is usually the one that pays for the row everybody else
  // then gets free.
  return (await getMyActiveRoles()) as UserRole[]
})
