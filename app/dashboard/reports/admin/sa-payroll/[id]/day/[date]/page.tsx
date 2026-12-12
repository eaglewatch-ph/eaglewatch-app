import Link from 'next/link'
import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { gateSaPayrollAdminPage } from '@/lib/sa-payroll/admin-page-gate'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { isOwnDmc } from '@/lib/sa-payroll/review-authority'
import { canEditSection } from '@/lib/admin-rbac/access'
import { eachDayPHT } from '@/lib/datetime/pht'
import { loadSaPayrollLedgerStrict } from '@/lib/sa-payroll/ledger-loader'
import { dailyTotalsFromSummary } from '@/lib/sa-payroll/day-totals'
import { loadDayVisits } from '@/lib/sa-payroll/day-data'
import { loadDayReviewsForDmc, type DayReviewRow } from '@/lib/sa-payroll/day-reviews-read'
import { dayReviewStates, nextUnreviewedDay } from '@/lib/sa-payroll/day-review-check'
import { fingerprintDay, sliceLedgerForDay } from '@/lib/sa-payroll/day-fingerprint'
import { saPayrollDayHref, saPayrollDmcHref } from '@/lib/sa-payroll/hrefs'
import { loadReviewerNames } from '@/app/dashboard/reports/admin/sa-payroll/queue-loader'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import DayReviewBar, { type BarMode } from './DayReviewBar'
import DaySections from './DaySections'
import DayExtras from './DayExtras'
import { dayHeading, dayNeighbours } from './day-links'

export const metadata = { title: 'SA Payroll — day review' }
export const dynamic = 'force-dynamic'

type Props = { params: Promise<{ id: string; date: string }> }

