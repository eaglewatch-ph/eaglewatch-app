import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { resolveSaViewer } from '@/lib/sa-payroll/admin-page-gate'
import { canEditSection } from '@/lib/admin-rbac/access'
import SaAssignmentsUnavailable from '@/components/sa-payroll/SaAssignmentsUnavailable'
import PayrollPeriodsUnavailable from '@/components/sa-payroll/PayrollPeriodsUnavailable'
import { AccountNotLinkedNotice } from '@/components/reports/AccountNotLinkedNotice'
import { buildSAPayrollGrid } from '@/lib/sa-payroll/grid-builder'
import { getCoverupReviews } from '@/lib/sa-payroll/coverup-reviews'
import { loadOpenFlagsForDmc, type DayFlagRow } from '@/lib/sa-payroll/day-flags-read'
import DayFlagNotes from '@/components/sa-payroll/DayFlagNotes'
import { readSaPeriods } from '@/lib/sa-payroll/periods'
import { resolveRequestedPeriod } from '@/lib/sa-payroll/open-duty-period'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { readFirstSoundoffDates } from '@/lib/sa-payroll/roster'
import { computeObligations, owedBySa, type DmcEvidence, type ObligationCell } from '@/lib/sa-payroll/obligations'
import { fmtDate } from '@/lib/movements/format'
import PayrollGrid from './PayrollGrid'
import OpenDutyCallout from './OpenDutyCallout'
import { RequestStatesProvider } from '@/components/reports/sa-payroll/RequestCorrection'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { loadMyRequestRows, loadMyRequestsWindow } from '@/lib/sa-payroll/corrections/pending'
import { MY_REQUESTS_DAYS, requestStatesBySoundoff } from '@/lib/sa-payroll/corrections/request-state'
import MyRequests from '@/components/reports/sa-payroll/MyRequests'
import SummaryStrip from './SummaryStrip'
import PickerBar from './PickerBar'
import WithdrawButton from './WithdrawButton'
import { isDmcLocked } from '@/lib/sa-payroll/dmc-lock'
import { loadWindowDmc } from '@/lib/sa-payroll/window-dmc'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { submitOpensOn } from '@/lib/sa-payroll/submit-outcome'
import { isSubmittedEarly } from '@/lib/sa-payroll/queue'
import { phtDateOf } from '@/lib/datetime/pht'
import OnDutyNowPill from '@/components/sa-payroll/OnDutyNowPill'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: 'SA Payroll' }


type Props = { searchParams: Promise<{ period?: string; sa?: string }> }

type PayrollPeriod = { id: string; period_code: string; start_date: string; end_date: string }
type SARow = { id: string; full_name: string; user_id: string | null }

