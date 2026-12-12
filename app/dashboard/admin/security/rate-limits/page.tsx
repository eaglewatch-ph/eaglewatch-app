import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { requireAdmin } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { RATE_LIMITS } from '@/lib/rate-limit/limits'
import Link from 'next/link'
import { RateLimitChart } from './RateLimitChart'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getRequestNow } from '@/lib/datetime/request-now'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

export const metadata = { title: 'Rate Limits' }


export const dynamic = 'force-dynamic'

type HitRow = {
  hour: string
  limit_name: string | null
  bucket_scope: string | null
  hits: number
}

async function loadStats() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const now = new Date(getRequestNow())
  const [last1h, last24h, last7d] = await Promise.all([
    admin.from('audit_log').select('id', { count: 'exact', head: true })
      .eq('action', 'rate_limit.exceeded')
      .gte('created_at', new Date(now.getTime() - 3600 * 1000).toISOString()),
    admin.from('audit_log').select('id', { count: 'exact', head: true })
      .eq('action', 'rate_limit.exceeded')
      .gte('created_at', new Date(now.getTime() - 24 * 3600 * 1000).toISOString()),
    admin.from('audit_log').select('id', { count: 'exact', head: true })
      .eq('action', 'rate_limit.exceeded')
      .gte('created_at', new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString()),
  ])

  const { data: hits } = await admin
    .from('v_rate_limit_hits_recent')
    .select('hour, limit_name, bucket_scope, hits')
    .order('hour', { ascending: false })
    .limit(1000)

  const bucketTotals = new Map<string, { hits: number; lastHit: string }>()
  for (const row of (hits ?? []) as HitRow[]) {
    if (!row.bucket_scope) continue
    const existing = bucketTotals.get(row.bucket_scope) ?? { hits: 0, lastHit: row.hour }
    existing.hits += row.hits
    if (row.hour > existing.lastHit) existing.lastHit = row.hour
    bucketTotals.set(row.bucket_scope, existing)
  }
  const topHitters = [...bucketTotals.entries()]
    .map(([scope, t]) => ({ scope, hits: t.hits, lastHit: t.lastHit }))
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 10)

  return {
    last1h: last1h.count ?? 0,
    last24h: last24h.count ?? 0,
    last7d: last7d.count ?? 0,
    hits: (hits ?? []) as HitRow[],
    topHitters,
  }
}

export default async function Page() {
  await requireAdmin()
  const stats = await loadStats()

  return (
    <main className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <header className="flex items-baseline justify-between">
        <h1 className="text-2xl font-semibold">Rate-limit observability</h1>
        <Link
          href="/dashboard/admin/audit-log?action=rate_limit.exceeded"
          className={cn(TAP_MD, 'inline-flex items-center text-sm text-blue-600 hover:underline')}
        >
          View full audit log →
        </Link>
      </header>

      <section className="grid grid-cols-3 gap-4">
        {[
          { label: 'Last 1 hour', value: stats.last1h },
          { label: 'Last 24 hours', value: stats.last24h },
          { label: 'Last 7 days', value: stats.last7d },
        ].map((card) => (
          <div key={card.label} className="rounded-xl border border-gray-200 bg-white p-4">
            <div className="text-xs text-gray-500">{card.label}</div>
            <div className="text-3xl font-semibold tabular-nums">{card.value}</div>
            <div className="text-xs text-gray-400">rate-limit hits</div>
          </div>
        ))}
      </section>

      <section className="rounded-xl border border-gray-200 bg-white p-4">
        <h2 className="text-sm font-medium mb-3">Hits per hour (7 days)</h2>
        <RateLimitChart hits={stats.hits} />
      </section>

      <section className="rounded-xl border border-gray-200 bg-white p-4">
        <h2 className="text-sm font-medium mb-3">Top 10 hitters</h2>
        <table className="w-full text-sm">
          <thead className="text-xs text-gray-500 border-b">
            <tr>
              <th className="text-left py-2">Bucket scope</th>
              <th className="text-right py-2">Hits (7d)</th>
              <th className="text-left py-2 pl-4">Last hit</th>
            </tr>
          </thead>
          <tbody>
            {stats.topHitters.length === 0 ? (
              <tr>
                <td colSpan={3} className="py-4 text-center text-gray-400">No rate-limit hits in the last 7 days.</td>
              </tr>
            ) : (
              stats.topHitters.map((row) => (
                <tr key={row.scope} className="border-b last:border-0">
                  <td className="py-2 font-mono text-xs">{row.scope}</td>
                  <td className="py-2 text-right tabular-nums">{row.hits}</td>
                  <td className="py-2 pl-4 text-xs text-gray-500"><PhtDateTime value={new Date(row.lastHit)} preset="numeric" /></td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      <section className="rounded-xl border border-gray-200 bg-white p-4">
        <h2 className="text-sm font-medium mb-3">Configured limits</h2>
        <table className="w-full text-sm">
          <thead className="text-xs text-gray-500 border-b">
            <tr>
              <th className="text-left py-2">Name</th>
              <th className="text-right py-2">Limit</th>
              <th className="text-right py-2">Window</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(RATE_LIMITS).map(([name, cfg]) => (
              <tr key={name} className="border-b last:border-0">
                <td className="py-2 font-mono text-xs">{name}</td>
                <td className="py-2 text-right tabular-nums">{cfg.limit}</td>
                <td className="py-2 text-right tabular-nums">{cfg.windowSeconds}s</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  )
}
