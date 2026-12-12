import type { AnomalyCtx, AnomalyResult, AnomalyRule } from '../types'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { formatIdleDuration, idleMs, readOpenImportRuns, staleOpenRuns } from '@/lib/deployment-stats/open-import-runs'

// [X4] A roster import run that was started and then went quiet for more than 6 h. The import is an owner-run script,
// so it has no cron heartbeat; this card (matching cron-health) points at the Cron health page, which carries the
// plain-English notice. Admin tier only: the RPC returns no rows to anyone else, and an RPC that does not exist yet
// (the app deploys before the migration) reads as "nothing to report".
const KEY = 'roster-import-open-run'
const LABEL = 'Roster import'
const DRILL = '/dashboard/admin/cron-health'
const CLASSIFICATION = 'operations' as const

export const rosterImportOpenRunRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  // nowMs is REQUIRED (the request instant, getRequestNow()): the 6 h rule must never read a client or wall clock.
  async compute(ctx: AnomalyCtx & { nowMs: number }): Promise<AnomalyResult> {
    const base = { key: KEY, label: LABEL, classification: CLASSIFICATION, drillHref: DRILL }
    const stale = staleOpenRuns(await readOpenImportRuns(ctx.supabase), ctx.nowMs)
    const items = stale.map((r) => ({
      id: r.run_id ?? r.started_at,
      name: 'Roster import run still open',
      subText: `Started ${formatPhtDateTime(r.started_at, 'medium')}; idle for ${formatIdleDuration(idleMs(r, ctx.nowMs))}`,
      href: DRILL,
      severity: 'warn' as const,
    }))
    return { ...base, count: items.length, severity: items.length > 0 ? ('warn' as const) : ('ok' as const), items }
  },
} satisfies AnomalyRule
