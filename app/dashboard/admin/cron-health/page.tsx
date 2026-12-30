import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getAdminContext } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import SettingsSectionTabs from '../settings/SettingsSectionTabs'
import { createClient } from '@/lib/supabase/server'
import CronAlertSettings from './CronAlertSettings'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { parseStaleHours, parseFailStreak, parseRetentionDays, ESCALATION_HOURS_KEY, parseEscalationHours } from '@/lib/cron-health/settings'
import { MONITORED_CRONS } from '@/lib/cron-health/registry'
import { readCronHealth } from '@/lib/cron-health/read'
import { describeSchedule } from '@/lib/cron-health/schedule-format'
import { formatDurationMs } from '@/lib/cron-health/duration'
import type { CronVerdict } from '@/lib/cron-health/types'
import type { CronSettingRow } from './CronAlertSettings'
import { canEditSettings } from '@/lib/admin-rbac/access'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { getRequestNow } from '@/lib/datetime/request-now'
import { formatIdleDuration, idleMs, readOpenImportRuns, staleOpenRuns } from '@/lib/deployment-stats/open-import-runs'

export const metadata = { title: 'Cron Health' }


export const dynamic = 'force-dynamic'

type StatusFilter = 'all' | 'failed' | 'succeeded'

function parseStatusFilter(raw: string | undefined): StatusFilter {
  if (raw === 'failed' || raw === 'succeeded') return raw
  return 'all'
}

// One row from public.get_cron_job_runs(p_limit). status is whatever
// pg_cron records — typically 'succeeded' or 'failed', occasionally
// 'starting' / 'running' for in-flight jobs.
type CronRunRow = {
  jobid: number
  jobname: string | null
  status: string | null
  return_message: string | null
  start_time: string | null
  end_time: string | null
  duration_ms: number | null
}

// One unread cron.health_alert admin-inbox row (payload only) — used to
// derive the "Escalated" chip in the Monitored-jobs table.
type OpenAlertRow = { payload: Record<string, unknown> | null }

function fmtDuration(ms: number | null): string {
  if (ms == null || ms < 0) return '—'
  if (ms < 1000) return `${ms} ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(2)} s`
  const m = Math.floor(s / 60)
  return `${m}m ${(s - m * 60).toFixed(0)}s`
}

// pg_cron uses 'succeeded' for happy-path; treat anything else (failed,
// timeout, aborted, ...) as failure for the banner. 'starting' /
// 'running' are in-flight, not failure.
function isFailure(status: string | null): boolean {
  if (!status) return false
  const s = status.toLowerCase()
  if (s === 'succeeded' || s === 'starting' || s === 'running') return false
  return true
}

function statusPill(status: string | null) {
  const s = (status ?? '').toLowerCase()
  let cls = 'bg-gray-100 text-gray-700'
  if (s === 'succeeded') cls = 'bg-emerald-100 text-emerald-800'
  else if (s === 'starting' || s === 'running') cls = 'bg-blue-100 text-blue-800'
  else if (isFailure(status)) cls = 'bg-red-100 text-red-800'
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold uppercase tracking-wider ${cls}`}>
      {status ?? '—'}
    </span>
  )
}

function verdictBadge(v: CronVerdict) {
  const map = {
    ok: ['OK', 'bg-emerald-100 text-emerald-800'],
    degraded: ['Degraded', 'bg-amber-100 text-amber-800'],
    stale: ['Stale', 'bg-amber-100 text-amber-800'],
    failing: ['Failing', 'bg-red-100 text-red-800'],
    missing: ['Missing', 'bg-rose-100 text-rose-800'],
  } as const
  const [label, cls] = map[v]
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold uppercase tracking-wider ${cls}`}>
      {label}
    </span>
  )
}

