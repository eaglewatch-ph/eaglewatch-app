// Printable A2 form for one SA day. Pattern: app/dashboard/supervisors-portal/daily-reports/[date]/dar/print/route.tsx.
// Gate = gateSaPayrollAdminPage() (admin who can VIEW reports-admin), like the day page. The DMC is read through the caller's
// session (RLS: admin tier); visits, stores and reviewers use the service role AFTER the gate.
import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { DayAreaOpsPdf } from '@/components/reports/sa-payroll/DayAreaOpsPdf'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { loadAssignedStores } from '@/lib/sa-payroll/assigned-stores'
import { gateSaPayrollAdminPage } from '@/lib/sa-payroll/admin-page-gate'
import { loadDayVisits } from '@/lib/sa-payroll/day-data'
import { dateInPeriod, isDateKey, isUuid } from '@/lib/sa-payroll/day-flag-rules'
import { buildDayPrintModel } from '@/lib/sa-payroll/day-print-model'
import { loadReviewerLines } from '@/lib/sa-payroll/day-reviewers'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'

export const runtime = 'nodejs'

const text = (status: number, message: string) => new NextResponse(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })

async function handleGET(_req: Request, { params }: { params: Promise<{ id: string; date: string }> }) {
  const { id, date } = await params
  if (!isUuid(id) || !isDateKey(date)) return text(400, 'Invalid request')
  const access = await gateSaPayrollAdminPage()
  if (!access) return text(403, 'Not authorised')
  if (!hasAdminClient()) return text(503, 'Printing is unavailable right now — try again later.')

  const supabase = (await createClient()) as any   // eslint-disable-line @typescript-eslint/no-explicit-any
  const r = await supabase
    .from('sa_payroll_dmcs')
    .select('id, sa_id, reviewer_id, review_status, employees(full_name), payroll_periods(start_date, end_date)')
    .eq('id', id)
    .maybeSingle()
  if (readFailed(r)) {
    console.error('[sa-payroll] day print: DMC read failed', { recordId: id, code: r.error?.code, status: r.status })
    return text(500, "Couldn't load this DMC — try again.")
  }
  const dmc = r.data
  if (!dmc || !dmc.payroll_periods || !dateInPeriod(date, dmc.payroll_periods.start_date, dmc.payroll_periods.end_date)) return text(404, 'Not found')

  const admin = createAdminClient()
  const [visits, stores, reviewerLines] = await Promise.all([
    // The DMC's FULL period, exactly as the day page, the tick fingerprint and the approve gate load it, then pick the day: a legacy SP row
    // (visit_date null) is dated by submitted_at minus its duration and can sit in a fetch window far past its own day, so a one-day window would drop it.
    loadDayVisits(admin, { saId: dmc.sa_id, periodStart: dmc.payroll_periods.start_date, periodEnd: dmc.payroll_periods.end_date }),
    loadAssignedStores(admin, dmc.sa_id, date),
    loadReviewerLines(admin, id, { approverId: dmc.review_status === 'approved' ? (dmc.reviewer_id ?? null) : null }),
  ])
  // A form that looks complete but is missing rows is worse than an error page.
  if (!visits.ok || !stores.ok) {
    console.error('[sa-payroll] day print: visits or assigned stores read failed', { recordId: id, saId: dmc.sa_id })
    return text(502, "Couldn't load this day's visits or assigned stores — try again.")
  }

  const reviewers = reviewerLines.ok
    ? (reviewerLines.byDate.get(date) ?? []).map((l) => ({ name: l.name, time: formatPhtDateTime(l.at, 'medium') }))
    : null
  const saName = (dmc.employees?.full_name as string | undefined) ?? 'Security Assistant'
  const model = buildDayPrintModel({ saName, workDate: date, stores: stores.stores, visits: visits.byDay.get(date) ?? [], reviewers })
  const buffer = await renderToBuffer(<DayAreaOpsPdf data={model} />)
  const filename = `A2-${saName.replace(/[^a-z0-9]+/gi, '-')}-${date}.pdf`
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${filename}"`, 'Cache-Control': 'private, no-store' },
  })
}

/** PDF routes open in a new tab via a plain <a>: catch everything except Next control flow (the gate's redirect) and show the friendly page. */
// authz-ok: gated by gateSaPayrollAdminPage() (admin who can view reports-admin) before anything is read.
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/reports/admin/sa-payroll/[id]/day/[date]/print', err)
  }
}
