// lib/dashboard/actions/salary-release-today.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { Severity } from '@/lib/dashboard/types'
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES } from '@/lib/employee-statuses'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

// "Salary release today" — payroll batches whose `payroll_release_date`
// is today (PHT). Surfaces each batch with its period dates + guard
// count (distinct guards with at least one dtr_entry inside the period
// range) + top detachments by guard count.
//
// SIMPLIFICATION (per plan §H13):
// ─────────────────────────────────────────────────────────────────────────
// The plan asks for "total ₱ amount per batch / per detachment". The
// schema today has NO payroll-amount column: `payroll_periods` only
// tracks dates + open/closed status, `dtr_entries` only tracks
// time-in/time-out + confirmation, and the closest existing surface
// (`/dashboard/admin/human-resources/supervisors?view=allowance`) computes allowances on
// the fly from `supervisor_allowance_*` tables that are scoped to
// SUPERVISORS only — they do not yield a per-guard / per-detachment
// salary figure. Computing total ₱ for a release-day batch would
// require evaluating per-guard rates × hours × premium adjustments,
// which is out of scope for a dashboard card.
//
// We therefore ship the **count-only** variant: guard count is the
// hero, per-detachment breakdown is top-3 by guard count, and
// `amountPhp` is always `null` (the card render shows "—" in its
// place). The card subtitle calls this out conspicuously
// ("Today · batches releasing · guard counts only").
//
// `payroll_release_date` is the canonical release-day signal — see
// `app/dashboard/admin/clients/payroll-periods/PayrollPeriodsTable.tsx`
// for the existing admin surface.
// ─────────────────────────────────────────────────────────────────────────

export type SalaryReleaseDetachment = {
  id: string
  name: string
  guardCount: number       // on-duty headcount (employees.status in (on_duty, borrowed) & detachment_id)
  dtrGuardCount: number    // distinct guards with at least one dtr_entry in the period
}

export type SalaryReleaseBatch = {
  id: string                  // payroll_period id
  label: string               // "Batch 5 · 0526"
  periodLabel: string         // "May 12 – May 25"
  guardCount: number          // on-duty headcount across this batch's detachments
  dtrGuardCount: number       // distinct guards with at least one dtr_entry in the period
  amountPhp: number | null    // null — no payroll-amount column in schema
  detachments: SalaryReleaseDetachment[]   // sorted desc by on-duty count
}

export type SalaryReleaseNextWindow = {
  date: string                  // YYYY-MM-DD (release date)
  dateLabel: string             // "May 30" (PHT-formatted short date)
  daysAway: number              // 1, 2, 3... — useful for "in N days" copy
  batches: SalaryReleaseBatch[] // same per-batch shape as today, top-3 detachments
}

export type SalaryReleaseTodayData = {
  heroNum: number
  severity: Severity
  totalAmountPhp: number | null
  batches: SalaryReleaseBatch[]
  nextRelease: SalaryReleaseNextWindow | null    // Always populated when a future release exists
  asOfMs: number
  viewAllHref: string
}

