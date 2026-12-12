// lib/showcase/pool-authorized.ts
// Pure total behind the public showcase's "Guards deployed": the IDOF authorized headcount for today,
// summed over POOLS (a main + its live subs count once, at the §4 pooled per-shift clamp).
import { groupPools, type PoolMemberRow } from '@/lib/detachments/pools'
import { authorizedTodayFromIdofs } from '@/lib/detachments/coverage'
import { countLedgerForStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { buildPoolAtom } from '@/lib/demand/pool-inputs'
import type { IdofEntry } from '@/types/master-lists'

/** `rows` = every ACTIVE detachment (POOL_MEMBER_SELECT columns); `idofRows` = their IDOF lines (any dates — filtered
 *  per day inside). `covered` = ids a PERMANENT IDOF covers, date-free (loadPermanentCoverage): case (b), because the
 *  caller's IDOF read is date-filtered. Each member's rows go through countLedgerForStore, so a saved-count store adds its
 *  saved count to its pool. Staff are left empty: this is the authorized total only. */
export function sumPoolAuthorized(rows: readonly PoolMemberRow[], idofRows: readonly IdofEntry[], today: string, covered: ReadonlySet<string>): number {
  const { pools, poolOf } = groupPools(rows, today)
  const realByDet = new Map<string, IdofEntry[]>()
  for (const r of idofRows) {
    const id = (r as IdofEntry & { detachment_id: string | null }).detachment_id
    if (!id) continue
    const list = realByDet.get(id)
    if (list) list.push(r)
    else realByDet.set(id, [r])
  }
  const idofByDet = new Map<string, IdofEntry[]>()
  for (const d of rows) {
    idofByDet.set(d.id, countLedgerForStore(realByDet.get(d.id) ?? [], { id: d.id, ds_count: d.ds_count, ns_count: d.ns_count, status: d.status, start_date: d.start_date }, covered.has(d.id)))
  }
  let total = 0
  for (const [mainId, pool] of pools) {
    const atom = buildPoolAtom({
      mainId,
      memberIds: pool.memberIds,
      relieverRatio: pool.relieverRatio,
      idofRows: pool.memberIds.flatMap((m) => idofByDet.get(m) ?? []),
      staff: [],
      overdueIds: new Set(),
      mainOfficeId: null,
      today,
    })
    total += atom.regDs + atom.regNs + atom.augDs + atom.augNs
  }
  // An active row that is in no pool (past its end_date, not yet terminated) keeps counting its own posts, as before.
  for (const r of rows) {
    if (!poolOf.has(r.id)) total += authorizedTodayFromIdofs(idofByDet.get(r.id) ?? [], today)
  }
  return total
}
