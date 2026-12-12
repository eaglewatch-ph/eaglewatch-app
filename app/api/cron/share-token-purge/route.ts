// Daily purge of unusable public share tokens (UIR / Critical Incident /
// Inspection). Deletes rows that became unusable > 30 days ago:
//   - revoked_at < cutoff                          (revoked long ago), OR
//   - revoked_at IS NULL AND expires_at < cutoff   (expired long ago, never revoked)
// Active links and recently-closed ones (within the 30-day grace) are kept so
// the audit view still shows them. Auth + heartbeat + outcome recording live in
// withCronHealth (Bearer CRON_SECRET, constant-time).
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { shareTokenPurge } from '@/lib/cron-health/registry'
import { purgeCutoffIso } from '@/lib/sharing/purge'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const TABLES = ['uir_share_tokens', 'ci_share_tokens', 'inspection_share_tokens'] as const

export const GET = withCronHealth(shareTokenPurge, async (sb) => {
  const cutoff = purgeCutoffIso(new Date())
  const perTable: Record<string, number> = {}
  let purged = 0

  for (const table of TABLES) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (sb as any)
      .from(table)
      .delete()
      .or(`revoked_at.lt.${cutoff},and(revoked_at.is.null,expires_at.lt.${cutoff})`)
      .select('token')
    if (error) throw new Error(`${table}: ${error.message}`)
    const n = (data ?? []).length
    perTable[table] = n
    purged += n
  }

  return { purged, perTable, cutoff }
})
