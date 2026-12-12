import 'server-only'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { createThrottledLogger } from '@/lib/sharing/throttled-log'

const PUBLIC_LOG_INTERVAL_MS = 5 * 60_000
/** Public share pages: one read-failure log per tag per 5 minutes per process. */
export const logPublicShareFailure = createThrottledLogger(PUBLIC_LOG_INTERVAL_MS)

/** Shown when the settings read fails — sharing is refused, never defaulted on. */
export const SHARING_SETTINGS_UNAVAILABLE = 'Sharing settings could not be loaded — try again in a moment.'

/**
 * Read the two public-sharing app_settings rows with the SERVICE-ROLE client.
 *
 * Why service role: `app_settings` RLS is admin-only ("app_settings: admin
 * only", 002_master_lists.sql), so a user-client read by an SA returns zero
 * rows with NO error — and the parsers default absent rows to ON + sa. That
 * silently disabled the admin's kill switch and min-role for every SA (Codex
 * review 2026-10-05, P1-6). Callers gate the caller first; this only reads
 * two non-secret keys.
 *
 * Returns null on ANY failure (no service key, query error, throw) so callers
 * fail CLOSED. `{}` means "read fine, rows absent" — defaults apply.
 *
 * `opts.publicPage` marks a caller on an anonymous share page: its failure logs
 * go through the per-process throttle (an outage must not log once per page
 * view). Authenticated callers log every failure, unchanged.
 */
export async function readSharingSettingRows(
  keys: readonly [string, string],
  opts: { publicPage?: boolean } = {},
): Promise<Record<string, string> | null> {
  const fail = (detail: string) => {
    if (opts.publicPage) logPublicShareFailure('[sharing-settings] read failed', detail)
    else console.error('[sharing-settings] read failed', detail)
    return null
  }
  if (!hasAdminClient()) return fail('no service-role client')
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (createAdminClient() as any)
      .from('app_settings')
      .select('key, value')
      .in('key', [...keys])
    if (error || !Array.isArray(data)) return fail(error?.message ?? 'non-array data')
    const rows: Record<string, string> = {}
    for (const r of data as { key: string; value: string }[]) rows[r.key] = r.value
    return rows
  } catch (e) {
    return fail(String(e))
  }
}
