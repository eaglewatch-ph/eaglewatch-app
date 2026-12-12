// lib/detachments/coverage-health-refresh.ts
// Recompute the detachment_coverage_health snapshot for ALL active detachments.
// Pure assembly (assembleCoverageRows) is unit-tested; the DB-bound refresh
// (refreshCoverageHealthSnapshot) uses the admin client and is exercised via the
// cron route + manual verification. Uses a chunked fetch-all + JS anti-join
// (never per-site loops).

import { authorizedTodayFromIdofs, coverageHealth, type CoverageHealth } from './coverage'
import { countLedgerForStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { loadPermanentCoverage } from '@/lib/idof/permanent-coverage'
import { groupPools, POOL_MEMBER_SELECT, type Pool, type PoolMemberRow } from './pools'
import { buildPoolAtom } from '@/lib/demand/pool-inputs'
import { computePoolFigures } from '@/lib/demand/relievers'
import { staffCountsByDetachment, type StaffRow } from '@/lib/staffing/on-duty'
import { loadMainOfficeId, loadOverdueGuardIds, OVERDUE_RELEVANT_STATUSES } from '@/lib/staffing/on-duty-loaders'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { todayPHT } from '@/lib/datetime/pht'
import type { IdofEntry } from '@/types/master-lists'
const ACTIVE_DETACHMENT_STATUSES = ['operational', 'single_post']

export type CoverageHealthRow = {
  detachment_id: string
  authorized: number
  on_duty: number
  health: CoverageHealth
  // Set ONLY on a sub's 'pooled' row. Every other row writes null so an unlink clears it on the next refresh.
  pooled_into_detachment_id: string | null
  computed_at: string
}

export type AssembleInput = {
  pools: Map<string, Pool>
  poolOf: Map<string, string>
  activeIds: string[]
  ownAuthorized: Map<string, number>   // per detachment: its OWN IDOF posts today
  ownOnDuty: Map<string, number>       // per detachment: its OWN on-duty count (D3)
  poolAuthorized: Map<string, number>  // per MAIN id: the pool's neededToday (§4)
  poolOnDuty: Map<string, number>      // per MAIN id: the pool's D3 on-duty
}

// Pure: build the snapshot rows. A main (or unlinked) detachment carries the POOL's verdict; a live sub is
// 'pooled' with its OWN numbers (display only) and points at its main. An active detachment that is in no
// pool (past its end_date but not yet terminated) is judged on its own numbers. computedAt is injected so
// the function stays deterministic (callers pass new Date().toISOString()).
export function assembleCoverageRows(
  input: AssembleInput,
  computedAt = new Date().toISOString(),
): CoverageHealthRow[] {
  const { poolOf, activeIds, ownAuthorized, ownOnDuty, poolAuthorized, poolOnDuty } = input
  return activeIds.map((id) => {
    const mainId = poolOf.get(id)
    if (mainId !== undefined && mainId !== id) {
      return {
        detachment_id: id,
        authorized: ownAuthorized.get(id) ?? 0,
        on_duty: ownOnDuty.get(id) ?? 0,
        health: 'pooled' as const,
        pooled_into_detachment_id: mainId,
        computed_at: computedAt,
      }
    }
    const inPool = mainId === id
    const authorized = (inPool ? poolAuthorized.get(id) : ownAuthorized.get(id)) ?? 0
    const onDuty = (inPool ? poolOnDuty.get(id) : ownOnDuty.get(id)) ?? 0
    return {
      detachment_id: id,
      authorized,
      on_duty: onDuty,
      health: coverageHealth(authorized, onDuty).health,
      pooled_into_detachment_id: null,
      computed_at: computedAt,
    }
  })
}

export type RefreshResult = {
  ok: true
  total: number
  counts: Record<CoverageHealth, number>
  computedAt: string
}

// Full snapshot refresh. `admin` is a service-role client (createAdminClient()).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function refreshCoverageHealthSnapshot(admin: any): Promise<RefreshResult> {
  const today = todayPHT()
  const computedAt = new Date().toISOString()

  // 1. All active detachments (with the pool-member columns) → pools. Terminated detachments are not fetched:
  //    groupPools treats a missing parent as "no parent", the same as a terminated one.
  const detRows = await fetchAllRows<PoolMemberRow>(() =>
    admin.from('detachments').select(POOL_MEMBER_SELECT).in('status', ACTIVE_DETACHMENT_STATUSES),
  )
  const activeIds = detRows.map((r) => r.id)
  const { pools, poolOf } = groupPools(detRows, today)

  // 2. Covering-today IDOF rows (chunked, no row cap) → authorized total per det.
  const idofRows = await fetchAllRows<IdofEntry & { detachment_id: string | null }>(() =>
    admin.from('idof_entries').select('*')
      .lte('start_date', today)
      .or(`end_date.is.null,end_date.gte.${today}`),
  )
  const realByDet = new Map<string, IdofEntry[]>()
  for (const r of idofRows) {
    if (!r.detachment_id) continue
    if (!realByDet.has(r.detachment_id)) realByDet.set(r.detachment_id, [])
    realByDet.get(r.detachment_id)!.push(r)
  }
  // The COUNT ledger: the saved-count stand-in for an active store no permanent IDOF covers (CLAUDE.md invariant #3), from the
  // store's start_date. (b) the IDOF read above is date-filtered, so "is the store covered" is the date-free permanent read.
  const permanentCovered = await loadPermanentCoverage(admin, activeIds)
  const idofByDet = new Map<string, IdofEntry[]>()
  for (const d of detRows) {
    idofByDet.set(d.id, countLedgerForStore(realByDet.get(d.id) ?? [], { id: d.id, ds_count: d.ds_count, ns_count: d.ns_count, status: d.status, start_date: d.start_date }, permanentCovered.has(d.id)))
  }
  const ownAuthorized = new Map<string, number>()
  for (const id of activeIds) {
    ownAuthorized.set(id, authorizedTodayFromIdofs(idofByDet.get(id) ?? [], today))
  }

  // 3. Staff per detachment (D3 on duty), then per pool. lint:employee-columns — the select stays a literal.
  const empRows = await fetchAllRows<StaffRow>(() =>
    admin.from('employees').select('id, detachment_id, status, employee_type')
      .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`),
  )
  const [overdueIds, mainOfficeId] = await Promise.all([
    loadOverdueGuardIds(admin, empRows.filter((e) => OVERDUE_RELEVANT_STATUSES.has(e.status)).map((e) => e.id)),
    loadMainOfficeId(admin),
  ])
  const staffOpts = { overdueIds, mainOfficeId }
  const staffByDet = new Map<string, StaffRow[]>()
  for (const e of empRows) {
    if (!e.detachment_id) continue
    const list = staffByDet.get(e.detachment_id)
    if (list) list.push(e)
    else staffByDet.set(e.detachment_id, [e])
  }
  const ownOnDuty = new Map<string, number>()
  for (const [id, c] of staffCountsByDetachment(empRows, staffOpts)) ownOnDuty.set(id, c.onDuty)

  const poolAuthorized = new Map<string, number>()
  const poolOnDuty = new Map<string, number>()
  for (const [mainId, pool] of pools) {
    // buildPoolAtom does not filter: hand it only this pool's members' rows. The MAIN's ratio governs the pool.
    const atom = buildPoolAtom({
      mainId,
      memberIds: pool.memberIds,
      relieverRatio: pool.relieverRatio,
      idofRows: pool.memberIds.flatMap((m) => idofByDet.get(m) ?? []),
      staff: pool.memberIds.flatMap((m) => staffByDet.get(m) ?? []),
      overdueIds,
      mainOfficeId,
      today,
    })
    const f = computePoolFigures(atom)
    poolAuthorized.set(mainId, f.neededToday)
    poolOnDuty.set(mainId, f.onDuty)
  }

  // 4. Assemble + upsert (chunks of 500 to stay well under any row/body cap).
  const rows = assembleCoverageRows({ pools, poolOf, activeIds, ownAuthorized, ownOnDuty, poolAuthorized, poolOnDuty }, computedAt)
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500)
    const { error } = await admin
      .from('detachment_coverage_health')
      .upsert(chunk, { onConflict: 'detachment_id' })
    if (error) throw new Error(`coverage snapshot upsert failed: ${error.message}`)
  }

  // 5. Prune snapshot rows for detachments that are no longer active.
  //    Compute the stale set = snapshot detachment_ids − activeIds, then delete in
  //    chunks of 50 (honour the >100-UUID URL-length invariant — never list all
  //    ~304 active ids in a .not(...,'in',...) filter).
  const activeSet = new Set(activeIds)
  // detachment_coverage_health has no `id` — its PK is detachment_id.
  const snapRows = await fetchAllRows<{ detachment_id: string }>(
    () => admin.from('detachment_coverage_health').select('detachment_id'),
    1000,
    { tiebreak: 'detachment_id' },
  )
  const staleIds = snapRows.map((r) => r.detachment_id).filter((id) => !activeSet.has(id))
  for (let i = 0; i < staleIds.length; i += 50) {
    const chunk = staleIds.slice(i, i + 50)
    const { error } = await admin
      .from('detachment_coverage_health')
      .delete()
      .in('detachment_id', chunk)
    if (error) throw new Error(`coverage snapshot prune failed: ${error.message}`)
  }

  const counts: Record<CoverageHealth, number> = { green: 0, amber: 0, red: 0, grey: 0, pooled: 0 }
  for (const r of rows) counts[r.health]++
  return { ok: true, total: rows.length, counts, computedAt }
}
