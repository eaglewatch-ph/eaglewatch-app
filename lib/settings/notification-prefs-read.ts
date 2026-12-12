// lib/settings/notification-prefs-read.ts

/** True when the Settings page's own-row read of `user_notification_preferences` could not be trusted: a returned error, or a network failure
 *  (`{ error, status: 0 }`, sometimes with no error object). The same rule as `strictOwnRead` in app/dashboard/settings/actions.ts. A missing
 *  row (`{ data: null }`) is a legitimate answer, not a failure. The page then shows an error panel instead of switches that would all read ON. */
export function notificationPrefsReadFailed(res: { data?: unknown; error?: unknown; status?: number } | null | undefined): boolean {
  return Boolean(res?.error) || res?.status === 0
}