export default async function SAPayrollPage({ searchParams }: Props) {
  await requireSectionViewPage('reports-sa')
  const sp = await searchParams
  const supabase = await createClient()
  const viewer = await resolveSaViewer(supabase)
  if (!viewer) redirect('/login')
  // Owner decision 2026-10-01: only an admin who can VIEW reports-admin may look
  // at another SA's sheet. Everyone else is forced to their own record.
  const isElevated = viewer.elevated

  // Load SA options: only SAs actually assigned as a "Security Assistant"
  // in the detachment masterlist.
  const rosterRes = await (supabase as any)
    .from('detachment_supervisors')
    .select('position, employees!employee_id(id, full_name, user_id, employee_type)')
    .eq('position', 'Security Assistant')
  // A FAILED roster read is unknown: it must not fall through to "No Security Assistant record found" (the account-not-linked
  // notice) or to an empty roster.
  if (readFailed(rosterRes)) {
    return (
      <div className="max-w-4xl p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Payroll</h1>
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

  let targetSaId: string | null = null
  if (isElevated && sp.sa) {
    targetSaId = sp.sa
  } else {
    // Alias-aware own record (user_id OR linked_user_ids). Never saList[0] for a
    // non-elevated user.
    const mine = saList.find((s) => s.id === viewer.ownEmployeeId)
    if (mine) targetSaId = mine.id
    else if (isElevated && saList[0]) targetSaId = saList[0].id
  }
  if (!targetSaId) {
    return (
      <div className="max-w-4xl p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Payroll</h1>
        <div className="mt-4">
          <AccountNotLinkedNotice message="No Security Assistant record found for your account." />
        </div>
      </div>
    )
  }

  // Periods — only true bi-monthly cutoffs (start on 1st or 16th), deduped
  // across the batch twins. Uses the shared reader rather than an inline copy so
  // this page and the admin side agree on WHICH twin id represents a window: the
  // unsubmitted-DMC reminder emails a `?period=<id>` deep link, and a page that
  // deduped to the other twin would silently fall back to the current period
  // instead of opening the one the reminder named.
  //
  // A FAILED read is unknown, never "none configured": the empty state below tells the SA to ask an admin to add
  // periods and hides their sheet, which is wrong when the periods exist and the read merely failed.
  const periodsRead = await readSaPeriods(supabase)
  if (!periodsRead.ok) {
    return (
      <div className="max-w-4xl p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Payroll</h1>
        <div className="mt-4">
          <PayrollPeriodsUnavailable />
        </div>
      </div>
    )
  }
  const periods: PayrollPeriod[] = periodsRead.periods
  if (periods.length === 0) {
    return (
      <div className="max-w-4xl p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Payroll</h1>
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
          <h1 className="text-xl font-bold text-gray-900">SA Payroll</h1>
          <div className="mt-4">
            <PayrollPeriodsUnavailable />
          </div>
        </div>
      )
    }
    if (requested.status === 'found') period = periods.find((p) => p.id === requested.period.id) ?? current
  }

  // Read the DMC row for (sa, period) if one exists — deliberately NO insert.
  //
  // Rendering this page used to CREATE the row, so merely opening a period left
  // a `pending` DMC with 0.00 totals behind. That is what filled the admin
  // approval queue with 74 drafts out of 75 rows: records of someone glancing at
  // a period, indistinguishable from real unsubmitted work. The row is now
  // created by the first actual write (a cell override, or Submit) via
  // ensureSaPayrollDmc, which PayrollGrid calls.
  //
  // Resolved by WINDOW (any twin period id) — see lib/sa-payroll/window-dmc.ts. A
  // failed read is unknown: lock the grid and say so rather than show a fake "Draft".
  const windowDmc = await loadWindowDmc(supabase, { saId: targetSaId, periodStart: period.start_date, periodEnd: period.end_date })
  const existing = windowDmc.ok ? windowDmc.dmc : null
  const dmcReadFailed = !windowDmc.ok

  const dmcId: string | null = existing?.id ?? null
  const reviewStatus: string = existing?.review_status ?? 'pending'
  const submittedAt: string | null = existing?.submitted_at ?? null
  const reviewerNotes: string | null = existing?.reviewer_notes ?? null

  // Build grid
  const grid = await buildSAPayrollGrid(supabase as any, {
    saId: targetSaId,
    startDate: period.start_date,
    endDate: period.end_date,
    dmcId,
    nowMs: getRequestNow(),
  })

  // What the CLIENT picker gets is serialised into the RSC payload for every
  // viewer even when the picker is hidden: elevated users get id + name only (never
  // the auth user_id); everyone else gets just their own entry.
  const pickerList = saList
    .filter((s) => isElevated || s.id === targetSaId)
    .map((s) => ({ id: s.id, full_name: s.full_name }))

  const saName = saList.find((s) => s.id === targetSaId)?.full_name ?? 'Security Assistant'

  // One rule shared with saveCellOverride, which refuses the same states server-side.
  const isLocked = dmcReadFailed || isDmcLocked({ review_status: reviewStatus, submitted_at: submittedAt })
  // The SA may withdraw their OWN pending submission (admins use send back).
  const canWithdraw = !!dmcId && reviewStatus === 'pending' && !!submittedAt && targetSaId === viewer.ownEmployeeId
  // Same PHT rule as the admin queue's "Submitted early" flag; an unreadable DMC shows nothing.
  const submittedEarly = !dmcReadFailed && isSubmittedEarly({ submitted_at: submittedAt, period_end: period.end_date })
  // Mirrors setCoverupReview: admin + reports-admin edit, never on their own record.
  const canReviewCoverups = isElevated && canEditSection(viewer.access, 'reports-admin') && targetSaId !== viewer.ownEmployeeId
  const coverupReviews = await getCoverupReviews(
    supabase as any,
    grid.ledger.coverUps.map((c) => c.dtrEntryId),
  )

  // Open admin day flags, read through the VIEWER's session client: RLS admits the DMC's own SA (primary or linked login) and the admin tier.
  const dayFlagsRes = dmcId ? await loadOpenFlagsForDmc(supabase, dmcId) : { ok: true as const, flags: [] as DayFlagRow[] }
  const dayFlags = dayFlagsRes.ok ? Object.fromEntries(dayFlagsRes.flags.map((f) => [f.workDate, f.note])) : {}

  // ── Correction requests ───────────────────────────────────────────────────
  // What the SA's controls need, all read here on the server and handed to ONE client provider as plain data (no client fetch).
  //  - requestStates: waiting / declined requests for this page's open duties. A FAILED read is unknown: requestsKnown=false and the
  //    controls render disabled ("couldn't check"), never "no request".
  //  - canRequest: the SAME ownership predicate the server action enforces (loadOwnEmployeeIds, alias-aware, fail closed), NOT
  //    viewer.ownEmployeeId (null for an ambiguous alias and on a swallowed query error). An admin looking at another SA's page is not
  //    the SA: canRequest=false with ownKnown=true, so they get no Request / Cancel control at all. A locked period takes no requests.
  //  - ownKnown: false when that lookup FAILED (or there is no admin client): we cannot tell whether the viewer is the SA, so the
  //    controls render disabled with a reload hint. A locked period offers nothing to request, so it does not need the answer.
  const nowMs = getRequestNow()
  const dutyIds = grid.ledger.openDuties.map((o) => o.id).filter((x): x is string => !!x)
  // Independent reads, run together. With no open duty there are no requests to read, but the own-record lookup ALWAYS runs: a
  // fresh Submit refusal can name a duty this render did not have (a Start crosses 24h while the page is open), and its control
  // needs canRequest without a reload. A lookup that THROWS is the same as one that failed (unknown, controls disabled), never a 500.
  const loadOwn = async () => {
    if (!hasAdminClient()) return ({ ok: false } as const)
    try {
      return await loadOwnEmployeeIds(createAdminClient(), viewer.userId)
    } catch (error) {
      console.error('[sa-payroll] own-record lookup threw', { error })
      return ({ ok: false } as const)
    }
  }
  const [mine, own, myWindow] = await Promise.all([
    dutyIds.length > 0 ? loadMyRequestRows(supabase, targetSaId, dutyIds) : Promise.resolve({ ok: true, rows: [] } as const),
    loadOwn(),
    loadMyRequestsWindow(supabase, targetSaId, getRequestTodayPHT()),
  ])
  const requestStates = mine.ok ? requestStatesBySoundoff(mine.rows, nowMs) : {}
  const ownKnown = own.ok || isLocked
  const canRequest = own.ok && own.ids.has(targetSaId) && !isLocked

  // ── Owed-periods banner ───────────────────────────────────────────────────
  // The page always opens on the CURRENT period (the right default for logging
  // this cutoff's work), which also means the backlog is invisible unless the
  // SA thinks to walk the period dropdown backwards. Nobody did — so the debt
  // is surfaced here instead: every elapsed period with no submitted DMC, with
  // a one-click jump to the oldest. Same obligation math as the compliance
  // matrix and the weekly reminder (roster × periods, window-matched DMC rows,
  // pre-data periods exempt), so the three surfaces can never disagree.
  const todayPht = getRequestTodayPHT()
  const elapsedPeriods = periods.filter((p) => p.end_date < todayPht)
  let owedCells: ObligationCell[] = []
  // A failed input read (first sound-off, DMC evidence, deadlines) is unknown, never "nothing owed": the banner is
  // replaced by a "couldn't check" note, and the grid below stays usable.
  let owedUnavailable = false
  if (elapsedPeriods.length > 0) {
    const [dmcEvidenceRes, deadlineRes, firstActivityRead] = await Promise.all([
      (supabase as any).from('v_sa_payroll_dmc_rows')
        .select('id, sa_id, period_start, period_end, review_status, submitted_at')
        .eq('sa_id', targetSaId)
        .in('period_start', elapsedPeriods.map((p) => p.start_date)),
      (supabase as any).from('payroll_periods')
        .select('id, dmc_submission_date')
        .in('id', elapsedPeriods.map((p) => p.id)),
      readFirstSoundoffDates(supabase, [targetSaId]),
    ])
    if (!firstActivityRead.ok || readFailed(dmcEvidenceRes) || readFailed(deadlineRes)) {
      owedUnavailable = true
    } else {
      owedCells = owedBySa(
        computeObligations({
          saIds: [targetSaId],
          periods: elapsedPeriods,
          dmcs: (dmcEvidenceRes.data ?? []) as DmcEvidence[],
          deadlines: Object.fromEntries(
            ((deadlineRes.data ?? []) as { id: string; dmc_submission_date: string | null }[])
              .map((r) => [r.id, r.dmc_submission_date ?? null]),
          ),
          firstActivityBySa: firstActivityRead.dates,
          today: todayPht,
        }),
        targetSaId,
      )
    }
  }
  const owedOverdue = owedCells.filter((c) => c.overdue).length
  // Preserve the elevated viewer's explicit SA pick across the deep links.
  const saParam = isElevated && sp.sa ? `&sa=${targetSaId}` : ''

  return (
    <div className="p-4 md:p-6 space-y-4">
      <div className="flex flex-wrap items-start gap-3 justify-between">
        <div>
          <h1 className="text-xl font-bold text-gray-900">SA Payroll — Weekly Accomplishment</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {saName} · {period.period_code} · {period.start_date} → {period.end_date}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {/* Carry the SA into the stats detail view only when an elevated
              user explicitly picked one — an auto-defaulted SA should land
              on the roll-up, not a detail view they never chose. */}
          <Link
            href={`/dashboard/reports/securityassistant/payroll/stats?period=${period.id}${isElevated && sp.sa ? `&sa=${targetSaId}` : ''}`}
            className={cn('inline-flex items-center text-sm border border-gray-300 rounded-lg px-3 py-2 bg-white hover:bg-gray-50 text-gray-700', TAP_ALWAYS)}
          >
            Stats
          </Link>
          {/* Print works before the DMC row exists: with no id it addresses the
              sheet by (sa, period) instead, so an SA can print a period they
              have only viewed. */}
          <Link
            href={
              dmcId
                ? `/dashboard/reports/securityassistant/payroll/print?dmc=${dmcId}`
                : `/dashboard/reports/securityassistant/payroll/print?sa=${targetSaId}&period=${period.id}`
            }
            target="_blank"
            className={cn('inline-flex items-center text-sm border border-gray-300 rounded-lg px-3 py-2 bg-white hover:bg-gray-50 text-gray-700', TAP_ALWAYS)}
          >
            Print
          </Link>
        </div>
      </div>

      <PickerBar
        periods={periods}
        saList={pickerList}
        periodId={period.id}
        saId={targetSaId}
        showSaPicker={isElevated}
      />

      {dmcReadFailed && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          <strong>Couldn&apos;t load this period&apos;s DMC.</strong> Reload the page — editing and Submit are paused until it loads.
        </div>
      )}
      <StatusBanner status={reviewStatus} submittedAt={submittedAt} reviewerNotes={reviewerNotes} submittedEarly={submittedEarly} periodEnd={period.end_date} canWithdraw={canWithdraw} />
      {canWithdraw && dmcId && <WithdrawButton payrollDmcId={dmcId} />}

      {owedUnavailable && (
        <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Couldn&apos;t check your past periods — reload to see what&apos;s owed.
        </div>
      )}

      {owedCells.length > 0 && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <strong>
            {owedCells.length} past {owedCells.length === 1 ? 'period has' : 'periods have'} no
            submitted DMC{owedOverdue > 0 ? ` (${owedOverdue} past the submission date)` : ''}.
          </strong>{' '}
          An unsubmitted period has no computed hours. Outstanding:{' '}
          {owedCells.map((c, i) => (
            <span key={c.period.id}>
              {i > 0 && ', '}
              {c.period.id === period.id ? (
                <span className="font-semibold" title="You are viewing this period now.">
                  {c.period.period_code} (this one)
                </span>
              ) : (
                // tap-ok: inline prose link, mid-sentence in the owed-periods callout
                <Link
                  href={`?period=${c.period.id}${saParam}`}
                  className="font-medium underline hover:text-amber-700"
                  title={`${fmtDate(c.period.start_date)} → ${fmtDate(c.period.end_date)}${c.overdue && c.deadline ? ` — overdue since ${fmtDate(c.deadline)}` : ''}`}
                >
                  {c.period.period_code}
                </Link>
              )}
            </span>
          ))}
          {owedCells[0].period.id !== period.id && (
            <>
              {' — '}
              {/* tap-ok: inline prose link mid-sentence */}
              <Link
                href={`?period=${owedCells[0].period.id}${saParam}`}
                className="font-semibold underline hover:text-amber-700"
              >
                open the oldest →
              </Link>
            </>
          )}
        </div>
      )}

      {/* ONE provider for every request control on the page (callout rows, refusal panel, grid day marker): a request sent from
          one shows in the others. It is keyed on the SA and the period only (a new SA / period is a new page); new server data for
          the same page is adopted by the provider itself, so a revalidating action never remounts the grid. */}
      <RequestStatesProvider
        key={`${targetSaId}:${period.id}`}
        initial={requestStates}
        requestsKnown={mine.ok}
        canRequest={canRequest}
        ownKnown={ownKnown}
        saName={saName}
        nowMs={nowMs}
      >
        {grid.ledger.totals.openDutyCount > 0 && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
            <strong>
              {grid.ledger.totals.openDutyCount} incomplete{' '}
              {grid.ledger.totals.openDutyCount === 1 ? 'duty' : 'duties'}.
            </strong>{' '}
            A Start without a matching End (or an End without a Start) counts 0 hours.
            Fix the sound-offs before submitting — Submit is refused until every duty
            has both a Start and an End.
            <OpenDutyCallout duties={grid.ledger.openDuties.map((o) => ({ id: o.id ?? null, at: o.at, kind: o.kind, workDate: o.workDate }))} />
          </div>
        )}

        {grid.ledger.onDutyNow && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
            <OnDutyNowPill at={grid.ledger.onDutyNow.at} />
            <span>
              You are on duty. File End of Duty when you are done — Submit stays unavailable until then, so these hours are not lost.
            </span>
          </div>
        )}

        <SummaryStrip totals={grid.ledger.totals} />

        <DayFlagNotes known={dayFlagsRes.ok} flags={dayFlagsRes.ok ? dayFlagsRes.flags.map((f) => ({ workDate: f.workDate, note: f.note })) : []} />
        <PayrollGrid
          dayFlags={dayFlags}
          grid={grid}
          payrollDmcId={dmcId}
          saId={targetSaId}
          payrollPeriodId={period.id}
          locked={isLocked}
          coverupReviews={Object.fromEntries(coverupReviews)}
          canReviewCoverups={canReviewCoverups}
          submitOpensOn={submitOpensOn({ periodEnd: period.end_date, today, onBehalf: targetSaId !== viewer.ownEmployeeId })}
          periodStart={period.start_date}
          periodEnd={period.end_date}
        />
      </RequestStatesProvider>
      <MyRequests
        known={myWindow.ok}
        rows={myWindow.ok ? myWindow.rows : []}
        heading={`${own.ok && own.ids.has(targetSaId) ? 'My requests' : 'Correction requests'} (last ${MY_REQUESTS_DAYS} days)`}
      />
    </div>
  )
}

