// lib/dashboard/actions/critical-alerts.ts
// Tier 1B "Critical Alerts" pill — surfaces the three system-health
// signals that admins should never ignore. Mirrors the pill copy:
//   "No incidents >24h · no cron failures <6h · no blocked actions <24h"
// "Blocked actions" counts audit_log rows whose action contains "blocked":
// actions the app refused (today mostly a sound-off on a guard's day off, plus
// DAR empty-pool refusals). Nothing logs period-lock refusals.
'use server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'

export type CriticalAlertSignal = {
  key: 'stale-incidents' | 'cron-failures' | 'blocked-actions'
  label: string
  count: number
  href: string
  hint: string                 // one-line context for the popover
}

export type CriticalAlertsSummary = {
  signals: CriticalAlertSignal[]
  totalCount: number
  state: 'green' | 'amber' | 'red'
}

type CronRunRow = {
  status: string | null
  start_time: string | null
}

function isCronFailure(status: string | null): boolean {
  if (!status) return false
  const s = status.toLowerCase()
  if (s === 'succeeded' || s === 'starting' || s === 'running') return false
  return true
}

// Admin-client count of audit rows whose action looks like a refused action. The
// caller must already have passed requireAdmin(). Never throws: the pill
// degrades to 0 instead (see the warning at the call site).
async function readBlockedActions(cutoff24h: string): Promise<{ count: number | null; error: unknown }> {
  if (!hasAdminClient()) return { count: null, error: new Error('admin client unavailable') }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return await (createAdminClient() as any).from('audit_log')
    .select('id', { count: 'exact', head: true })
    .ilike('action', '%blocked%')
    .gte('created_at', cutoff24h)
}

export async function getCriticalAlertsSummary(): Promise<CriticalAlertsSummary> {
  await requireAdmin()
  const supabase = await createClient()

  const cutoff24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

  // Run the three queries in parallel — none is expensive.
  const [staleIncidentsResult, cronResult, lockResult] = await Promise.all([
    // 1) Active critical incidents older than 24h — SA filed, no one
    //    closed it, and a day has passed. Definition matches the pill
    //    copy literally.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('sa_critical_incidents')
      .select('id', { count: 'exact', head: true })
      .eq('is_resolved', false)
      .lt('created_at', cutoff24h)
      .is('deleted_at', null),
    // 2) Cron failures in the last 6h. Pulled from the same RPC the
    //    Cron Health page uses; we filter in JS for failure + recency.
    //    eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).rpc('get_cron_job_runs', { p_limit: 300 }),
    // 3) Blocked actions in the last 24h — actions the app refused and
    //    audit-logged (e.g. a sound-off on a guard's day off, or
    //    `dar.empty_pool_blocked`). Matching `%blocked%` keeps the signal
    //    forward-compatible if more block-action keys are added later.
    //    Read through the admin client (requireAdmin-gated above): the
    //    session client is refused every audit_log SELECT since migration
    //    20261224100400_audit_impersonation_deny_all.
    readBlockedActions(cutoff24h),
  ])

  if (staleIncidentsResult.error) throw new Error(`Critical alerts — stale incidents failed: ${staleIncidentsResult.error.message}`)
  if (cronResult.error)           throw new Error(`Critical alerts — cron fetch failed: ${cronResult.error.message}`)
  // Degrade to 0 rather than failing the whole pill when the admin read is
  // unavailable (no service-role key, or the query failed) — admins still see
  // blocked actions on the Audit Log page.
  if (lockResult.error) {
    console.warn('[critical-alerts] blocked-actions count unavailable')
  }

  const staleIncidents = (staleIncidentsResult.count as number | null) ?? 0
  const blockedActions = lockResult.error
    ? 0
    : ((lockResult.count as number | null) ?? 0)

  const sixHoursMs = 6 * 60 * 60 * 1000
  const cutoff6hMs = Date.now() - sixHoursMs
  const cronFailures = ((cronResult.data ?? []) as CronRunRow[]).filter(r => {
    if (!isCronFailure(r.status)) return false
    if (!r.start_time) return false
    return new Date(r.start_time).getTime() >= cutoff6hMs
  }).length

  const signals: CriticalAlertSignal[] = [
    {
      key: 'stale-incidents',
      label: 'Stale critical incidents',
      count: staleIncidents,
      href: '/dashboard/reports/securityassistant/critical-incident',
      hint: 'Active incidents the SA filed more than 24 hours ago and nobody has closed.',
    },
    {
      key: 'cron-failures',
      label: 'Cron failures',
      count: cronFailures,
      href: '/dashboard/admin/cron-health?status=failed',
      hint: 'pg_cron runs that did not succeed in the last 6 hours.',
    },
    {
      key: 'blocked-actions',
      label: 'Blocked actions',
      count: blockedActions,
      // The audit log's action filter is a prefix match (`like 'q%'`); the leading % makes it a contains match.
      // hours=24 matches the count's 24 h cutoff, so the page lists the rows the pill counted.
      href: '/dashboard/admin/audit-log?q=%25blocked&hours=24',
      hint: 'Actions the app refused in the last 24 hours (for example a sound-off on a guard\'s day off, or a DAR for a store with no posts).',
    },
  ]

  const totalCount = signals.reduce((sum, s) => sum + s.count, 0)
  const state: CriticalAlertsSummary['state'] =
    totalCount === 0 ? 'green'
      : (staleIncidents > 0 || cronFailures > 0) ? 'red'
      : 'amber'

  return { signals, totalCount, state }
}
