// app/dashboard/reports/admin/sa-payroll/compliance/page.tsx
//
// SA payroll compliance: did each Security Assistant submit a Weekly
// Accomplishment DMC for each elapsed payroll period?
//
// This is the counterpart to the approval queue, and it exists because the queue
// physically CANNOT answer this question. The queue lists `sa_payroll_dmcs` rows,
// and a row only exists once an SA has interacted with a period — so an SA who
// never opened a period at all contributes no row and looks compliant. Here the
// grid is the SA ROSTER × the SA PERIODS, with DMC rows joined in as evidence, so
// "never opened it" is a first-class `missing` cell.

import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { gateSaPayrollAdminPage } from '@/lib/sa-payroll/admin-page-gate'
import { canEditSection } from '@/lib/admin-rbac/access'
import { canSeeSectionLink } from '@/lib/admin-rbac/require'
import { lastSoundoffDaysBySa, parseComplianceParams, complianceExportParams, COMPLIANCE_WINDOW_OPTIONS } from '@/lib/sa-payroll/compliance-view'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { loadPendingRequests } from '@/lib/sa-payroll/corrections/pending'
import { pendingByCell } from '@/lib/sa-payroll/corrections/pending-cells'
import { OWED_STATUSES } from '@/lib/sa-payroll/obligations'
import { loadComplianceView } from './compliance-load'
import ComplianceMatrix from './ComplianceMatrix'
import SaPayrollTabs from '../SaPayrollTabs'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'SA Payroll Compliance' }

export const dynamic = 'force-dynamic'

type SearchParams = Promise<{ window?: string; gaps?: string; open?: string }>

const NO_ROSTER = 'No Security Assistants are assigned in the detachment masterlist yet.'
const NO_PERIODS = 'No payroll period has finished yet, so there is nothing to be compliant about.'

type TabCounts = { corrections: number | null }

function EmptyState({ message, counts }: { message: string; counts: TabCounts }) {
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
      <ComplianceHeader counts={counts} />
      <p className="rounded-lg border border-gray-200 bg-white px-4 py-8 text-center text-sm text-gray-500">{message}</p>
    </div>
  )
}

export default async function SaPayrollCompliancePage({ searchParams }: { searchParams: SearchParams }) {
  // Admin-only (owner decision 2026-10-01): a non-admin is redirected to their own
  // SA payroll page; an admin without reports-admin view gets the card below.
  const access = await gateSaPayrollAdminPage()
  if (!access) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Payroll Compliance</h1>
        <p className="mt-3 text-sm text-red-600">Not authorised.</p>
      </div>
    )
  }
  const supabase = await createClient()

  // Nudging is a write: admin with reports-admin edit (the server re-checks).
  const canNudge = canEditSection(access, 'reports-admin')
  // The missing-cell glyph links into the SA payroll page (reports-sa): only for a viewer who can open it.
  const canOpenSaPages = canSeeSectionLink(access, 'reports-sa')

  const params = parseComplianceParams(await searchParams)
  const today = getRequestTodayPHT()
  const nowMs = getRequestNow()

  // The SAME load the CSV action runs (loadComplianceView), so the download can never describe a different set.
  // The waiting-correction-requests read runs beside it, once, with the service role AFTER the gate. No service role = a failed read: unknown, never zero.
  const adminDb = hasAdminClient() ? createAdminClient() : null
  const [load, pending] = await Promise.all([
    loadComplianceView(supabase, { params, today, nowMs }),
    adminDb ? loadPendingRequests(adminDb) : Promise.resolve({ ok: false as const }),
  ])
  const counts: TabCounts = { corrections: pending.ok ? pending.items.length : null }
  if (load.status === 'inputs_unavailable') {
    // A failed read is UNKNOWN: say so instead of an empty matrix or "nothing to be compliant about".
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
        <ComplianceHeader counts={counts} />
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Couldn&apos;t load payroll data right now — nothing here can be trusted. Try again in a moment.
        </p>
      </div>
    )
  }
  if (load.status !== 'ok') return <EmptyState message={load.status === 'no_roster' ? NO_ROSTER : NO_PERIODS} counts={counts} />
  const { inputs, backlog, view, lastSoundoff } = load
  const saIds = inputs.roster.map((r) => r.id)
  // Chips on owed (draft / missing) cells only, where a waiting request's target falls in that cell's period.
  const pendingCells = pending.ok
    ? pendingByCell(
        pending.items,
        view.rows.flatMap((r) => r.cells.filter((c) => !c.preData && OWED_STATUSES.includes(c.status)).map((c) => ({ saId: c.saId, periodStart: c.period.start_date, periodEnd: c.period.end_date }))),
      )
    : {}

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
      <ComplianceHeader counts={counts} />
      <ComplianceMatrix
        periods={inputs.periods}
        rows={view.rows}
        saNames={Object.fromEntries(inputs.roster.map((r) => [r.id, r.full_name]))}
        saHasAccount={Object.fromEntries(inputs.roster.map((r) => [r.id, !!r.user_id]))}
        todayPht={today}
        windowSize={params.windowSize}
        windowOptions={[...COMPLIANCE_WINDOW_OPTIONS]}
        gapsOnly={params.gapsOnly}
        openOnly={params.openOnly}
        canNudge={canNudge}
        canOpenSaPages={canOpenSaPages}
        summary={view.summary}
        badges={view.badges}
        pendingByCell={pendingCells}
        pendingUnknown={!pending.ok}
        currentPeriodId={inputs.currentPeriod?.id ?? null}
        scanUnavailable={!backlog.available}
        openSummary={view.openSummary}
        lastSoundoffDays={lastSoundoffDaysBySa(saIds, lastSoundoff, today)}
        exportParams={complianceExportParams(params)}
        exportFilename={`sa-payroll-compliance-${today}.csv`}
      />
    </div>
  )
}

function ComplianceHeader({ counts }: { counts: TabCounts }) {
  return (
    <>
      <SaPayrollTabs active="compliance" counts={counts} />
      <div>
        <h1 className="text-xl font-bold uppercase tracking-wide text-gray-900">SA Payroll Compliance</h1>
        <p className="mt-0.5 text-xs text-gray-500">
          Did every Security Assistant submit a DMC for every finished payroll period? Counted against the SA
          roster, so a period an SA never opened still shows as a gap.
        </p>
      </div>
    </>
  )
}
