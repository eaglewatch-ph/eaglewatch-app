// app/dashboard/reports/admin/sa-payroll/open-duties/page.tsx
//
// SA Payroll "Open duties": the sound-offs that block a payroll period — a Start with no End within 24h, an End
// with no Start. Admin-only. The data comes from loadOpenDutyView (one scan; also behind the export), and only
// PLAIN DATA crosses into the client component.
//
// Honest states: a failed read is "can't load" (never "No open duties"); an unreadable scan is a banner with no
// rows; an unknown or out-of-reach ?period= says so instead of silently showing everything.

import Link from 'next/link'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { createClient } from '@/lib/supabase/server'
import { gateSaPayrollAdminPage } from '@/lib/sa-payroll/admin-page-gate'
import { canEditSection } from '@/lib/admin-rbac/access'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { loadPendingRequests } from '@/lib/sa-payroll/corrections/pending'
import { pendingBySoundoff } from '@/lib/sa-payroll/corrections/request-state'
import { loadCorrectionControls } from '@/lib/sa-payroll/corrections/controls'
import { canSeeSectionLink } from '@/lib/admin-rbac/require'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { parseOpenDutyFilter, openDutyFilterParams } from '@/lib/sa-payroll/open-duty-filter'
import SaPayrollTabs from '../SaPayrollTabs'
import { loadOpenDutyView } from './open-duty-view'
import OpenDutiesClient from './OpenDutiesClient'
import { saPayrollHref } from '@/lib/sa-payroll/hrefs'

export const metadata = { title: 'SA Payroll Open Duties' }

export const dynamic = 'force-dynamic'

type SearchParams = Promise<Record<string, string | undefined>>

const BASE = '/dashboard/reports/admin/sa-payroll/open-duties'

type TabCounts = { corrections: number | null }

function Header({ counts }: { counts: TabCounts }) {
  return (
    <>
      <SaPayrollTabs active="open-duties" counts={counts} />
      <div>
        <h1 className="text-xl font-bold uppercase tracking-wide text-gray-900">SA Payroll Open Duties</h1>
        <p className="mt-0.5 text-xs text-gray-500">
          Sound-offs that stop a Security Assistant&apos;s payroll period from being worked out: a Start with no End
          within 24 hours, or an End with no Start. Fix the sound-off, then the DMC can be submitted.
        </p>
      </div>
    </>
  )
}

export default async function SaPayrollOpenDutiesPage({ searchParams }: { searchParams: SearchParams }) {
  const access = await gateSaPayrollAdminPage()
  if (!access) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Payroll Open Duties</h1>
        <p className="mt-3 text-sm text-red-600">Not authorised.</p>
      </div>
    )
  }
  const supabase = await createClient()
  const sp = await searchParams
  const filter = parseOpenDutyFilter(sp)
  const today = getRequestTodayPHT()
  const nowMs = getRequestNow()

  // The waiting-correction-requests read runs beside the view, once, with the service role AFTER the gate. No service role = a failed read: unknown, never zero.
  const adminDb = hasAdminClient() ? createAdminClient() : null
  const [view, pending] = await Promise.all([
    loadOpenDutyView(supabase, { filter, today, nowMs }),
    adminDb ? loadPendingRequests(adminDb) : Promise.resolve({ ok: false as const }),
  ])
  const counts: TabCounts = { corrections: pending.ok ? pending.items.length : null }

  if (view.status === 'inputs_unavailable') {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
        <Header counts={counts} />
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Couldn&apos;t load payroll data right now — nothing here can be trusted. Try again in a moment.
        </p>
      </div>
    )
  }
  if (view.status === 'no_roster' || view.status === 'no_periods') {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
        <Header counts={counts} />
        <p className="rounded-lg border border-gray-200 bg-white px-4 py-8 text-center text-sm text-gray-500">
          {view.status === 'no_roster'
            ? 'No Security Assistants are assigned in the detachment masterlist yet.'
            : 'No payroll period has finished yet, so there is nothing to be compliant about.'}
        </p>
      </div>
    )
  }
  if (view.status === 'period_not_scanned') {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
        <Header counts={counts} />
        <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          That period is older than the 24 finished periods this tab scans (or hasn&apos;t started) — open the SA&apos;s
          payroll page to review it.
        </p>
        {filter.saId && filter.periodId && canSeeSectionLink(access, 'reports-sa') && (
          <Link
            href={saPayrollHref('payroll', { sa: filter.saId, period: filter.periodId })}
            className={cn('inline-flex items-center text-sm text-blue-700 underline', TAP_MD)}
          >
            Open this SA&apos;s payroll
          </Link>
        )}
        <Link href={BASE} className={cn('inline-flex items-center text-sm text-blue-700 underline', TAP_MD)}>Clear filters</Link>
      </div>
    )
  }

  const { inputs, backlog, rows, effectiveWindow, notice, canonicalPeriodId, remindableSaIds } = view
  const periodsForFilter = [...(inputs.currentPeriod ? [inputs.currentPeriod] : []), ...inputs.periods]
    .map((p) => ({ id: p.id, code: p.period_code, start: p.start_date, end: p.end_date }))
  const canonicalCode = periodsForFilter.find((p) => p.id === canonicalPeriodId)?.code ?? null
  const controlsVisible = await loadCorrectionControls(access, [...new Set(rows.map((r) => r.saId))])
  const saNames = Object.fromEntries(inputs.roster.map((r) => [r.id, r.full_name]))
  // "On duty now" is neutral and never counted; it follows the SA / period filters so the panel matches the table.
  const onDutyNow = backlog.onDutyNow
    .filter((o) => (!filter.saId || o.saId === filter.saId) && (!canonicalCode || o.periodCode === canonicalCode))
    .map((o) => ({ ...o, saName: saNames[o.saId] ?? 'Security Assistant' }))

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
      <Header counts={counts} />
      <OpenDutiesClient
        rows={rows}
        saOptions={inputs.roster.map((r) => ({ id: r.id, name: r.full_name }))}
        periodsForFilter={periodsForFilter}
        filter={{ saId: filter.saId, periodId: canonicalPeriodId, kind: filter.kind, window: effectiveWindow }}
        notice={notice}
        scanUnavailable={!backlog.available}
        onDutyNow={onDutyNow}
        nowMs={nowMs}
        canNudge={canEditSection(access, 'reports-admin')}
        canOpenSaPages={canSeeSectionLink(access, 'reports-sa')}
        remindableSaIds={remindableSaIds}
        controlsVisible={controlsVisible}
        pendingBySoundoff={pending.ok ? Object.fromEntries(Object.entries(pendingBySoundoff(pending.items)).map(([id, p]) => [id, { id: p.id, requestedAt: p.requestedAt }])) : {}}
        pendingUnknown={!pending.ok}
        exportParams={openDutyFilterParams(filter)}
        exportFilename={`sa-open-duties-${today}.csv`}
      />
    </div>
  )
}
