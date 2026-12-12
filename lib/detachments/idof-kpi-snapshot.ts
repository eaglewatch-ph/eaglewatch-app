// lib/detachments/idof-kpi-snapshot.ts
// Upsert today's IDOF coverage KPIs into kpi_daily_snapshots and self-heal up
// to 60 days back (spec §3.2):
//   idof_authorized_total — Σ active dets authorizedGdsForDate (perm+temp,
//     day+night). Retro-computable for any day (IDOFs are date-ranged).
//   idof_deployed_total   — today: the live pooled on-duty total (lib/staffing/on-duty.ts
//     staffCounts: guards + supervisors with effective status on_duty/borrowed, overdue ->
//     not on duty, SAs only at the main office; active detachments only, the same scope as
//     Authorized); past days: Σ pool_on_duty of the STAMPED main rows of demand_snapshots
//     where the day has no legacy un-stamped row, else NULL (stored as a null-value row so
//     the day isn't re-scanned — the chart shows honest gaps).
// Row exists = final: past days are never recomputed, so retroactive IDOF edits
// don't rewrite history, and a past day's deployed value is the last hourly
// live headcount written that day (the backfill only serves never-ran days).

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'
import { authorizedGdsForDateWithTemp } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES } from '@/lib/employee-statuses'
import { staffCountsByDetachment, type StaffRow } from '@/lib/staffing/on-duty'
import { loadMainOfficeId, loadOverdueGuardIds } from '@/lib/staffing/on-duty-loaders'
import type { IdofEntry } from '@/types/master-lists'

const ACTIVE_DETACHMENT_STATUSES = ['operational', 'single_post']
export const AUTHORIZED_KEY = 'idof_authorized_total'
export const DEPLOYED_KEY = 'idof_deployed_total'
const LOOKBACK_DAYS = 60

/** Days in [today-lookback, today) with no kpi row yet, oldest first. */
export function pickMissingDays(existingDays: Set<string>, today: string, lookback = LOOKBACK_DAYS): string[] {
  const out: string[] = []
  for (let i = lookback; i >= 1; i--) {
    const day = addDaysPHT(today, -i)
    if (!existingDays.has(day)) out.push(day)
  }
  return out
}

/** Σ on duty over ACTIVE detachments by the one on-duty rule. `rows` need only be the employees whose stored status
 *  is on duty / borrowed (the overdue flip can only lower the count). Employees at no / inactive detachment count nowhere. */
export function liveDeployedTotal(
  rows: readonly StaffRow[],
  activeIds: ReadonlySet<string>,
  opts: { overdueIds: ReadonlySet<string>; mainOfficeId: string | null },
): number {
  let total = 0
  for (const [detachmentId, c] of staffCountsByDetachment(rows, opts)) {
    if (activeIds.has(detachmentId)) total += c.onDuty
  }
  return total
}

export type DemandPoolRow = { snapshot_date: string; detachment_id: string; pool_detachment_id: string | null; pool_on_duty: number | null }

/** Past-day Deployed from demand_snapshots, each pool ONCE. A stamped MAIN (or unlinked) row has pool_detachment_id =
 *  its own id and carries the whole pool's pool_on_duty; a stamped SUB row points at its main and adds nothing; a LEGACY
 *  row (pool_detachment_id NULL, written before the pooled rule) used a different on-duty definition, so a day with any
 *  such row is left out (NULL) instead of mixing the two. */
export function pooledDeployedByDay(rows: readonly DemandPoolRow[]): Map<string, number> {
  const sums = new Map<string, number>()
  const legacyDays = new Set<string>()
  for (const r of rows) {
    if (r.pool_detachment_id == null) { legacyDays.add(r.snapshot_date); continue }
    if (r.pool_detachment_id !== r.detachment_id) continue
    sums.set(r.snapshot_date, (sums.get(r.snapshot_date) ?? 0) + Number(r.pool_on_duty ?? 0))
  }
  for (const d of legacyDays) sums.delete(d)
  return sums
}

