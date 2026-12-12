// lib/notifications/registry.ts
import { cache } from 'react'
import { createAdminClient } from '@/lib/supabase/admin'
import { metaOrDefault, type NotificationMetaRow, type NotificationSource, type Severity } from './registry-types'

// React's cache() only memoizes within one RSC render pass — it does nothing
// for the cron routes / dispatcher loops that call sendEmail (and therefore
// getNotificationMeta) many times per invocation outside any render, so
// every one of those sendEmail calls was doing a full notification_registry
// SELECT. A small in-process TTL memo below fixes that for those callers
// while the cache() wrapper still gives free per-render dedup inside RSC.
//
// The memo doubles as the LAST GOOD copy of the table: a failed read serves it (without refreshing
// its timestamp, so the very next call retries) and an invalidation only marks it expired, it never
// drops the rows. A failed read is never cached as an empty map.
let memo: { at: number; rows: Map<string, NotificationMetaRow> } | null = null
const TTL_MS = 30_000

/** One full-table read. Returns null on a failed read (error or no data) and leaves the memo alone; stores the memo on success. */
async function readAllRows(): Promise<Map<string, NotificationMetaRow> | null> {
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin as any)
    .from('notification_registry')
    .select('source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on, disabled_at, email_throttle_seconds, email_fanout_cap, email_digest_cadence')
  if (error || !Array.isArray(data)) return null
  const map = new Map<string, NotificationMetaRow>()
  for (const r of data as NotificationMetaRow[]) map.set(`${r.source}:${r.key}`, r)
  memo = { at: Date.now(), rows: map }
  return map
}

async function fetchAllRows(): Promise<Map<string, NotificationMetaRow>> {
  if (memo && Date.now() - memo.at < TTL_MS) return memo.rows
  const rows = await readAllRows()
  if (rows) return rows
  // Failed read: keep serving the last good settings (the next call retries), or an empty map that is NOT cached.
  console.error('[notification-registry] read failed; serving the last good copy')
  return memo ? memo.rows : new Map<string, NotificationMetaRow>()
}

/** All registry rows, cached per request (React cache()) AND memoized for
 *  30s across requests/invocations (the TTL memo above) — the dispatchers
 *  (which run before/without a user session, and outside RSC render
 *  entirely) get the TTL memo's benefit too. Read via service-role. */
const allRows = cache(fetchAllRows)

/** Expire the TTL memo. Call this right after a successful registry write
 *  (see app/dashboard/admin/notifications/settings/actions.ts
 *  updateNotificationRegistry) so a Settings edit takes effect immediately
 *  in the same server process instead of waiting out the 30s TTL. The rows
 *  stay as the fallback for a failed re-read. */
export function invalidateRegistryMemo(): void {
  if (memo) memo = { at: -Infinity, rows: memo.rows }
}

/** The registry row for (source, key), or a safe default if unseeded. */
export async function getNotificationMeta(
  source: NotificationSource, key: string,
): Promise<NotificationMetaRow> {
  const rows = await allRows()
  return metaOrDefault(rows.get(`${source}:${key}`) ?? null, source, key)
}

/** The severity of a REAL registry row, or null when (source, key) has none (unseeded, or the registry could not be read).
 *  Unlike getNotificationMeta this never answers with metaOrDefault's synthetic 'medium': the daily email reserve
 *  (email-daily-usage.ts) must never hold a send it cannot positively identify as low/medium. */
export async function getRegisteredSeverity(source: string, key: string): Promise<Severity | null> {
  const rows = await allRows()
  return rows.get(`${source}:${key}`)?.severity ?? null
}

/** Fail-closed twin of getNotificationMeta for callers that already hold a once-per-window claim: THROWS when the registry
 *  cannot be read (never the last-good copy, never an empty default), so the caller can give its claim back instead of
 *  sending an in-app-only notice with the email audience silently dropped. A fresh (inside the TTL) memo is served as is;
 *  otherwise the table is read again and the memo refreshed on success. */
export async function getNotificationMetaStrict(
  source: NotificationSource, key: string,
): Promise<NotificationMetaRow> {
  const rows = memo && Date.now() - memo.at < TTL_MS ? memo.rows : await readAllRows()
  if (!rows) throw new Error('notification registry read failed')
  return metaOrDefault(rows.get(`${source}:${key}`) ?? null, source, key)
}

/** Fail-closed variant of the `enabled` check for gates that must not guess: reads the ONE
 *  registry row directly (never through the shared TTL memo, so a failed read can neither
 *  poison nor be served from a cached empty map) and THROWS on a Supabase error. An unseeded
 *  row still counts as enabled, matching metaOrDefault. A SUCCESSFUL read expires the shared
 *  memo (its rows stay as the fallback of a failed re-read) so the notifyAdmins call that follows decides on the same fresh state this gate saw
 *  (not a stale entry up to 30 s old). A FAILED read leaves the memo alone: no delivery
 *  follows it. */
export async function isNotificationEnabledStrict(
  source: NotificationSource, key: string,
): Promise<boolean> {
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin as any)
    .from('notification_registry')
    .select('enabled')
    .eq('source', source)
    .eq('key', key)
    .maybeSingle()
  if (error) throw new Error('notification registry read failed')
  invalidateRegistryMemo()
  return metaOrDefault(data ? ({ enabled: data.enabled } as NotificationMetaRow) : null, source, key).enabled
}