export default async function SaPayrollDayPage({ params }: Props) {
  const { id, date } = await params
  const access = await gateSaPayrollAdminPage()
  if (!access) return <div className="p-6 text-sm text-red-600">Not authorised.</div>
  const supabase = await createClient()
  const { data: dmc } = await (supabase as any)
    .from('sa_payroll_dmcs')
    .select('id, sa_id, review_status, submitted_at, employees(full_name), payroll_periods(period_code, start_date, end_date)')
    .eq('id', id).maybeSingle()
  if (!dmc || !dmc.payroll_periods) notFound()
  const { start_date: start, end_date: end, period_code: periodCode } = dmc.payroll_periods
  // The DMC's REAL period days (13-16 of them), never a fixed 15/16.
  const days = eachDayPHT(start, end)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !days.includes(date)) notFound()

  const admin = hasAdminClient() ? createAdminClient() : null
  // Every record the admin IS (primary + aliases); unreadable = own (fail closed), same rule as the detail page.
  const own = admin ? await loadOwnEmployeeIds(admin, access.userId) : null
  const isOwn = !own?.ok || isOwnDmc(own.ids, dmc.sa_id)
  const canTick = canEditSection(access, 'reports-admin') && !isOwn
  const pending = dmc.review_status === 'pending' && !!dmc.submitted_at

  // Every source is read strictly; a failure is a visible section error and disables ticking - never an empty list.
  // The strict ledger is the ONLY pay source here: the slice, the displayed pay numbers (dailyTotalsFromSummary) and the tick fingerprint all come from
  // the same summary, so what the admin sees is what gets hashed. buildSAPayrollGrid is deliberately NOT used (non-strict loader: a failed read becomes []).
  const [strict, visits, reviews] = await Promise.all([
    admin ? loadSaPayrollLedgerStrict(admin, { saId: dmc.sa_id, periodStart: start, periodEnd: end }).catch((e) => {
      console.error('[sa-payroll] day page: strict ledger unavailable', { id, error: e })
      return null
    }) : Promise.resolve(null),
    admin ? loadDayVisits(admin, { saId: dmc.sa_id, periodStart: start, periodEnd: end }) : Promise.resolve({ ok: false as const }),
    admin ? loadDayReviewsForDmc(admin, id).catch((e) => {
      console.error('[sa-payroll] day page: day reviews unavailable', { id, error: e })
      return null
    }) : Promise.resolve(null),
  ])

  const failures = [!strict && 'the payroll', !visits.ok && 'visits', !reviews && 'earlier reviews'].filter(Boolean) as string[]
  const dayVisits = visits.ok ? (visits.byDay.get(date) ?? []) : null
  const myId = access.userId
  let state: 'current' | 'stale' | 'none' = 'none'
  let nextDay: string | null = null
  if (strict && visits.ok && reviews) {
    const states = dayReviewStates({ reviews, approverUserId: myId, summary: strict.summary, visitsByDay: visits.byDay, periodDays: days })
    state = states.get(date) ?? 'none'
    nextDay = nextUnreviewedDay(states, days, date)
  }
  // The fingerprint of exactly the content this render shows (same summary + visits as the sections below): the tick is refused if the server's fresh one differs.
  const dayFingerprint = strict && visits.ok ? fingerprintDay(strict.summary, visits.byDay.get(date) ?? [], date) : null
  const mine = (reviews ?? []).find((r: DayReviewRow) => r.workDate === date && r.reviewedBy === myId) ?? null
  const othersRows = (reviews ?? []).filter((r: DayReviewRow) => r.workDate === date && r.reviewedBy !== myId)
  const names = othersRows.length ? await loadReviewerNames(supabase as any, othersRows.map((r: DayReviewRow) => r.reviewedBy)) : {}

  const mode: BarMode =
    dmc.review_status === 'approved' ? 'readonly'
      : !pending || !canTick ? 'hidden'
        : failures.length > 0 ? 'disabled' : 'active'
  const { prev, next } = dayNeighbours(days, date)
  const back = saPayrollDmcHref(id)
  const link = cn('inline-flex items-center rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50', TAP_MD)

  return (
    <div className={cn(WIDE_PAGE, 'py-4 md:py-6 space-y-4')}>
      <BreadcrumbName value={id} label={dmc.employees?.full_name} />
      <div>
        <h1 className="text-xl font-bold text-gray-900">{dmc.employees?.full_name ?? 'Security Assistant'} — {dayHeading(date)}</h1>
        <p className="mt-0.5 text-sm text-gray-500">{periodCode} · {start} → {end} · {dmc.review_status}{pending ? '' : dmc.submitted_at ? '' : ' (draft)'}</p>
      </div>
      <nav className="flex flex-wrap gap-2" aria-label="Days">
        {prev ? <Link className={link} href={saPayrollDayHref(id, prev)}>← Previous day</Link> : null}
        {next ? <Link className={link} href={saPayrollDayHref(id, next)}>Next day →</Link> : null}
        <Link className={cn(link, 'ml-auto')} href={back}>Back to payroll</Link>
      </nav>
      <DaySections
        slice={strict ? sliceLedgerForDay(strict.summary, date) : null}
        pay={strict ? dailyTotalsFromSummary(strict.summary, date) : null}
        visits={dayVisits}
      />
      <DayExtras dmcId={id} saId={dmc.sa_id} workDate={date} visits={dayVisits} canManage={canTick} pending={pending} />
      <DayReviewBar
        mode={mode} dmcId={id} date={date} state={state} myReviewedAt={mine?.reviewedAt ?? null}
        others={othersRows.map((r: DayReviewRow) => ({ name: names[r.reviewedBy] ?? 'Another admin', reviewedAt: r.reviewedAt }))}
        expectedSourceFingerprint={strict?.fingerprint ?? null}
        expectedDayFingerprint={dayFingerprint}
        nextHref={nextDay ? saPayrollDayHref(id, nextDay) : null}
        disabledReason={failures.length ? failures.map((f) => `Couldn't load ${f} for this day`).join('\n') : null}
      />
    </div>
  )
}
