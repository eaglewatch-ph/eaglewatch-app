import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { todayPHT } from '@/lib/datetime/pht'
import { resolveDmcGate } from '@/lib/awol/dmc-gate'
import { isNoShowCandidate } from '@/lib/awol/detect-pure'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { PIPELINE_BYPASS_STATUSES, selectStatusWithoutCaseCandidates, resolveRefreshedLastDuty, buildStatusWithoutCaseCandidates } from '@/lib/awol/backfill-pure'
import { getLatestPresentDates, getOpenCaseEmployeeIds, getRecentlyClosedCaseEmployeeIds } from '@/lib/awol/backfill-queries'

const NO_SHOW_THRESHOLD_DAYS = 7
// Source-3 snooze: a guard whose case was closed within this many days is not
// re-adopted, so a dismissed-but-not-status-corrected guard isn't re-nagged
// every night. After the window it resurfaces (weekly reminder, not nightly).
const STATUS_WITHOUT_CASE_SNOOZE_DAYS = 7

export type SweepResult = { scanned: number; opened: number; refreshed: number; openedStatusWithoutCase: number }

export async function runAwolDetectionSweep(): Promise<SweepResult> {
  const sb: any = createAdminClient()
  const today = todayPHT() // 'YYYY-MM-DD'

  // 1. on_duty guards: pull their last present DTR date
  const { data: onDuty } = await sb
    .from('employees')
    .select('id, status, detachment_id')
    .eq('status', 'on_duty')

  const lastPresentByGuard = new Map<string, string>()
  const ids = (onDuty ?? []).map((e: any) => e.id)
  // Look back 90 days — well beyond the 7-day no-show threshold; caps row count per chunk.
  const cutoff = new Date(Date.parse(today + 'T00:00:00Z') - 90 * 86_400_000).toISOString().slice(0, 10)
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50)
    // fetchAllRows pages past PostgREST's 1000-row cap (50 guards × up to 90
    // present days can exceed it); work_date desc + id keeps the most-recent
    // present date first per guard while giving range paging a stable order.
    const data = await fetchAllRows<{ guard_id: string; work_date: string }>(() => sb
      .from('dtr_entries')
      .select('guard_id, work_date')
      .in('guard_id', chunk)
      .eq('status', 'present')
      .gte('work_date', cutoff)
      .order('work_date', { ascending: false })
      .order('id'))
    for (const row of data) {
      if (!lastPresentByGuard.has(row.guard_id)) lastPresentByGuard.set(row.guard_id, row.work_date)
    }
  }

  const candidates: { employeeId: string; detachmentId: string | null; lastDuty: string | null; detectionReason: string }[] = []
  for (const e of onDuty ?? []) {
    const lastPresent = lastPresentByGuard.get(e.id) ?? null
    if (isNoShowCandidate({ status: e.status, lastPresent, today, thresholdDays: NO_SHOW_THRESHOLD_DAYS })) {
      candidates.push({ employeeId: e.id, detachmentId: e.detachment_id, lastDuty: lastPresent, detectionReason: 'no_show' })
    }
  }

  // 2. Overdue-leave candidates from v_overdue_movements
  const { data: overdue } = await sb
    .from('v_overdue_movements')
    .select('guard_id, detachment_id, effective_date')
  for (const o of overdue ?? []) {
    if (!candidates.some((c) => c.employeeId === o.guard_id)) {
      candidates.push({ employeeId: o.guard_id, detachmentId: o.detachment_id ?? null, lastDuty: o.effective_date ?? null, detectionReason: 'overdue_leave' })
    }
  }

  // 3. Pipeline-status guards with no open case — the PR5 self-healing net
  // (detection_reason 'status_without_case'). Lowest priority: skips anyone
  // sources 1/2 already surfaced this run (Amendment 1). No notifications, no
  // status writes — identical harmless shape to the other sources. The anomalous
  // state (status says AWOL, no case) persists until a movement fixes the
  // status, so it's re-adopted on purpose — but a SNOOZE skips guards whose case
  // was closed in the last STATUS_WITHOUT_CASE_SNOOZE_DAYS, so a dismissed-but-
  // -uncorrected guard resurfaces weekly, not nightly (no re-nag / no churn).
  const { data: bypassed } = await sb
    .from('employees')
    .select('id, status, detachment_id')
    .in('status', PIPELINE_BYPASS_STATUSES as unknown as string[])
  const openCaseIds = await getOpenCaseEmployeeIds(sb)
  const snoozeCutoff = new Date(
    Date.parse(today + 'T00:00:00Z') - STATUS_WITHOUT_CASE_SNOOZE_DAYS * 86_400_000,
  ).toISOString()
  const recentlyClosedIds = await getRecentlyClosedCaseEmployeeIds(sb, snoozeCutoff)
  const adopt = selectStatusWithoutCaseCandidates({
    employees: (bypassed ?? []) as { id: string; status: string; detachment_id: string | null }[],
    openCaseEmployeeIds: openCaseIds,
    alreadyCandidateIds: new Set(candidates.map((c) => c.employeeId)),
    recentlyClosedEmployeeIds: recentlyClosedIds,
  })
  // Unbounded-lookback DTR prefill (the 90-day window above would miss guards
  // out for months); null when the read worked but no present row exists → gate
  // says no_attendance. A guard whose read FAILED is not adopted tonight: opening
  // it would store no last-duty date although the record has one (#3369). The
  // next night retries.
  const latestPresent = await getLatestPresentDates(sb, adopt.map((a) => a.employeeId), { strict: true })
  const { candidates: adopted, skippedIds } = buildStatusWithoutCaseCandidates(adopt, latestPresent)
  if (skippedIds.length > 0) {
    console.error('[awol-sweep] skipped guards whose last-present read failed; retrying next run', { count: skippedIds.length })
  }
  candidates.push(...adopted)

  // 4. For each candidate: resolve DMC gate, upsert case
  let opened = 0, refreshed = 0, openedStatusWithoutCase = 0
  for (const c of candidates) {
    const gate = await computeGateForGuard(sb, c.employeeId, c.detachmentId, c.lastDuty, today)
    const { data: existing } = await sb
      .from('awol_cases')
      .select('id, confirmed_at, last_duty_date')
      .eq('employee_id', c.employeeId)
      .is('closed_at', null)
      .maybeSingle()
    if (!existing) {
      await sb.from('awol_cases').insert({
        employee_id: c.employeeId,
        detachment_id: c.detachmentId,
        last_duty_date: c.lastDuty,
        period_code: gate.periodCode,
        dmc_document_id: gate.dmcDocumentId,
        hold_state: gate.state,
        detection_reason: c.detectionReason,
      })
      opened++
      if (c.detectionReason === 'status_without_case') openedStatusWithoutCase++
    } else if (!existing.confirmed_at) {
      await sb.from('awol_cases').update({
        hold_state: gate.state,
        period_code: gate.periodCode,
        dmc_document_id: gate.dmcDocumentId,
        // Clobber guard: a null-deriving candidate must not wipe an
        // owner-entered date (sources 1/2 always derive non-null — unchanged).
        last_duty_date: resolveRefreshedLastDuty(c.lastDuty, existing.last_duty_date ?? null),
      }).eq('id', existing.id)
      refreshed++
    }
  }
  return { scanned: candidates.length, opened, refreshed, openedStatusWithoutCase }
}

