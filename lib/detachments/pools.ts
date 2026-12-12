// Pools (spec §3): a main + its live subs, or one unlinked detachment. pool id = the main's id.
// Membership is CURRENT state — past-date views use the stamped demand_snapshots.pool_detachment_id instead.
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

// ds_count / ns_count / start_date feed countLedgerForStore (the saved-count stand-in of every pool reader); REQUIRED on the
// row type so a reader that builds a PoolMemberRow without them fails typecheck.
export const POOL_MEMBER_SELECT = 'id, name, parent_detachment_id, status, end_date, reliever_ratio, ds_count, ns_count, start_date' as const
export type PoolMemberRow = {
  id: string; name: string; parent_detachment_id: string | null
  status: string; end_date: string | null; reliever_ratio: string | null
  ds_count: number | null; ns_count: number | null; start_date: string | null
}
export type Pool = { mainId: string; mainName: string; memberIds: string[]; subIds: string[]; relieverRatio: string | null }

export function isLiveDetachment(r: Pick<PoolMemberRow, 'status' | 'end_date'>, today: string): boolean {
  return r.status !== 'terminated' && (r.end_date === null || r.end_date >= today)
}

export function groupPools(rows: readonly PoolMemberRow[], today: string): { pools: Map<string, Pool>; poolOf: Map<string, string> } {
  const byId = new Map(rows.map((r) => [r.id, r]))
  const poolOf = new Map<string, string>()
  for (const r of rows) {
    if (!isLiveDetachment(r, today)) continue
    const parent = r.parent_detachment_id ? byId.get(r.parent_detachment_id) : undefined
    poolOf.set(r.id, parent && isLiveDetachment(parent, today) ? parent.id : r.id)
  }
  const pools = new Map<string, Pool>()
  // Deterministic order: the same pool lists its subs identically whatever ids the caller had in scope.
  const ordered = [...rows].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
  for (const r of ordered) {
    const mainId = poolOf.get(r.id)
    if (!mainId) continue
    const main = byId.get(mainId)!
    const p = pools.get(mainId) ?? { mainId, mainName: main.name, memberIds: [mainId], subIds: [], relieverRatio: main.reliever_ratio }
    if (r.id !== mainId) {
      p.memberIds.push(r.id)
      p.subIds.push(r.id)
    }
    pools.set(mainId, p)
  }
  return { pools, poolOf }
}

/** Is a linked sub actually counted with its main right now? Asks groupPools itself, so the page and every pooled read agree.
 *  A sub keeps parent_detachment_id after its main (or itself) ends, but then it stands alone. */
export type PoolStanding = 'pooled' | 'main-ended' | 'self-ended'
export function poolStandingWithParent(self: PoolMemberRow, parent: PoolMemberRow, today: string): PoolStanding {
  if (groupPools([self, parent], today).poolOf.get(self.id) === parent.id) return 'pooled'
  return isLiveDetachment(self, today) ? 'main-ended' : 'self-ended'
}

/** Resolves the pools touching `detIds`: fetches each id's row, its main, and ALL of that main's subs — also
 *  ones outside `detIds` (they feed COUNTS only, spec §8; callers keep their own id set for rows and writes).
 *  Throws on any read error (selectAllInChunks / fetchAllRows propagate PostgREST errors). */
export async function resolvePools(
  supabase: any, // eslint-disable-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  detIds: string[],
  today: string,
): Promise<{ pools: Map<string, Pool>; poolOf: Map<string, string>; rowsById: Map<string, PoolMemberRow> }> {
  const ids = Array.from(new Set(detIds))
  const first = await selectAllInChunks<PoolMemberRow>(ids, (chunk) =>
    supabase.from('detachments').select(POOL_MEMBER_SELECT).in('id', chunk))
  const mainIds = Array.from(new Set(first.map((r) => r.parent_detachment_id ?? r.id)))
  const [mains, subs] = await Promise.all([
    selectAllInChunks<PoolMemberRow>(mainIds, (chunk) =>
      supabase.from('detachments').select(POOL_MEMBER_SELECT).in('id', chunk)),
    selectAllInChunks<PoolMemberRow>(mainIds, (chunk) =>
      supabase.from('detachments').select(POOL_MEMBER_SELECT).in('parent_detachment_id', chunk)),
  ])
  const rowsById = new Map<string, PoolMemberRow>()
  for (const r of [...first, ...mains, ...subs]) rowsById.set(r.id, r)
  const { pools, poolOf } = groupPools([...rowsById.values()], today)
  return { pools, poolOf, rowsById }
}

export type PoolVisibility = 'full' | 'sub-only'
/** §8: `null` = admin (sees everything). Otherwise the viewer's whole accessible set (not just the page filter).
 *  Only meaningful for a pool the viewer reaches (main or a sub in the set): a pool they do not reach at all also
 *  reads 'sub-only'. Admin-preview must pass the PREVIEWED user's accessible set, never null. */
export function poolVisibility(pool: Pool, viewerAccessibleIds: ReadonlySet<string> | null): PoolVisibility {
  if (viewerAccessibleIds === null) return 'full'
  return viewerAccessibleIds.has(pool.mainId) ? 'full' : 'sub-only'
}
