// Placement's hiring need, computed per DEMAND-CHART CLUSTER of POOLS (spec §4, §6.2).
// Lives outside data.ts (which is 'server-only' and builds the Supabase client) so it can be tested with a fake db.
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { clusterDetachments } from '@/lib/demand/grouping'
import { combineAtoms } from '@/lib/demand/relievers'
import type { PoolAtom } from '@/lib/demand/pool-inputs'
import type { DetachmentRef, SupervisorAssignment } from '@/lib/demand/types'
import { getCoverageForDetachments } from '@/lib/detachments/coverage'
import { groupPools, type PoolMemberRow } from '@/lib/detachments/pools'
import { needFromPoolFigures, type NeedResult } from './need'

// Every PoolMemberRow field must be selected: isLiveDetachment drops a row whose end_date is undefined.
type DetRow = PoolMemberRow & {
  area: string | null
  clients: { name: string | null } | Array<{ name: string | null }> | null
}
type AssignRow = { detachment_id: string; employee_id: string; position: string | null }

const NO_NEED: NeedResult = { need: 0, regularGap: 0, relieverGap: 0, source: 'none' }

/**
 * Need per detachment, computed at the cluster level over POOLS. A pool is a main + its live subs (one unlinked
 * detachment is a pool of one); only each pool's MAIN is clustered (SA/DC + area, via clusterDetachments), the
 * cluster's pool atoms are combined and reliever demand is floored ONCE (combineAtoms — matching the demand
 * chart). Every geocoded site of a cluster — main OR sub — gets that cluster's combined NeedResult, so a sub's map
 * pin shows its main's cluster need, also when the main itself has no coordinates.
 */
export async function computeClusterNeeds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  supabase: any,
  geocodedIds: string[],
  today: string,
): Promise<{
  needById: Map<string, NeedResult>
  clusterByDet: Map<string, { key: string; memberNames: string[] }>
}> {
  const needById = new Map<string, NeedResult>()
  // Cluster membership per geocoded det — the Placement Finder groups same-cluster sites (one consolidated
  // detachment) into a single card.
  const clusterByDet = new Map<string, { key: string; memberNames: string[] }>()
  if (geocodedIds.length === 0) return { needById, clusterByDet }

  // a) ALL active detachments (for pooling + clustering) and the supervisor assignments. Paged: PostgREST caps a response at 1,000 rows.
  const [rows, assigns] = await Promise.all([
    fetchAllRows<DetRow>(() =>
      supabase.from('detachments')
        .select('id, name, area, status, end_date, parent_detachment_id, reliever_ratio, clients!client_id(name)')
        .in('status', [...DETACHMENT_ACTIVE_STATUSES])),
    fetchAllRows<AssignRow>(() =>
      supabase.from('detachment_supervisors').select('detachment_id, employee_id, position')),
  ])
  const { pools } = groupPools(rows, today)
  const nameById = new Map(rows.map((r) => [r.id, r.name]))
  // refs = pool MAINS only (a sub is clustered through its main).
  const refs: DetachmentRef[] = rows
    .filter((d) => pools.has(d.id))
    .map((d) => {
      const client = Array.isArray(d.clients) ? (d.clients[0] ?? null) : d.clients
      return {
        id: d.id, name: d.name ?? '', area: d.area, reliever_ratio: d.reliever_ratio, client_name: client?.name ?? null,
      } as unknown as DetachmentRef
    })
  // clusterDetachments anchors on `position` (+ detachment_id/employee_id) only, so employee_type is unused here.
  const assignments = assigns.map((r) => ({
    detachment_id: r.detachment_id, employee_id: r.employee_id, position: r.position,
  })) as unknown as SupervisorAssignment[]

  const clusters = clusterDetachments(refs, assignments)
  const geo = new Set(geocodedIds)
  // A cluster matters when any member OR any member's sub is geocoded (a geocoded sub under an ungeocoded main
  // would otherwise lose its need).
  const relevant = clusters.filter((c) =>
    c.detachmentIds.some((id) => geo.has(id) || (pools.get(id)?.subIds ?? []).some((s) => geo.has(s))))
  const mainIds = [...new Set(relevant.flatMap((c) => c.detachmentIds))]
  if (mainIds.length === 0) return { needById, clusterByDet }

  // b) Live pooled inputs for each cluster main, then combine per cluster.
  const cov = await getCoverageForDetachments(supabase, mainIds, today, { withRelievers: true })
  for (const c of relevant) {
    const atoms = c.detachmentIds
      .map((id) => { const e = cov.get(id); return e && e.kind === 'own' ? e.atom : undefined })
      .filter((a): a is PoolAtom => !!a)
    const need: NeedResult = atoms.length ? needFromPoolFigures(combineAtoms(atoms, c.workRestRatio)) : NO_NEED
    const members = c.detachmentIds.flatMap((id) => [id, ...(pools.get(id)?.subIds ?? [])])
    const memberNames = members.map((id) => nameById.get(id) ?? '').filter(Boolean)
    for (const id of members) {
      if (!geo.has(id)) continue
      needById.set(id, need)
      clusterByDet.set(id, { key: c.key, memberNames })
    }
  }
  return { needById, clusterByDet }
}