export type IdofKpiResult = {
  ok: true
  authorizedDaysWritten: number
  deployedDaysWritten: number
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function refreshIdofKpiSnapshots(admin: any): Promise<IdofKpiResult> {
  const today = todayPHT()
  const windowStart = addDaysPHT(today, -LOOKBACK_DAYS)

  // 1. Existing kpi rows in the window (which days are already done).
  // kpi_daily_snapshots has no `id` — its PK is (kpi_key, day).
  const kpiRows = await fetchAllRows<{ kpi_key: string; day: string }>(
    () =>
      admin.from('kpi_daily_snapshots').select('kpi_key, day')
        .in('kpi_key', [AUTHORIZED_KEY, DEPLOYED_KEY])
        .gte('day', windowStart),
    1000,
    { tiebreak: ['kpi_key', 'day'] },
  )
  const authDays = new Set(kpiRows.filter(r => r.kpi_key === AUTHORIZED_KEY).map(r => r.day))
  const depDays = new Set(kpiRows.filter(r => r.kpi_key === DEPLOYED_KEY).map(r => r.day))

  // Today is ALWAYS recomputed (hourly freshness); past days only if missing.
  const authorizedTargets = [...pickMissingDays(authDays, today), today]
  const deployedBackfillTargets = pickMissingDays(depDays, today)

  // 2. Shared inputs.
  const [detRows, idofRows] = await Promise.all([
    fetchAllRows<{ id: string }>(() =>
      admin.from('detachments').select('id').in('status', ACTIVE_DETACHMENT_STATUSES),
    ),
    // IDOF rows overlapping the lookback window (perm + temp — both count as authorized).
    fetchAllRows<IdofEntry & { detachment_id: string | null }>(() =>
      admin.from('idof_entries').select('*')
        .lte('start_date', today)
        .or(`end_date.is.null,end_date.gte.${windowStart}`),
    ),
  ])
  const activeIds = new Set(detRows.map(r => r.id))
  const idofByDet = new Map<string, IdofEntry[]>()
  for (const r of idofRows) {
    if (!r.detachment_id || !activeIds.has(r.detachment_id)) continue
    if (!idofByDet.has(r.detachment_id)) idofByDet.set(r.detachment_id, [])
    idofByDet.get(r.detachment_id)!.push(r)
  }

  // 3. Authorized per target day.
  const upserts: Array<{ kpi_key: string; day: string; value: number | null }> = []
  for (const day of authorizedTargets) {
    let total = 0
    for (const idofs of idofByDet.values()) {
      // Effective per shift — clamp(perm+temp,0) — so a temporary reduction
      // lowers the figure; clamp(perm)+clamp(temp) silently ignored reductions
      // (owner decision 2026-09-24).
      total += authorizedGdsForDateWithTemp(idofs, day, 'day').effective
        + authorizedGdsForDateWithTemp(idofs, day, 'night').effective
    }
    upserts.push({ kpi_key: AUTHORIZED_KEY, day, value: total })
  }

  // 4. Deployed — today live by the pooled on-duty rule; past days from demand_snapshots pool figures (sparse, NULL when absent).
  // lint:employee-columns: the select stays a literal. Only on-duty / borrowed rows can count, so only they are read.
  const onDutyRows = await fetchAllRows<StaffRow>(() =>
    admin.from('employees').select('id, detachment_id, status, employee_type').in('status', [...EMPLOYEE_ON_DUTY_COUNTED_STATUSES]),
  )
  const [overdueIds, mainOfficeId] = await Promise.all([
    loadOverdueGuardIds(admin, onDutyRows.map((e) => e.id)),
    loadMainOfficeId(admin),
  ])
  upserts.push({ kpi_key: DEPLOYED_KEY, day: today, value: liveDeployedTotal(onDutyRows, activeIds, { overdueIds, mainOfficeId }) })

  if (deployedBackfillTargets.length > 0) {
    const demandRows = await fetchAllRows<DemandPoolRow>(() =>
      admin.from('demand_snapshots').select('snapshot_date, detachment_id, pool_detachment_id, pool_on_duty')
        .gte('snapshot_date', windowStart).lt('snapshot_date', today),
    )
    const deployedByDay = pooledDeployedByDay(demandRows)
    for (const day of deployedBackfillTargets) {
      upserts.push({ kpi_key: DEPLOYED_KEY, day, value: deployedByDay.get(day) ?? null })
    }
  }

  // 5. Upsert (PK kpi_key,day) in chunks of 500.
  for (let i = 0; i < upserts.length; i += 500) {
    const chunk = upserts.slice(i, i + 500)
    const { error } = await admin
      .from('kpi_daily_snapshots')
      .upsert(chunk, { onConflict: 'kpi_key,day' })
    if (error) throw new Error(`idof kpi upsert failed: ${error.message}`)
  }

  return {
    ok: true,
    authorizedDaysWritten: authorizedTargets.length,
    deployedDaysWritten: 1 + deployedBackfillTargets.length,
  }
}
