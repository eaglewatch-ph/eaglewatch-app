// The 06:30 PHT run, and again at 08:30: the weekly getting-started notices, then the summary. A failed summary read throws before
// anything is replaced; the second run builds the summary only if none was delivered this morning.
import 'server-only'
import { supervisorDailySummary } from '@/lib/cron-health/registry'
import { phtLocalToIso, todayPHT } from '@/lib/datetime/pht'
import { getNotificationMetaStrict } from '@/lib/notifications/registry'
import { buildSummaries, type SummaryRow } from './build'
import { loadSummaryState, type SummaryState } from './load'
import { runGettingStarted } from './getting-started'
import { DAILY_SUMMARY_KIND, summaryIsOn } from './sections'

export type SummaryDeps = {
  today: string
  summaryEnabled: () => Promise<boolean>
  /** When the last ok or degraded run finished; null = no record. */
  lastSuccess: () => Promise<string | null>
  load: (lastSuccess: string | null) => Promise<SummaryState>
  replace: (date: string, rows: SummaryRow[]) => Promise<void>
  gettingStarted: () => Promise<{ sent: number; failed: number }>
}

export async function runSupervisorSummaryWithDeps(deps: SummaryDeps) {
  let gettingStarted = { sent: 0, failed: 0 }
  try {
    gettingStarted = await deps.gettingStarted()
  } catch (e) {
    gettingStarted.failed = 1
    console.error('[supervisor-daily-summary] getting-started step failed', e)
  }
  // Read once: it decides whether this morning's summary already went out and where the missed-round window starts.
  let lastSuccess: string | null = null
  try {
    lastSuccess = await deps.lastSuccess()
  } catch (e) {
    // Unknown = not delivered: this read must never stop the first run, and the RPC skips anyone who has read today's.
    console.error('[supervisor-daily-summary] last success read failed', e)
  }
  // Since 06:30 today (an earlier success was a manual night run). Rebuilding would replace unread rows and notify twice.
  const delivered = Date.parse(lastSuccess ?? '') >= Date.parse(phtLocalToIso(`${deps.today}T06:30`)!)
  let recipients = 0
  if (!delivered && await deps.summaryEnabled()) {
    const state = await deps.load(lastSuccess)
    const rows = buildSummaries(state.recipients, state.counts, state.siteNames, deps.today)
    await deps.replace(deps.today, rows)
    recipients = rows.length
  }
  return {
    recipients,
    getting_started_sent: gettingStarted.sent,
    // A run that did nothing stays out of the duration baseline.
    ...(delivered && gettingStarted.sent === 0 && gettingStarted.failed === 0 ? { skipped: true } : {}),
    ...(gettingStarted.failed > 0 ? { degraded: true, degraded_detail: `getting-started notices failed: ${gettingStarted.failed}` } : {}),
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function runSupervisorSummary(admin: any, now = new Date()) {
  const today = todayPHT()
  return runSupervisorSummaryWithDeps({
    today,
    // Strict: an unreadable registry fails the run. Unseeded (migration not applied) = no summary, the old notices still go out.
    summaryEnabled: async () => summaryIsOn(await getNotificationMetaStrict('supervisor', DAILY_SUMMARY_KIND)),
    lastSuccess: async () => {
      const { data, error } = await admin.from('app_settings').select('value').eq('key', supervisorDailySummary.lastSuccessKey).maybeSingle()
      if (error) throw new Error('last success read failed')
      return (data?.value as string | undefined) ?? null
    },
    load: (lastSuccess) => loadSummaryState(admin, today, now, lastSuccess),
    replace: async (date, rows) => {
      const { error } = await admin.rpc('replace_supervisor_daily_summary', { p_date: date, p_rows: rows })
      if (error) throw new Error('daily summary replace failed')
    },
    gettingStarted: async () => {
      const meta = await getNotificationMetaStrict('supervisor', 'dar.getting_started')
      return meta.route_via_registry && meta.enabled ? runGettingStarted(admin, now) : { sent: 0, failed: 0 }
    },
  })
}
