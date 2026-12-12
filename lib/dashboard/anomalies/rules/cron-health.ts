import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { readCronHealth } from '@/lib/cron-health/read'
import { formatDurationMs } from '@/lib/cron-health/duration'

const KEY = 'cron-health'
const LABEL = 'Cron health'
const DRILL = '/dashboard/admin/cron-health'
const CLASSIFICATION = 'operations' as const

export const cronHealthRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    const base = { key: KEY, label: LABEL, classification: CLASSIFICATION, drillHref: DRILL }
    try {
      const reports = await readCronHealth(supabase)
      const items: AnomalyItem[] = reports
        .filter((r) => r.verdict !== 'ok')
        .map((r) => ({
          id: r.cron.key,
          name: r.cron.label,
          subText: r.detail,
          // Degraded rows drill to where the partial failures live (e.g. the
          // email log filtered to failed sends) when the cron declares one.
          href: (r.verdict === 'degraded' && r.cron.degradedDrillHref) || DRILL,
          // Degraded is self-reported partial failure (non-paging) and a
          // deliberately disabled pg_cron job is a configuration state — both
          // warn. Every other non-ok verdict stays danger.
          severity:
            r.verdict === 'degraded' || (r.verdict === 'missing' && r.scheduled === false)
              ? ('warn' as const)
              : ('danger' as const),
        }))
      // Advisory slow-run items for otherwise-healthy crons (non-ok verdicts
      // already have an item; don't double-list them).
      for (const r of reports) {
        if (r.verdict === 'ok' && r.slow) {
          items.push({
            id: `${r.cron.key}:slow`,
            name: r.cron.label,
            subText: `Last run took ${formatDurationMs(r.lastDurationMs)} — ≥10× its usual duration`,
            href: DRILL,
            severity: 'warn' as const,
          })
        }
      }
      const severity = items.some((i) => i.severity === 'danger')
        ? ('danger' as const)
        : items.length > 0
          ? ('warn' as const)
          : ('ok' as const)
      return { ...base, count: items.length, severity, items }
    } catch {
      return { ...base, count: 0, severity: 'ok', items: [], unavailable: true }
    }
  },
}