export async function computeGateForGuard(
  sb: any,
  employeeId: string,
  detachmentId: string | null,
  lastDuty: string | null,
  today: string,
) {
  if (!detachmentId) return { state: 'needs_attention' as const, periodCode: null as string | null, dmcDocumentId: null as string | null, missingPeriods: [] as string[] }
  const { data: det } = await sb.from('detachments').select('batch_id').eq('id', detachmentId).maybeSingle()
  const batchId = det?.batch_id ?? null
  const { data: periods } = batchId
    ? await sb.from('payroll_periods').select('period_code, start_date, end_date').eq('batch_id', batchId)
    : { data: [] }
  const { data: dmcs } = await sb
    .from('dmc_documents')
    .select('id, period_code, signed_at, voided_at')
    .eq('detachment_id', detachmentId)
    .eq('period_type', 'payroll')
  const gate = resolveDmcGate({ lastDuty, today, batchId, periods: periods ?? [], dmcs: dmcs ?? [] })
  const covering = new Set(gate.coveringPeriods)
  const pinned = (dmcs ?? []).find((d: any) => covering.has(d.period_code) && d.signed_at && !d.voided_at)
  return { state: gate.state, periodCode: gate.coveringPeriods[0] ?? null, dmcDocumentId: pinned?.id ?? null, missingPeriods: gate.missingPeriods }
}