const fmtShortDate = (yyyyMmDd: string): string => {
  return new Date(`${yyyyMmDd}T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'short', day: 'numeric', timeZone: 'UTC',
  })
}

type Period = {
  id: string
  period_code: string
  start_date: string
  end_date: string
  batch_id: string
  payroll_release_date: string
  status: 'open' | 'closed'
}

type DtrRow = { guard_id: string; detachment_id: string; work_date: string }

// Compute per-period guard counts + top-3 detachments for an arbitrary set
// of periods. Shared between today's-release flow and the next-release flow.
async function computeBatchesForPeriods(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  periods: Period[],
  batchNumById: Map<string, number>,
): Promise<SalaryReleaseBatch[]> {
  if (periods.length === 0) return []

  const minStart = periods.reduce((acc, p) => p.start_date < acc ? p.start_date : acc, periods[0].start_date)
  const maxEnd   = periods.reduce((acc, p) => p.end_date   > acc ? p.end_date   : acc, periods[0].end_date)
  const periodBatchIds = [...new Set(periods.map(p => p.batch_id))]

  const detsResult = await supabase.from('detachments')
    .select('id, name, batch_id')
    .in('batch_id', periodBatchIds)
    .limit(2000)
  if (detsResult.error) throw new Error(`Salary release — detachments fetch failed: ${detsResult.error.message}`)
  type Det = { id: string; name: string; batch_id: string | null }
  const dets = (detsResult.data ?? []) as Det[]

  const batchByDetId = new Map<string, string>()
  for (const d of dets) {
    if (d.batch_id) batchByDetId.set(d.id, d.batch_id)
  }

  // On-duty headcount per detachment (employees.status in (on_duty, borrowed)).
  // Includes supervisors + SAs — they're part of the counted manpower force per
  // the owner decision 2026-06-10 (no employee_type filter). This is the "real"
  // manpower count — what HR sees on the roster. The DTR-based count below is
  // only the subset of those who've actually submitted soundoffs / been on the
  // soundoff pilot.
  const detIds = dets.map(d => d.id)
  // Page through ALL on-duty employees — PostgREST caps any single request at
  // 1000 rows, so .limit() can't fetch every guard across a payday's
  // detachments. (.order('id') gives offset paging a stable total order.)
  //
  // `detIds` is every detachment in the releasing batches — the largest batch
  // alone is 115 detachments, and a shared payday stacks several, so this is
  // well past the ~50-UUID point where Vercel truncates the query string and
  // the `.in()` filter silently answers on a partial list (which would show a
  // plausible-but-low headcount on the payday card). Chunk the filter; each
  // chunk still pages for the 1000-row response cap.
  // Only the per-detachment COUNT is used below (employee ids are distinct rows), so select the detachment alone.
  let onDutyEmps: Array<{ detachment_id: string }>
  try {
    onDutyEmps = await selectAllInChunks<{ detachment_id: string }>(
      detIds,
      (chunk) => supabase.from('employees')
        .select('detachment_id')
        .in('status', [...EMPLOYEE_ON_DUTY_COUNTED_STATUSES] as never[])
        .in('detachment_id', chunk),
    )
  } catch (e) {
    throw new Error(`Salary release — on-duty employees fetch failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  const onDutyByDet = new Map<string, number>()
  for (const e of onDutyEmps) onDutyByDet.set(e.detachment_id, (onDutyByDet.get(e.detachment_id) ?? 0) + 1)

  // Page through ALL matching dtr_entries — PostgREST caps any single request
  // at 1000 rows, so .limit() can't fetch a payday's full set (silent
  // truncation would misreport guard counts). Only rows of the releasing batches' detachments are ever
  // counted below (batchByDetId), so read just those, chunked like the headcount above.
  let dtrRows: DtrRow[]
  try {
    dtrRows = await selectAllInChunks<DtrRow>(detIds, (chunk) => supabase.from('dtr_entries')
      .select('guard_id, detachment_id, work_date')
      .gte('work_date', minStart)
      .lte('work_date', maxEnd)
      .in('detachment_id', chunk)
      .not('guard_id', 'is', null))
  } catch (e) {
    throw new Error(`Salary release — dtr_entries fetch failed: ${e instanceof Error ? e.message : String(e)}`)
  }

  return periods.map(p => {
    const dtrGuardSet = new Set<string>()
    const dtrByDet = new Map<string, Set<string>>()
    for (const r of dtrRows) {
      const bid = batchByDetId.get(r.detachment_id)
      if (bid !== p.batch_id) continue
      if (r.work_date < p.start_date || r.work_date > p.end_date) continue
      dtrGuardSet.add(r.guard_id)
      let set = dtrByDet.get(r.detachment_id)
      if (!set) { set = new Set(); dtrByDet.set(r.detachment_id, set) }
      set.add(r.guard_id)
    }

    // Detachments list = every detachment assigned to this batch, paired
    // with both its on-duty headcount and its DTR-records count. Sort by
    // on-duty (the real number). UI shows top-3 inline + expand for rest.
    const detachments: SalaryReleaseDetachment[] = dets
      .filter(d => d.batch_id === p.batch_id)
      .map(d => ({
        id: d.id,
        name: d.name,
        guardCount: onDutyByDet.get(d.id) ?? 0,
        dtrGuardCount: dtrByDet.get(d.id)?.size ?? 0,
      }))
      .filter(d => d.guardCount > 0 || d.dtrGuardCount > 0)
      .sort((a, b) => b.guardCount - a.guardCount)

    const batchOnDutyCount = detachments.reduce((sum, d) => sum + d.guardCount, 0)

    const batchNum = batchNumById.get(p.batch_id)
    const batchLabel = batchNum != null ? `Batch ${batchNum}` : 'Batch ?'

    return {
      id: p.id,
      label: `${batchLabel} · ${p.period_code}`,
      periodLabel: `${fmtShortDate(p.start_date)} – ${fmtShortDate(p.end_date)}`,
      guardCount: batchOnDutyCount,
      dtrGuardCount: dtrGuardSet.size,
      amountPhp: null,
      detachments,
    }
  }).sort((a, b) => b.guardCount - a.guardCount)
}

function daysBetweenPHT(yyyyMmDdTarget: string, yyyyMmDdToday: string): number {
  // Both dates are PHT-anchored ISO date strings (no time component).
  const a = new Date(`${yyyyMmDdTarget}T12:00:00Z`).getTime()
  const b = new Date(`${yyyyMmDdToday}T12:00:00Z`).getTime()
  return Math.round((a - b) / (24 * 3600 * 1000))
}

export async function getSalaryReleaseTodayData(): Promise<SalaryReleaseTodayData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  const viewAllHref = '/dashboard/admin/clients/payroll-periods'

  // Fetch in parallel: today's periods, all active batches, and the next 20
  // upcoming periods. We pick the earliest release date from the upcoming
  // set in JS to define the "next release" window.
  const [periodsResult, batchesResult, upcomingResult] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('payroll_periods')
      .select('id, period_code, start_date, end_date, batch_id, payroll_release_date, status')
      .eq('payroll_release_date', today)
      .order('period_code', { ascending: true }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('payroll_batches')
      .select('id, batch_number')
      .eq('active', true),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('payroll_periods')
      .select('id, period_code, start_date, end_date, batch_id, payroll_release_date, status')
      .gt('payroll_release_date', today)
      .order('payroll_release_date', { ascending: true })
      .order('period_code', { ascending: true })
      .limit(20),
  ])

  if (periodsResult.error) throw new Error(`Salary release today — periods fetch failed: ${periodsResult.error.message}`)
  if (batchesResult.error) throw new Error(`Salary release today — batches fetch failed: ${batchesResult.error.message}`)
  if (upcomingResult.error) throw new Error(`Salary release today — upcoming periods fetch failed: ${upcomingResult.error.message}`)

  type Batch = { id: string; batch_number: number }

  const periods = (periodsResult.data ?? []) as Period[]
  const batches = (batchesResult.data ?? []) as Batch[]
  const upcoming = (upcomingResult.data ?? []) as Period[]

  const batchNumById = new Map(batches.map(b => [b.id, b.batch_number]))

  const todayBatches = await computeBatchesForPeriods(supabase, periods, batchNumById)

  // Determine the next release window: earliest payroll_release_date in
  // `upcoming`, plus every period sharing that date.
  let nextRelease: SalaryReleaseNextWindow | null = null
  if (upcoming.length > 0) {
    const nextDate = upcoming[0].payroll_release_date
    const nextPeriods = upcoming.filter(p => p.payroll_release_date === nextDate)
    const nextBatches = await computeBatchesForPeriods(supabase, nextPeriods, batchNumById)
    nextRelease = {
      date: nextDate,
      dateLabel: fmtShortDate(nextDate),
      daysAway: daysBetweenPHT(nextDate, today),
      batches: nextBatches,
    }
  }

  const totalGuards = todayBatches.reduce((sum, b) => sum + b.guardCount, 0)

  const severity: Severity =
    totalGuards >= 100 ? 'danger' :
    totalGuards >= 1   ? 'warn'   : 'ok'

  return {
    heroNum: totalGuards,
    severity,
    totalAmountPhp: null,
    batches: todayBatches,
    nextRelease,
    asOfMs: Date.now(),
    viewAllHref,
  }
}
