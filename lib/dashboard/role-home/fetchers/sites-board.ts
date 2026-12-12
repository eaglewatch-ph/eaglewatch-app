import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getCoverageForDetachments, coverageHealth, type CoverageHealth, type CoverageEntry } from '@/lib/detachments/coverage'

export type SiteHealth = {
  id: string
  name: string
  authorized: number
  onDuty: number
  health: CoverageHealth
  gap: number
  /** Name of the main when this site is a pooled sub (health === 'pooled'), else null. */
  pooledWith: string | null
}
export type SitesBoard = { sites: SiteHealth[]; understaffedCount: number; total: number }

/** Pure: classify each site and count understaffed (gap>0).
 *  An `own` entry (a main, or an unlinked site) is judged on its figures — the POOL's for a main. A `pooled` entry
 *  (a sub) never gets a verdict: it shows only ITS OWN posts and staff plus "pooled with <main>", and is not
 *  counted understaffed (the pool is counted once, at its main). Spec §8: the entry's `pool` figures are never read
 *  here, so a viewer who reaches only the sub can never see the pool's numbers. */
export function summarizeSitesBoard(
  rows: { id: string; name: string; entry: CoverageEntry }[],
): SitesBoard {
  const sites: SiteHealth[] = rows.map(({ id, name, entry }) => {
    if (entry.kind === 'pooled') {
      return { id, name, authorized: entry.own.authorized, onDuty: entry.own.onDuty, health: 'pooled', gap: 0, pooledWith: entry.mainName }
    }
    const { health, gap } = coverageHealth(entry.authorized, entry.onDuty)
    return { id, name, authorized: entry.authorized, onDuty: entry.onDuty, health, gap, pooledWith: null }
  })
  const understaffedCount = sites.filter((s) => s.gap > 0).length
  return { sites, understaffedCount, total: sites.length }
}

/** Reader: pooled coverage for the supervisor's detachments → board. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getSitesBoard(
  supabase: any,
  dets: { id: string; name: string }[],
): Promise<SitesBoard> {
  const detIds = dets.map((d) => d.id)
  if (detIds.length === 0) return { sites: [], understaffedCount: 0, total: 0 }
  const cov = await getCoverageForDetachments(supabase, detIds, getRequestTodayPHT())
  const rows = dets.map((d) => ({
    id: d.id,
    name: d.name,
    // A requested id always has an entry; the fallback only guards a short result.
    entry: cov.get(d.id) ?? ({ kind: 'own', detachmentId: d.id, mainId: d.id, memberIds: [d.id], subIds: [], authorized: 0, onDuty: 0, incoming: 0 } satisfies CoverageEntry),
  }))
  return summarizeSitesBoard(rows)
}