export default async function CronHealthPage({
  searchParams,
}: {
  searchParams?: Promise<{ status?: string }>
}) {
  let isSuperAdmin = false
  try {
    const ctx = await getAdminContext()
    isSuperAdmin = ctx.isSuperAdmin
  } catch {
    notFound()
  }

  const access = await getAdminAccess()

  const sp = (await searchParams) ?? {}
  const filter = parseStatusFilter(sp.status)

  const supabase = await createClient()
  // Cron-health alert settings (thresholds + master on/off).
  const allSettingKeys = MONITORED_CRONS.flatMap((c) => [c.staleHoursKey, c.failStreakKey, c.enabledKey, c.channelsKey, c.audienceKey, c.snoozeUntilKey, c.lastFiredAtKey])
  const settingKeys = [...allSettingKeys, 'cron.run_details_retention_days', ESCALATION_HOURS_KEY]
  const [settingRows, alertMeta, health, openAlertRows, openImportRuns] = await Promise.all([
    // Chunked: 7 keys × 30+ crons (+2 singleton keys: retention, escalation) —
    // same URL-length rule as read.ts.
    selectInChunks<{ key: string; value: string }>(settingKeys, async (chunk) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (supabase as any).from('app_settings').select('key, value').in('key', chunk)
      // Don't throw here — the settings UI degrades to registry defaults; just
      // make the degrade diagnosable instead of silent.
      if (error) console.warn('[cron-health] settings read failed', { error })
      return { data }
    }),
    getNotificationMeta('admin', 'cron.health_alert'),
    // readCronHealth THROWS on a settings-read error (correct for the watchdog —
    // an empty map must never report the fleet 'ok'). On this page, degrade to
    // an inline banner instead: the raw run-history table below is
    // independently useful and has its own error handling.
    readCronHealth(supabase)
      .then((reports) => ({ reports, healthError: null as string | null }))
      .catch((e) => ({
        reports: [] as Awaited<ReturnType<typeof readCronHealth>>,
        healthError: (e as Error)?.message ?? 'Could not load cron health.',
      })),
    // Escalated-state lookup for the "Last alert" column chip. Unread
    // cron.health_alert rows only; the escalated ones carry payload.escalated_at.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('admin_notifications')
      .select('payload')
      .eq('type', 'cron.health_alert')
      .eq('status', 'unread')
      // Daily reminders are never escalated; left in, they would crowd the escalated rows out of the limit.
      .is('payload->>reminder', null)
      .limit(200)
      .then(({ data }: { data: OpenAlertRow[] | null }) => data ?? [])
      .catch((e: unknown) => {
        // Same degrade philosophy as the settings read above: chip goes
        // blank, page stays up — but leave a diagnosable trail.
        console.warn('[cron-health] escalated-alerts read failed', { error: e })
        return [] as OpenAlertRow[]
      }),
    // [X4] open roster-import runs (admin tier only; [] while the RPC is not deployed yet).
    readOpenImportRuns(supabase),
  ])
  const nowMs = getRequestNow()
  const staleImportRuns = staleOpenRuns(openImportRuns, nowMs)
  const { reports: healthReports, healthError } = health
  const escalatedJobs = new Set<string>(
    openAlertRows
      .filter((r: OpenAlertRow) => r.payload && typeof r.payload.job === 'string' && r.payload.escalated_at)
      .map((r: OpenAlertRow) => r.payload!.job as string),
  )
  const smap = new Map<string, string>(settingRows.map((r) => [r.key, r.value]))
  const cronSettings: CronSettingRow[] = MONITORED_CRONS.map((c) => ({
    key: c.key,
    label: c.label,
    mode: c.mode,
    staleHours: parseStaleHours(smap.get(c.staleHoursKey), c.defaultStaleHours),
    defaultStaleHours: c.defaultStaleHours,
    failStreak: parseFailStreak(smap.get(c.failStreakKey), c.defaultFailStreak),
    enabled: (smap.get(c.enabledKey) ?? 'true') === 'true',
    channels: smap.get(c.channelsKey) ?? '',
    audience: smap.get(c.audienceKey) ?? '',
    snoozedUntil: smap.get(c.snoozeUntilKey) ?? '',
  }))
  const lastFiredByKey = new Map<string, string | null>(
    MONITORED_CRONS.map((c) => [c.key, smap.get(c.lastFiredAtKey) || null]),
  )
  const retentionDays = parseRetentionDays(smap.get('cron.run_details_retention_days'))
  const escalationHours = parseEscalationHours(smap.get(ESCALATION_HOURS_KEY))
  const alertInitial = { crons: cronSettings, masterEnabled: alertMeta.enabled, retentionDays, escalationHours }
  const canEditAlerts = canEditSettings(access)
  // Pull a generous slice so we can filter to failures locally without
  // missing them inside chatty successful runs (high-frequency jobs can
  // fire 200+ times/day on their own).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: rowsRaw, error } = await (supabase as any).rpc('get_cron_job_runs', { p_limit: filter === 'all' ? 50 : 300 })
  const allRows: CronRunRow[] = (rowsRaw ?? []) as CronRunRow[]

  const rows: CronRunRow[] = filter === 'failed'
    ? allRows.filter(r => isFailure(r.status)).slice(0, 100)
    : filter === 'succeeded'
      ? allRows.filter(r => (r.status ?? '').toLowerCase() === 'succeeded').slice(0, 100)
      : allRows

  // Banner if any of the most recent 5 runs failed. Sample size of 5
  // is small enough to dismiss intermittent infrastructure blips but
  // large enough to surface a job that's broken outright.
  const last5 = allRows.slice(0, 5)
  const lastFailure = last5.find((r) => isFailure(r.status))

  const filterLinkClass = (active: boolean) =>
    `px-2.5 py-1 rounded text-xs font-medium transition-colors ${
      active
        ? 'bg-gray-900 text-white'
        : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
    }`

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <div>
        <SettingsSectionTabs isSuperAdmin={isSuperAdmin} isDepartmentManager={!!access?.isDepartmentManager} />
        <p className="text-sm text-gray-500 mt-1">
          Recent pg_cron job runs. Use this to confirm scheduled jobs (e.g. nightly Guard Request materialization) are firing successfully.
        </p>
        <div className="mt-3 flex items-center gap-2" role="group" aria-label="Filter by status">
          <Link href="/dashboard/admin/cron-health"                 className={cn(TAP_MD, 'inline-flex items-center', filterLinkClass(filter === 'all'))}>      All runs</Link>
          <Link href="/dashboard/admin/cron-health?status=failed"    className={cn(TAP_MD, 'inline-flex items-center', filterLinkClass(filter === 'failed'))}>   Failed only</Link>
          <Link href="/dashboard/admin/cron-health?status=succeeded" className={cn(TAP_MD, 'inline-flex items-center', filterLinkClass(filter === 'succeeded'))}>Succeeded only</Link>
        </div>
      </div>

      {/* [X4] An import run that went quiet. The import is an owner-run script (no cron heartbeat), so this notice and the
          dashboard card are the only signal; the run is "stuck" only after more than 6 h idle. */}
      {staleImportRuns.map((run) => (
        <div key={run.run_id ?? run.started_at} role="status" className="bg-amber-50 border border-amber-200 text-amber-900 rounded-lg px-4 py-3 text-sm">
          <div className="font-semibold mb-1">Roster import</div>
          An import run started <PhtDateTime value={run.started_at} preset="medium" /> has been idle for {formatIdleDuration(idleMs(run, nowMs))}.
          If the import finished, ask whoever ran it to mark the run finished; the next import will otherwise close it as stale.
        </div>
      ))}

      {healthError ? (
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-lg px-4 py-3 text-sm">
          Could not load cron health: <code className="font-mono">{healthError}</code>
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
          <div className="px-4 py-3 border-b border-gray-100">
            <h2 className="text-sm font-semibold text-gray-800">Monitored jobs</h2>
            <p className="text-xs text-gray-500 mt-0.5">
              Health verdict for each job the watchdog tracks (checked hourly). Failing beats stale; a job that is unscheduled or has never run shows as Missing. Degraded (amber) = the run completed but self-reported partial failure — it never pages. Duration flags runs ≥10× their usual length.
            </p>
          </div>
          <table className="min-w-[960px] w-full text-sm">
            <thead className="bg-gray-50 border-b border-gray-200">
              <tr>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 w-[220px]">Job</th>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 w-[150px]">Schedule</th>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 w-[100px]">Status</th>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 w-[180px]">Last run</th>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 w-[180px]">Last success</th>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 w-[180px]">Last alert</th>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 w-[110px]">Duration</th>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {healthReports.map((r) => (
                <tr key={r.cron.key} className="align-top hover:bg-gray-50">
                  <td className="px-3 py-2">
                    <div className="text-sm text-gray-800">{r.cron.label}</div>
                    <div className="text-[11px] text-gray-400">{r.cron.mode === 'pg_cron' ? 'pg_cron' : 'Vercel cron'}</div>
                  </td>
                  <td className="px-3 py-2">
                    <div className="text-[11px] font-mono text-gray-600">{r.cron.schedule} <span className="text-gray-400">UTC</span></div>
                    <div className="text-[11px] text-gray-400">{describeSchedule(r.cron.schedule)}</div>
                  </td>
                  <td className="px-3 py-2">{verdictBadge(r.verdict)}</td>
                  <td className="px-3 py-2 text-xs text-gray-700 tabular-nums"><PhtDateTime value={r.lastCronAt} preset="mediumSeconds" /></td>
                  <td className="px-3 py-2 text-xs text-gray-600 tabular-nums"><PhtDateTime value={r.lastSuccessAt} preset="mediumSeconds" /></td>
                  <td className="px-3 py-2 text-xs text-gray-600 tabular-nums">
                    <PhtDateTime value={lastFiredByKey.get(r.cron.key) ?? null} preset="mediumSeconds" />
                    {escalatedJobs.has(r.cron.key) ? (
                      <span className="ml-1 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-rose-100 text-rose-800" title="This job's alert sat unacknowledged past the escalation window — an escalation notice was sent to the owner + department managers">
                        Escalated
                      </span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 text-xs text-gray-600 tabular-nums">
                    {formatDurationMs(r.lastDurationMs)}
                    {r.slow ? (
                      <span className="ml-1 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-800" title="Last run took at least 10× its usual duration">
                        10× slower
                      </span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 text-xs text-gray-700">
                    {r.detail}
                    {r.verdict === 'degraded' && (r.cron.degradedDrillHref || r.cron.degradedGivenUpHref) ? (
                      <span className="ml-1 inline-flex flex-wrap items-center gap-2 align-middle">
                        {r.cron.degradedDrillHref ? (
                          <Link href={r.cron.degradedDrillHref} className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-600 hover:underline whitespace-nowrap')}>
                            View failed sends →
                          </Link>
                        ) : null}
                        {r.cron.degradedGivenUpHref ? (
                          <Link href={r.cron.degradedGivenUpHref} className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-600 hover:underline whitespace-nowrap')}>
                            View given-up emails →
                          </Link>
                        ) : null}
                      </span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <CronAlertSettings initial={alertInitial} canEdit={canEditAlerts} />

      {error ? (
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-lg px-4 py-3 text-sm">
          Could not load cron run details: <code className="font-mono">{error.message ?? String(error)}</code>
        </div>
      ) : null}

      {lastFailure ? (
        <div className="bg-red-50 border border-red-200 text-red-900 rounded-lg px-4 py-3 text-sm">
          <div className="font-semibold mb-1">
            Recent cron failure: {lastFailure.jobname ?? `job ${lastFailure.jobid}`} (<PhtDateTime value={lastFailure.start_time} preset="mediumSeconds" />)
          </div>
          {lastFailure.return_message ? (
            <div className="font-mono text-xs whitespace-pre-wrap break-words">{lastFailure.return_message}</div>
          ) : (
            <div className="text-xs italic">No return message recorded.</div>
          )}
        </div>
      ) : null}

      {rows.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg px-4 py-10 text-center text-sm text-gray-400">
          No cron run history yet. Jobs are scheduled but haven&apos;t fired.
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
          <table className="min-w-[900px] w-full text-sm">
            <thead className="bg-gray-50 border-b border-gray-200">
              <tr>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 w-[180px]">Job</th>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 w-[110px]">Status</th>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 w-[180px]">Started</th>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500 w-[110px]">Duration</th>
                <th className="text-left px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500">Message</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((r, i) => (
                <tr key={`${r.jobid}-${r.start_time}-${i}`} className="align-top hover:bg-gray-50">
                  <td className="px-3 py-2">
                    <div className="text-xs font-mono text-gray-800">{r.jobname ?? `job ${r.jobid}`}</div>
                    <div className="text-[11px] text-gray-400">id {r.jobid}</div>
                  </td>
                  <td className="px-3 py-2">{statusPill(r.status)}</td>
                  <td className="px-3 py-2 text-xs text-gray-700 tabular-nums"><PhtDateTime value={r.start_time} preset="mediumSeconds" /></td>
                  <td className="px-3 py-2 text-xs text-gray-600 tabular-nums">{fmtDuration(r.duration_ms)}</td>
                  <td className="px-3 py-2 text-xs text-gray-700">
                    {r.return_message
                      ? <span className="font-mono text-[11px] break-words" title={r.return_message}>{r.return_message.length > 200 ? `${r.return_message.slice(0, 200)}…` : r.return_message}</span>
                      : <span className="text-gray-300">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="text-[11px] text-gray-400">
        {filter === 'failed'
          ? `Showing the most recent ${rows.length} failed run${rows.length === 1 ? '' : 's'} from cron.job_run_details. Successful runs are hidden by this filter.`
          : filter === 'succeeded'
            ? `Showing the most recent ${rows.length} succeeded run${rows.length === 1 ? '' : 's'} from cron.job_run_details.`
            : 'Showing the most recent 50 runs from cron.job_run_details. Older history is pruned by Supabase.'}
      </p>
    </div>
  )
}
