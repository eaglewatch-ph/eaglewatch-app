// The 06:30 PHT run: the weekly getting-started notices, then the summary. A failed summary read throws before anything is replaced.
import 'server-only'
import { todayPHT } from '@/lib/datetime/pht'
import { getNotificationMetaStrict } from '@/lib/notifications/registry'
import { buildSummaries, type SummaryRow } from './build'
import { loadSummaryState, type SummaryState } from './load'
import { runGettingStarted } from './getting-started'
import { DAILY_SUMMARY_KIND } from './sections'

export type SummaryDeps = {
  today: string
  summaryEnabled: () => Promise<boolean>
  load: () => Promise<SummaryState>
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
  let recipients = 0
  if (await deps.summaryEnabled()) {
    const state = await deps.load()
    const rows = buildSummaries(state.recipients, state.counts, state.siteNames)
    await deps.replace(deps.today, rows)
    recipients = rows.length
  }
  return {
    recipients,
    getting_started_sent: gettingStarted.sent,
    ...(gettingStarted.failed > 0 ? { degraded: true, degraded_detail: `getting-started notices failed: ${gettingStarted.failed}` } : {}),
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function runSupervisorSummary(admin: any, now = new Date()) {
  const today = todayPHT()
  return runSupervisorSummaryWithDeps({
    today,
    // Strict: an unreadable registry fails the run. Unseeded (migration not applied) = no summary, the old notices still go out.
    summaryEnabled: async () => {
      const meta = await getNotificationMetaStrict('supervisor', DAILY_SUMMARY_KIND)
      return meta.enabled && meta.route_via_registry
    },
    load: () => loadSummaryState(admin, today, now),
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