function StatusBanner({
  status,
  submittedAt,
  reviewerNotes,
  submittedEarly,
  periodEnd,
  canWithdraw,
}: {
  status: string
  submittedAt: string | null
  reviewerNotes: string | null
  submittedEarly: boolean
  periodEnd: string
  canWithdraw: boolean
}) {
  // Amber tag, same look and wording as the admin queue's pill. Only on a submitted record that is still standing (pending or approved).
  const earlyTag = submittedEarly && submittedAt && (status === 'pending' || status === 'approved') && (
    <span
      className="ml-2 inline-flex whitespace-nowrap rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800"
      title={`Submitted on ${fmtDate(phtDateOf(submittedAt))}, before this period ended on ${fmtDate(periodEnd)}. Later duties may be missing.`}
    >
      Submitted early
    </span>
  )
  if (status === 'approved') {
    return (
      <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-900">
        <strong>Approved.</strong>
        {earlyTag}
        {earlyTag && <p className="mt-1">Submitted before the period&apos;s last day, so duties logged after it may be missing.</p>}
        {reviewerNotes && <span className="ml-2 text-green-800">Notes: {reviewerNotes}</span>}
      </div>
    )
  }
  if (status === 'denied') {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
        <strong>Denied.</strong>
        {reviewerNotes && <span className="ml-2 text-red-800">Notes: {reviewerNotes}</span>}
      </div>
    )
  }
  if (status === 'pending' && submittedAt) {
    return (
      <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        <strong>Submitted for approval.</strong> Awaiting admin review.
        {earlyTag}
        {earlyTag && (
          <p className="mt-1">
            Submitted before the period&apos;s last day, so later sound-offs in this period are blocked
            {canWithdraw ? ' until you withdraw it.' : ' while it is pending.'}
          </p>
        )}
      </div>
    )
  }
  return (
    <div className="rounded-lg border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900">
      <strong>Draft.</strong> Hours are computed from your sound-off durations (Start → End);
      day-offs count as 0 hours. The grid auto-populates from your sound-offs, inspections, and
      activities — click a cell to open its source submission. The ✎ override changes a cell&apos;s
      <em> label only</em> (reason required); it never adds or removes hours. Missing time is fixed
      at the source (sound-off / activity), not painted in.
    </div>
  )
}
