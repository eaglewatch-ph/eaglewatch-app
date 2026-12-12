// app/dashboard/admin/reports/post-inspections/page.tsx
//
// PR4: the section index is now the AUDIT surface (spec: "Admin → Reports →
// Post Inspections" IS the compliance page). PR5 adds a Findings worklist.
// Five tabs:
//   ?tab=compliance (default) — tiles, matrix, scorecards, drawer, CSV
//   ?tab=rollup                — PR10 cross-detachment rollup by client
//   ?tab=findings              — inspection_findings worklist + backfill
//   ?tab=detachments           — the PR1 settings list (moved verbatim)
//   ?tab=guide                 — static admin guide (PR-B)
// Layout.tsx already gates the whole subtree (reports-admin ∩ post-inspections).

import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { readSaPeriods, currentSaPeriod } from '@/lib/sa-payroll/periods'
import { fallbackHalfMonth } from '@/lib/post-inspections/compliance'
import { loadComplianceDashboard, loadDetachmentCardSummaries, type DetachmentCardSummary } from '@/lib/post-inspections/load-compliance'
import { loadInspectionConfigsIndex } from '@/lib/post-inspections/load-settings'
import { loadFindings } from '@/lib/post-inspections/load-findings'
import { loadRollup } from '@/lib/post-inspections/load-rollup'
import PayrollPeriodsUnavailable from '@/components/sa-payroll/PayrollPeriodsUnavailable'
import DetachmentsTab from './DetachmentsTab'
import ComplianceClient from './compliance/ComplianceClient'
import FindingsClient from './findings/FindingsClient'
import GuideTab from './guide/GuideTab'
import { RollupClient } from './rollup/RollupClient'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Post Inspections' }


export const dynamic = 'force-dynamic'

export default async function PostInspectionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>
}) {
  const params = await searchParams
  const tab = params.tab === 'detachments' ? 'detachments'
    : params.tab === 'findings' ? 'findings'
    : params.tab === 'guide' ? 'guide'
    : params.tab === 'rollup' ? 'rollup'
    : 'compliance'
  // The static Guide tab uses none of the data below — return before the
  // Promise.all so it costs zero queries (the layout gate still applies).
  if (tab === 'guide') {
    return <PageShell tab={tab}><GuideTab /></PageShell>
  }
  // `readSaPeriods` feeds compliance AND findings (findings needs a date
  // range for the backfill button) and doesn't depend on access/configs —
  // folded into the same Promise.all instead of a serial await after it (was
  // a needless waterfall: ~3 independent reads run one after another instead
  // of concurrently).
  const [access, configs, periodsRead] = await Promise.all([
    getAdminAccess(),
    loadInspectionConfigsIndex(),
    createClient().then((sb) => readSaPeriods(sb)),
  ])
  const canEdit = canEditSection(access, 'post-inspections')
  // A FAILED periods read is unknown, never "no periods": the calendar half-month fallback below is for a SUCCESSFUL
  // read that finds no current period, and must not stand in for a period list that could not be loaded.
  const periodsUnavailable = <PayrollPeriodsUnavailable />
  const periods = periodsRead.ok ? periodsRead.periods : []

  let compliance: React.ReactNode = null
  if (tab === 'compliance') {
    // Detachment: ?det= or first enabled config, else first config.
    const det = configs.find((c) => c.detachment.id === params.det)
      ?? configs.find((c) => c.config.enabled)
      ?? configs[0]
    if (!periodsRead.ok) {
      compliance = periodsUnavailable
    } else if (!det) {
      compliance = (
        <div className="rounded-lg border border-dashed p-8 text-center text-sm text-gray-500">
          No detachment has post inspections configured yet. Set one up in the
          Detachments tab.
        </div>
      )
    } else {
      // Period: ?period=<payroll_periods id> → that row; else the current
      // bi-monthly period; else the calendar half-month fallback.
      const today = getRequestTodayPHT()
      const chosen = periods.find((p) => p.id === params.period) ?? currentSaPeriod(periods, today)
      const range = chosen
        ? { start: chosen.start_date, end: chosen.end_date }
        : fallbackHalfMonth(today)
      const dashboard = await loadComplianceDashboard(det.detachment.id, range.start, range.end)
      compliance = !dashboard ? (
        <div className="rounded-lg border border-dashed p-8 text-center text-sm text-gray-500">
          This detachment could not be loaded — it may have been removed. Pick
          another detachment in the Detachments tab.
        </div>
      ) : (
        <ComplianceClient
          dashboard={dashboard}
          configs={configs.map((c) => ({ id: c.detachment.id, name: c.detachment.name, enabled: c.config.enabled }))}
          periods={periods}
          selectedPeriodId={chosen?.id ?? null}
          range={range}
          today={today}
          nowMs={getRequestNow()}
          canEdit={canEdit}
          initialShift={params.shift === 'DS' || params.shift === 'NS' ? params.shift : null}
          initialSupervisor={params.sup ?? null}
          initialSubmissionId={params.submission ?? null}
        />
      )
    }
  }

  let findingsNode: React.ReactNode = null
  if (tab === 'findings' && !periodsRead.ok) {
    findingsNode = periodsUnavailable
  } else if (tab === 'findings') {
    // Detachment: ?det= narrows to one site; omitted = All detachments.
    const det = params.det
      ? (configs.find((c) => c.detachment.id === params.det)?.detachment.id ?? null)
      : null
    // Same period resolution as the compliance branch — the backfill button
    // needs a concrete date range to re-scan.
    const today = getRequestTodayPHT()
    const chosen = periods.find((p) => p.id === params.period) ?? currentSaPeriod(periods, today)
    const range = chosen
      ? { start: chosen.start_date, end: chosen.end_date }
      : fallbackHalfMonth(today)
    const findingsData = await loadFindings({
      detachmentId: det,
      status: (params.fstatus as 'open' | 'reviewed' | 'resolved' | 'all' | undefined) ?? 'open',
      severity: (params.fsev as 'warning' | 'serious' | undefined) ?? null,
      kind: (params.fkind as 'equipment' | 'visitation' | 'turnover' | 'pattern' | 'distance' | 'custom' | undefined) ?? null,
      page: Number(params.fpage) || 1,
      pageSize: params.fps ? Number(params.fps) : undefined,
    })
    findingsNode = (
      <FindingsClient
        page={findingsData}
        configs={configs.map((c) => ({ id: c.detachment.id, name: c.detachment.name }))}
        canEdit={canEdit}
        detachmentId={det}
        period={range}
      />
    )
  }

  let detachmentsNode: React.ReactNode = null
  if (tab === 'detachments') {
    // Same period resolution as the other two tabs — the card chips summarize
    // the current period. The settings list itself needs no period, so a failed periods read only drops the chips
    // (with a note), never the tab.
    const today = getRequestTodayPHT()
    const chosen = periods.find((p) => p.id === params.period) ?? currentSaPeriod(periods, today)
    const range = chosen ? { start: chosen.start_date, end: chosen.end_date } : fallbackHalfMonth(today)
    const eligible = configs.filter((c) => c.config.enabled && c.has_form).map((c) => c.detachment.id)
    const summaries: Record<string, DetachmentCardSummary> = periodsRead.ok && eligible.length > 0
      ? await loadDetachmentCardSummaries(eligible, range.start, range.end, getRequestNow())
      : {}
    detachmentsNode = (
      <>
        {!periodsRead.ok && periodsUnavailable}
        <DetachmentsTab configs={configs} canEdit={canEdit} summaries={summaries} />
      </>
    )
  }

  let rollupNode: React.ReactNode = null
  if (tab === 'rollup' && !periodsRead.ok) {
    rollupNode = periodsUnavailable
  } else if (tab === 'rollup') {
    // Same period resolution as the other tabs.
    const today = getRequestTodayPHT()
    const chosen = periods.find((p) => p.id === params.period) ?? currentSaPeriod(periods, today)
    const range = chosen ? { start: chosen.start_date, end: chosen.end_date } : fallbackHalfMonth(today)
    const rollup = await loadRollup(range.start, range.end, getRequestNow())
    rollupNode = (
      <RollupClient
        clients={rollup.clients}
        onDutyNoRounds={rollup.onDutyNoRounds}
        enabledSiteCount={rollup.enabledSiteCount}
        periodLabel={`${range.start} to ${range.end}`}
      />
    )
  }

  return (
    <PageShell tab={tab}>
      {tab === 'compliance' ? compliance
        : tab === 'findings' ? findingsNode
        : tab === 'rollup' ? rollupNode
        : detachmentsNode}
    </PageShell>
  )
}

