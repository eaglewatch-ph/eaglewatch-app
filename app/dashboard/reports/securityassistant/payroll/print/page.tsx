import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { resolveSaViewer } from '@/lib/sa-payroll/admin-page-gate'
import { buildSAPayrollGrid } from '@/lib/sa-payroll/grid-builder'
import { loadWindowDmc } from '@/lib/sa-payroll/window-dmc'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { loadPrintReviewers, reviewersViewProp } from '@/lib/sa-payroll/day-reviewers'
import PayrollPrintView from './PayrollPrintView'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: 'SA Payroll — Print' }


/**
 * Addressed EITHER by DMC id (`?dmc=`) or by (SA, period) (`?sa=&period=`).
 *
 * The second form exists because a DMC row is no longer created just by opening
 * the payroll page — it is created on the first write. A period an SA has only
 * viewed therefore has no id to print by, but the sheet itself is fully
 * derivable from sound-offs and activities, so it still prints.
 */
type Props = { searchParams: Promise<{ dmc?: string; sa?: string; period?: string }> }

export default async function SAPayrollPrintPage({ searchParams }: Props) {
  await requireSectionViewPage('reports-sa')
  const { dmc, sa, period } = await searchParams
  if (!dmc && !(sa && period)) {
    return <div className="p-6 text-sm text-red-600">Missing DMC ID (or SA + period).</div>
  }

  const supabase = await createClient()
  const viewer = await resolveSaViewer(supabase)
  if (!viewer) redirect('/login')
  // Owner decision 2026-10-01: printing another SA's sheet is admin-only (admin who
  // can VIEW reports-admin). Everyone else may print only their OWN record — checked
  // here in the app; RLS (20261002090000: own or admin) agrees, but is not the gate.
  const mayPrint = (saId: string | null | undefined) =>
    viewer.elevated || (!!saId && saId === viewer.ownEmployeeId)

  const select = 'id, sa_id, payroll_period_id, review_status, reviewer_id, submitted_at, employees(full_name), payroll_periods(period_code, start_date, end_date)'

  // Both lookups are scoped by mayPrint() below — the app check is the boundary;
  // RLS ("sa_dmc: read own or admin") is the backstop.
  let dmcRow: any = null
  // By-window path only: the period row, read once and reused by the no-DMC branch.
  let per: { period_code: string; start_date: string; end_date: string } | null = null
  if (dmc) {
    ;({ data: dmcRow } = await (supabase as any).from('sa_payroll_dmcs').select(select).eq('id', dmc).maybeSingle())
  } else {
    // By WINDOW: the SA's DMC may sit under the twin period id (lib/sa-payroll/window-dmc.ts).
    const { data: perRow, error: perErr } = await (supabase as any).from('payroll_periods').select('period_code, start_date, end_date').eq('id', period).maybeSingle()
    // A failed window lookup is unknown, never "no DMC": a missing period (no error) still falls through.
    if (perErr) return <div className="p-6 text-sm text-red-600">Couldn&apos;t load this DMC — reload to try again.</div>
    per = perRow
    const win = per ? await loadWindowDmc(supabase, { saId: sa!, periodStart: per.start_date, periodEnd: per.end_date }) : null
    // A failed read is unknown, never "no DMC": don't print a Draft / no-overrides sheet.
    if (win && !win.ok) return <div className="p-6 text-sm text-red-600">Couldn&apos;t load this DMC — reload to try again.</div>
    if (win?.ok && win.dmc) {
      const { data, error } = await (supabase as any).from('sa_payroll_dmcs').select(select).eq('id', win.dmc.id).maybeSingle()
      // The window read FOUND a DMC: an error or a missing row now is unknown, never "no DMC".
      if (error || !data) return <div className="p-6 text-sm text-red-600">Couldn&apos;t load this DMC — reload to try again.</div>
      dmcRow = data
    }
  }

  // A DMC that is someone else's reads exactly like a missing one (no existence oracle).
  if (dmcRow && !mayPrint(dmcRow.sa_id)) return <div className="p-6 text-sm text-red-600">DMC not found.</div>

  // No row yet (never written) — print from the period + employee directly.
  if (!dmcRow) {
    if (dmc) return <div className="p-6 text-sm text-red-600">DMC not found.</div>
    if (!mayPrint(sa)) return <div className="p-6 text-sm text-red-600">Not authorised.</div>

    // The period row came from the window lookup above (one payroll_periods read per render).
    const periodRow = per
    if (!periodRow) return <div className="p-6 text-sm text-red-600">Payroll period not found.</div>

    // The name is only needed here: a DMC row already carries it (employees(full_name) in the
    // select above), so the read is not issued at all on that path. It is independent of the grid
    // build, so the two run together. The rejection handler turns a thrown read into no name (the
    // generic label), like { data: null }, so Promise.all never rejects on it.
    const empP: Promise<{ data: { full_name: string | null } | null }> = Promise.resolve(
      (supabase as any).from('employees').select('full_name').eq('id', sa).maybeSingle(),
    ).then(
      (r: { data: { full_name: string | null } | null; error?: { message: string } | null }) => {
        // A returned error degrades to the generic label too, but must not be silent.
        if (r.error) console.error('[sa-payroll print] SA name read failed', { saId: sa, error: r.error })
        return r
      },
      (e: unknown) => {
        console.error('[sa-payroll print] SA name read threw', { saId: sa, error: e })
        return { data: null }
      },
    )
    const [grid, empRes] = await Promise.all([
      buildSAPayrollGrid(supabase as any, {
        saId: sa!,
        startDate: periodRow.start_date,
        endDate: periodRow.end_date,
        // No DMC row means no cell overrides can exist to load.
        dmcId: null,
      }),
      empP,
    ])
    const emp = empRes.data
    return (
      <PayrollPrintView
        grid={grid}
        saName={emp?.full_name ?? 'Security Assistant'}
        periodCode={periodRow.period_code}
        startDate={periodRow.start_date}
        endDate={periodRow.end_date}
        reviewStatus="pending"
        submittedAt={null}
      />
    )
  }

  const grid = await buildSAPayrollGrid(supabase as any, {
    saId:      dmcRow.sa_id,
    startDate: dmcRow.payroll_periods.start_date,
    endDate:   dmcRow.payroll_periods.end_date,
    dmcId:     dmcRow.id,
  })

  // "Reviewed by" per day: admin viewers only (viewer.elevated); everyone else gets no row and the reviews are never read.
  const reviewers = await loadPrintReviewers({
    elevated: viewer.elevated,
    admin: viewer.elevated && hasAdminClient() ? createAdminClient() : null,
    dmcId: dmcRow.id,
    approverId: dmcRow.review_status === 'approved' ? (dmcRow.reviewer_id ?? null) : null,
  })

  return (
    <PayrollPrintView
      reviewers={reviewersViewProp(reviewers)}
      grid={grid}
      saName={dmcRow.employees?.full_name ?? 'Security Assistant'}
      periodCode={dmcRow.payroll_periods.period_code}
      startDate={dmcRow.payroll_periods.start_date}
      endDate={dmcRow.payroll_periods.end_date}
      reviewStatus={dmcRow.review_status ?? 'pending'}
      submittedAt={dmcRow.submitted_at ?? null}
    />
  )
}
