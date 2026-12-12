// app/dashboard/reports/securityassistant/payroll/stats/page.tsx
// SA Payroll Stats — admin roll-up across all SAs + SA self-view,
// computed by the same Duty Ledger engine as the payroll grid (PR 1).
// Server component: batch-loads ledgers for the selected period + up to 5
// prior periods (trends), then hands PLAIN DATA to the client view.

import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { resolveSaViewer } from '@/lib/sa-payroll/admin-page-gate'
import { readSaPeriods } from '@/lib/sa-payroll/periods'
import { resolveRequestedPeriod } from '@/lib/sa-payroll/open-duty-period'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import SaAssignmentsUnavailable from '@/components/sa-payroll/SaAssignmentsUnavailable'
import PayrollPeriodsUnavailable from '@/components/sa-payroll/PayrollPeriodsUnavailable'
import { AccountNotLinkedNotice } from '@/components/reports/AccountNotLinkedNotice'
import { loadSaPayrollLedgersForPeriodChecked } from '@/lib/sa-payroll/ledger-batch'
import { loadWindowDmcsBySa, rollupStatusLabel, STATUS_LOAD_FAILED_NOTE } from '@/lib/sa-payroll/window-dmc'
import { getSaPayrollLedgerSettings, getIdleAnomalyPct } from '@/lib/sa-payroll/settings'
import {
  ledgerToKpis, activityCounts, buildIdleHourHistogram, summaryToTrendPoint,
  maxConsecutiveDutyDays, rollupKpis, unavailableTrendPoint, hoursUnavailableNote, SETTINGS_FALLBACK_NOTE,
} from '@/lib/sa-payroll/stats'
import { getCoverupReviews, summarizeCoverupPay } from '@/lib/sa-payroll/coverup-reviews'
import StatsView from './StatsView'
import type { SaStatsRowData, SaTrendRowData, StatsPeriod } from './types'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: 'SA Payroll — Stats' }


type Props = { searchParams: Promise<{ period?: string; sa?: string }> }

type SARow = { id: string; full_name: string; user_id: string | null }

const TREND_PERIODS = 6
const GRID_BASE = '/dashboard/reports/securityassistant/payroll'
const STATS_BASE = '/dashboard/reports/securityassistant/payroll/stats'