// Header + tab nav + page wrapper, shared by the zero-query guide branch and
// the data-backed tabs.
function PageShell({ tab, children }: { tab: string; children: React.ReactNode }) {
  const tabClass = (active: boolean) =>
    `rounded-md px-3 py-1.5 text-sm font-medium ${active
      ? 'bg-gray-900 text-white'
      : 'text-gray-600 hover:bg-gray-100'}`
  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold">Post Inspections</h1>
          <p className="text-sm text-muted-foreground">
            Supervisor round compliance, from each day&apos;s DAR.
          </p>
        </div>
        <nav className="flex gap-1 rounded-lg border p-1" aria-label="Post inspections tabs">
          <Link href="/dashboard/admin/reports/post-inspections" className={cn(tabClass(tab === 'compliance'), 'inline-flex items-center', TAP_MD)}>
            Compliance
          </Link>
          <Link href="/dashboard/admin/reports/post-inspections?tab=rollup" className={cn(tabClass(tab === 'rollup'), 'inline-flex items-center', TAP_MD)}>
            By client
          </Link>
          <Link href="/dashboard/admin/reports/post-inspections?tab=findings" className={cn(tabClass(tab === 'findings'), 'inline-flex items-center', TAP_MD)}>
            Findings
          </Link>
          <Link href="/dashboard/admin/reports/post-inspections?tab=detachments" className={cn(tabClass(tab === 'detachments'), 'inline-flex items-center', TAP_MD)}>
            Detachments
          </Link>
          <Link href="/dashboard/admin/reports/post-inspections?tab=guide" className={cn(tabClass(tab === 'guide'), 'inline-flex items-center', TAP_MD)}>
            Guide
          </Link>
        </nav>
      </div>
      {children}
    </div>
  )
}
