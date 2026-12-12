// app/dashboard/settings/SettingsFocusRefresh.tsx
'use client'

import { useEffect } from 'react'
import { onPageVisibilityChange } from '@/lib/ui/use-page-visible'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

/** A tab hidden for less than this comes back without a refresh (a quick glance at another tab is not worth a server render). */
export const FOCUS_REFRESH_MIN_HIDDEN_MS = 30_000

/**
 * Renders nothing. When the Settings tab becomes visible again after being hidden for at least FOCUS_REFRESH_MIN_HIDDEN_MS, re-reads the saved
 * preferences (one server render of the page), so a stale tab is current before the user saves: another tab or device may have changed them.
 * No refresh on first mount, and a silent one: offline / server unreachable does nothing at all (no toast, no hard reload).
 *
 * Safe while the user is mid-edit, with no pending-save check needed: the sections adopt fresh props per field (DisplayForm / NotificationsForm,
 * "Fresh server props" block) — a field still equal to its baseline adopts the new server value, an edited field keeps the user's edit — and the
 * baseline moves to the server value so the next Save diffs against what the server now holds. A save in flight is covered too: the form is
 * locked while it is pending, so a sent field differs from the old baseline and fresh props leave it alone. If the background read behind the refresh
 * FAILED (the ping passes but the database read does not), the page reports a failed read: a form that is already mounted stays mounted, with its
 * draft and its last good values, and only a section that never had a good read shows the Reload panel (useLastGoodRead, used by DisplaySection and
 * NotificationsSection). KeyboardSection has no server props (its switch saves on change through its own hook), so there is nothing for a refresh
 * to disturb.
 *
 * Kept alongside components/offline/SafeRefreshSettler.tsx (dashboard layout), which settles a refresh an unmounted form still OWED: that is about a
 * possibly-committed save, this is about staleness after any long absence, owed or not. When both apply on one focus the two silent refreshes
 * are harmless (two renders of the same page).
 */
export default function SettingsFocusRefresh() {
  const refresh = useSafeRefresh()
  useEffect(() => {
    let hiddenAt: number | null = null // set only by a hidden event after mount, so mounting (visible or not) never refreshes
    return onPageVisibilityChange((state) => {
      if (state === 'hidden') { hiddenAt = Date.now(); return }
      const since = hiddenAt
      hiddenAt = null
      if (since !== null && Date.now() - since >= FOCUS_REFRESH_MIN_HIDDEN_MS) void refresh({ silent: true })
    })
  }, [refresh])
  return null
}
