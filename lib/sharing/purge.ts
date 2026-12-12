// Pure helper for the expired-share-token purge cron. The cutoff is the ISO
// timestamp `graceDays` before `now`; the cron deletes tokens that became
// unusable before it. Kept pure + tested (no DB) so the predicate is verifiable.

/** Default grace window before an unusable share token is purged (owner: 30d). */
export const SHARE_TOKEN_PURGE_GRACE_DAYS = 30

const DAY_MS = 24 * 3600 * 1000

/** ISO cutoff = now − graceDays. Tokens revoked/expired before this are purgeable. */
export function purgeCutoffIso(now: Date, graceDays: number = SHARE_TOKEN_PURGE_GRACE_DAYS): string {
  return new Date(now.getTime() - graceDays * DAY_MS).toISOString()
}
