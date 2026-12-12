// Manual entry for Deployment Statistics (PR3) — the metrics the app cannot
// derive (HR funnel, accessibility A–F, barracks occupancy, and the
// sheet-only splits of AWOL notices / warnings) are hand-entered here as
// source='manual' rows, which the charts merge in automatically. This is the
// page that lets the daily Google Sheet encoding stop.
//
// View access = the section layout's requireAdminSection('deployment');
// writes are separately gated admin-only in ./actions.ts.

import { addDaysPHT } from '@/lib/datetime/pht'
import { loadManualCoverage, loadStats } from '@/lib/deployment-stats/load'
import { manualAllowlist } from '@/lib/deployment-stats/manual'
import { manualFreshness } from '@/lib/deployment-stats/manual-staleness'
import { ManualEntryClient } from './ManualEntryClient'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Manual Entry' }

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ day?: string; metric?: string }>
}) {
  const params = await searchParams
  // saveManualStats gates on requireAdminSectionEdit('deployment'); the Save button and the
  // inputs follow it. deployment/layout.tsx guarantees an admin, so the bare form narrows.
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')
  const today = getRequestTodayPHT()
  // Default to yesterday — the sheet was encoded for the day that ended.
  const fallback = addDaysPHT(today, -1)
  const requested = params.day && DAY_RE.test(params.day) ? params.day : fallback
  const day = requested > today ? today : requested
  const focusMetric =
    params.metric && manualAllowlist().has(params.metric) ? params.metric : null

  // Existing manual rows for the selected day (prefill — saving with the
  // prefilled values intact is a no-op, blanking one deletes it), a 30-day
  // recency strip of which days already have manual rows, and each metric's
  // latest entry (the freshness line + stale summary).
  const [existing, recent, { rows: coverage }] = await Promise.all([
    loadStats({ from: day, to: day, sources: ['manual'] }),
    loadStats({ from: addDaysPHT(today, -30), to: today, sources: ['manual'] }),
    loadManualCoverage(),
  ])

  const recentDays = new Map<string, number>()
  for (const r of recent) recentDays.set(r.day, (recentDays.get(r.day) ?? 0) + 1)

  // loadManualCoverage returns no rows when its read fails; a real database always has rows, so an empty list means
  // "unknown" - show no freshness lines rather than a false "Never filled" on every metric.
  const freshness =
    coverage.length === 0
      ? null
      : manualFreshness(coverage).map((f) => ({
          metricKey: f.metricKey,
          label: f.label,
          latestManualDay: f.latestManualDay,
          everFilled: f.everFilled,
          latestDay: f.latestDay,
          latestSource: f.latestSource,
        }))

  return (
    <ManualEntryClient
      key={day} // remount on day navigation so the prefill state resets
      day={day}
      today={today}
      focusMetric={focusMetric}
      freshness={freshness}
      canEdit={canEdit}
      existing={existing.map((r) => ({ metric_key: r.metric_key, dim: r.dim, value: r.value }))}
      recentDays={Array.from(recentDays.entries())
        .map(([d, count]) => ({ day: d, count }))
        .sort((a, b) => (a.day < b.day ? 1 : -1))}
    />
  )
}