export default async function SAPayrollStatsPage({ searchParams }: Props) {
  await requireSectionViewPage('reports-sa')
  const sp = await searchParams
  const supabase = await createClient()
  const viewer = await resolveSaViewer(supabase)
  if (!viewer) redirect('/login')
  // Roll-up / other SAs: admin who can VIEW reports-admin only (owner decision 2026-10-01).
  const isElevated = viewer.elevated

  // SA roster — same source as the payroll grid page.
  const rosterRes = await (supabase as any)
    .from('detachment_supervisors')
    .select('position, employees!employee_id(id, full_name, user_id, employee_type)')
    .eq('position', 'Security Assistant')
  // A FAILED roster read is unknown: it must not fall through to "No Security Assistant record found" (the account-not-linked
  // notice) or to an empty roster.
  if (readFailed(rosterRes)) {
    return (
      <div className="max-w-4xl p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Payroll Stats</h1>
        <div className="mt-4">
          <SaAssignmentsUnavailable />
        </div>
      </div>
    )
  }
  const assignedRows = rosterRes.data
  const seen = new Set<string>()
  const saList: SARow[] = []
  for (const r of (assignedRows ?? []) as any[]) {
    const e = r.employees
    if (!e || e.employee_type !== 'sa') continue
    if (seen.has(e.id)) continue
    seen.add(e.id)
    saList.push({ id: e.id, full_name: e.full_name, user_id: e.user_id })
  }
  saList.sort((a, b) => a.full_name.localeCompare(b.full_name))

  // Mode + target set. Elevated: roll-up, or detail when ?sa= names a roster
  // SA. Non-elevated: forced to the SA linked to this account (self view).
  let mode: 'rollup' | 'detail' | 'self' = 'rollup'
  let targetSas: SARow[] = saList
  if (isElevated) {
    if (sp.sa) {
      const chosen = saList.find((s) => s.id === sp.sa)
      if (chosen) { mode = 'detail'; targetSas = [chosen] }
    }
  } else {
    // Alias-aware own record (user_id OR linked_user_ids).
    const mine = saList.find((s) => s.id === viewer.ownEmployeeId)
    if (!mine) {
      return (
        <div className="max-w-4xl p-6">
          <h1 className="text-xl font-bold text-gray-900">SA Payroll Stats</h1>
          <div className="mt-4">
            <AccountNotLinkedNotice message="No Security Assistant record found for your account." />
          </div>
        </div>
      )
    }
    mode = 'self'
    targetSas = [mine]
  }

  // Periods through the shared strict reader (paged, bi-monthly only, one row per window, newest first, the SA batch's
  // twin first), so the id this page picks for a window is the id the grid page and every `?period=` link use. A failed
  // read is unknown, never "none configured": say so instead of the empty state.
  const periodsRead = await readSaPeriods(supabase)
  if (!periodsRead.ok) {
    return (
      <div className="max-w-4xl p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Payroll Stats</h1>
        <div className="mt-4">
          <PayrollPeriodsUnavailable />
        </div>
      </div>
    )
  }
  // Plain data to the client view: no batch_number.
  const periods: StatsPeriod[] = periodsRead.periods.map(({ id, period_code, start_date, end_date }) => ({ id, period_code, start_date, end_date }))
  if (periods.length === 0) {
    return (
      <div className="max-w-4xl p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Payroll Stats</h1>
        <p className="text-sm text-gray-600 mt-4">
          No payroll periods configured yet. Ask an admin to add one under{' '}
          {/* tap-ok: inline prose link mid-sentence */}
          <Link href="/dashboard/admin/clients/payroll-periods" className="text-blue-700 hover:underline">
            Admin → Payroll Periods
          </Link>.
        </p>
      </div>
    )
  }
  const today = getRequestTodayPHT()
  const current = periods.find((p) => p.start_date <= today && today <= p.end_date) ?? periods[0]
  // `?period=` may carry the OTHER batch's twin id (old links, reminder emails): the deduped list holds one id per
  // window, so resolve it to its window's canonical row. Unknown -> current; a failed lookup -> say so, never the
  // current period (it would describe the wrong window).
  let period = current
  if (sp.period) {
    const requested = await resolveRequestedPeriod(supabase, sp.period, periodsRead.periods)
    if (requested.status === 'unavailable') {
      return (
        <div className="max-w-4xl p-6">
          <h1 className="text-xl font-bold text-gray-900">SA Payroll Stats</h1>
          <div className="mt-4">
            <PayrollPeriodsUnavailable />
          </div>
        </div>
      )
    }
    if (requested.status === 'found') period = periods.find((p) => p.id === requested.period.id) ?? current
  }

  // Trend window: the selected period + up to 5 older ones (periods is
  // sorted start_date DESC by readSaPeriods, so slicing forward walks back in time).
  const selectedIdx = periods.findIndex((p) => p.id === period.id)
  const trendPeriods = periods.slice(selectedIdx, selectedIdx + TREND_PERIODS)

  // Batch-load every trend period in parallel (settings fetched once). The CHECKED loader says which SAs had a source read
  // fail (their ledger understates hours): those show as unavailable, never as zero, and stay out of the totals.
  const saIds = targetSas.map((s) => s.id)
  const settings = await getSaPayrollLedgerSettings(supabase)
  let idleThresholdUnavailable = false
  const [ledgersByPeriod, dmcWin, idleAnomalyPct] = await Promise.all([
    Promise.all(trendPeriods.map((p) =>
      loadSaPayrollLedgersForPeriodChecked(supabase, {
        saIds, periodStart: p.start_date, periodEnd: p.end_date, settings,
      }).then((r) => ({ period: p, map: r.ledgers, incomplete: new Set(r.incompleteSaIds), settingsFallback: r.settingsFallback })),
    )),
    loadWindowDmcsBySa(supabase, { saIds, periodStart: period.start_date, periodEnd: period.end_date }),
    // Cosmetic amber highlight only: a failed read (it throws now) must not take the page down. 0 = highlight off, never a
    // guessed threshold; logged, and the page's settings-fallback note says the settings could not be loaded.
    getIdleAnomalyPct(supabase).catch((e: unknown) => {
      console.error('[sa-payroll/stats] idle anomaly threshold read failed; highlight off', e)
      idleThresholdUnavailable = true
      return 0
    }),
  ])

  const selected = ledgersByPeriod[0] // trendPeriods[0] === selected period

  // Defaults stand in for the regular/OT/idle thresholds when the settings read failed: every figure below is computed
  // with them, so say so.
  const settingsFallback = idleThresholdUnavailable || ledgersByPeriod.some((l) => l.settingsFallback)

  const allCoverupIds = targetSas.flatMap((s) =>
    selected.incomplete.has(s.id) ? [] : selected.map.get(s.id)?.coverUps.map((c) => c.dtrEntryId) ?? [])
  const reviews = await getCoverupReviews(supabase as any, allCoverupIds)

  // By WINDOW (twin period ids) — lib/sa-payroll/window-dmc.ts. A failed read is
  // unknown, never zero: every SA shows 'unknown' plus a visible warning (the
  // failure itself is logged by the loader).

  const rows: SaStatsRowData[] = targetSas.map((s) => {
    const summary = selected.map.get(s.id)!
    if (selected.incomplete.has(s.id)) {
      // Placeholders only (hoursUnavailable): the view shows "—" and leaves this SA out of totals and charts.
      return {
        saId: s.id,
        name: s.full_name,
        hoursUnavailable: true,
        kpis: rollupKpis([]),
        counts: { spCount: 0, detCount: 0, incidentCount: 0, otherCount: 0, offDutyCount: 0 },
        reviewStatus: rollupStatusLabel(dmcWin, s.id),
        idleGaps: [],
        bins: buildIdleHourHistogram([]),
        streakDays: 0,
        coverupPay: summarizeCoverupPay([], reviews),
      }
    }
    return {
      saId: s.id,
      name: s.full_name,
      hoursUnavailable: false,
      kpis: ledgerToKpis(summary),
      counts: activityCounts(summary),
      reviewStatus: rollupStatusLabel(dmcWin, s.id),
      idleGaps: summary.duties.flatMap((d) =>
        d.idleGaps.map((g) => ({ workDate: d.workDate, startAt: g.startAt, endAt: g.endAt, mins: g.mins })),
      ),
      bins: buildIdleHourHistogram(summary.duties),
      streakDays: maxConsecutiveDutyDays(summary?.duties ?? []),
      coverupPay: summarizeCoverupPay((summary?.coverUps ?? []).map((c) => c.dtrEntryId), reviews),
    }
  })

  const trends: SaTrendRowData[] = targetSas.map((s) => ({
    saId: s.id,
    name: s.full_name,
    // oldest → newest so sparklines read left-to-right in time
    points: [...ledgersByPeriod].reverse().map(({ period: p, map, incomplete }) =>
      incomplete.has(s.id)
        ? unavailableTrendPoint(p.id, p.period_code)
        : { ...summaryToTrendPoint(p.id, p.period_code, map.get(s.id)!), unavailable: false },
    ),
  }))

  const hoursUnavailableCount = rows.filter((r) => r.hoursUnavailable).length

  const pdfHref = isElevated ? `${STATS_BASE}/export-pdf?period=${period.id}` : null

  return (
    <>
    {!dmcWin.ok && (
      <div role="alert" className="mx-6 mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
        {STATUS_LOAD_FAILED_NOTE}
      </div>
    )}
    {hoursUnavailableCount > 0 && (
      <div role="alert" className="mx-6 mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
        {hoursUnavailableNote(hoursUnavailableCount, rows.length)}
      </div>
    )}
    {settingsFallback && (
      <div role="status" className="mx-6 mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        {SETTINGS_FALLBACK_NOTE}
      </div>
    )}
    <StatsView
      mode={mode}
      period={period}
      periods={periods}
      rows={rows}
      trends={trends}
      pdfHref={pdfHref}
      gridHrefBase={GRID_BASE}
      statsHrefBase={STATS_BASE}
      idleAnomalyPct={idleAnomalyPct}
    />
    </>
  )
}
