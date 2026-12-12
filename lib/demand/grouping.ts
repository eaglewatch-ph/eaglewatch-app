import type { Cluster, DetachmentRef, SupervisorAssignment } from './types'

export function clusterDetachments(
  detachments: DetachmentRef[],
  assignments: SupervisorAssignment[],
): Cluster[] {
  // SA anchoring is keyed on the *position* held on a detachment, not on
  // the employee's master employee_type. Some staff (e.g. supervisors who
  // were promoted to cover SA duties on specific stores) hold a "Security
  // Assistant" detachment_supervisors row while their employees.employee_type
  // is still 'supervisor'. Position-based anchoring catches both shapes.
  const saByDet = new Map<string, string>()
  const dcByDet = new Map<string, string>()
  for (const a of assignments) {
    if (a.position === 'Security Assistant') {
      if (!saByDet.has(a.detachment_id)) saByDet.set(a.detachment_id, a.employee_id)
    } else if (a.position === 'Detachment Commander') {
      if (!dcByDet.has(a.detachment_id)) dcByDet.set(a.detachment_id, a.employee_id)
    }
  }

  const clusterMap = new Map<
    string,
    { detachments: DetachmentRef[]; area: 'NCR' | 'Luzon' | 'Visayas' | 'Mindanao'; saEmployeeId: string | null }
  >()
  for (const d of detachments) {
    const sa = saByDet.get(d.id)
    const dc = dcByDet.get(d.id)
    const key = sa ? `sa:${sa}:${d.area}` : dc ? `dc:${dc}:${d.area}` : `det:${d.id}`
    const bucket = clusterMap.get(key) ?? { detachments: [], area: d.area, saEmployeeId: sa ?? null }
    bucket.detachments.push(d)
    clusterMap.set(key, bucket)
  }

  const clusters: Cluster[] = []
  for (const [key, { detachments: dets, area, saEmployeeId }] of clusterMap) {
    const sorted = [...dets].sort((a, b) => a.name.localeCompare(b.name))
    const clientNames = Array.from(
      new Set(sorted.map((d) => d.client_name).filter((n): n is string => !!n)),
    )
    // Pick the cluster's Work-Rest Ratio from the alphabetically-first
    // detachment so it stays stable as members are added/renamed. If the
    // chosen detachment has no ratio set, leave null and let derived
    // calculations skip (display "—").
    const workRestRatio = sorted[0]?.reliever_ratio ?? null
    clusters.push({
      key,
      detachmentIds: sorted.map((d) => d.id),
      label: sorted.map((d) => d.name).join(' / '),
      area,
      saEmployeeId,
      clientNames,
      workRestRatio,
    })
  }
  return clusters
}

/** The pool main of each detachment on the Demand chart's date.
 *  1. the row's stamped `pool_detachment_id` (the pool at compute time — past dates keep their historic pooling even
 *     after a link, ratio or termination change);
 *  2. else, TODAY only, the live parent when that main is loaded (launch day: rows are legacy, links already exist);
 *  3. else the detachment itself. */
export function makePoolOf(args: {
  stamps: ReadonlyMap<string, string | null>       // detachment id -> its snapshot row's pool_detachment_id
  isToday: boolean
  parentOf: ReadonlyMap<string, string | null>     // detachment id -> live parent_detachment_id
  loadedIds: ReadonlySet<string>
}): (id: string) => string {
  return (id) => {
    const stamped = args.stamps.get(id)
    if (stamped) return stamped
    if (args.isToday) {
      const parent = args.parentOf.get(id)
      if (parent && args.loadedIds.has(parent)) return parent
    }
    return id
  }
}

/** Clusters pools, not members: only each pool's MAIN is clustered (SA / DC anchoring, area, ratio), then its subs
 *  are appended to that cluster right after the main. A sub whose main is not in the list (or is itself pooled
 *  elsewhere) is treated as a main — a detachment is never dropped. */
export function clusterWithPools(
  detachments: DetachmentRef[],
  assignments: SupervisorAssignment[],
  poolOf: (id: string) => string,
): Cluster[] {
  const ids = new Set(detachments.map((d) => d.id))
  const isSub = (id: string) => {
    const main = poolOf(id)
    return main !== id && ids.has(main) && poolOf(main) === main
  }
  const subs = detachments.filter((d) => isSub(d.id)).sort((a, b) => a.name.localeCompare(b.name))
  const clusters = clusterDetachments(detachments.filter((d) => !isSub(d.id)), assignments)
  const subCount = new Map<string, number>()
  for (const sub of subs) {
    const main = poolOf(sub.id)
    const cluster = clusters.find((c) => c.detachmentIds.includes(main))
    if (!cluster) continue
    const added = subCount.get(cluster.key) ?? 0
    cluster.detachmentIds.splice(cluster.detachmentIds.indexOf(main) + 1 + added, 0, sub.id)
    subCount.set(cluster.key, added + 1)
  }
  for (const cluster of clusters) {
    const n = subCount.get(cluster.key)
    if (n) cluster.label = `${cluster.label} (+${n} sub)`
  }
  return clusters
}

/** The expanded per-member row's cluster. A sub (pooled into a main that is in the same cluster) is labelled
 *  "{sub} (pooled with {main})": its staff sits in the main's pool, so its own row is a breakdown, not a verdict. */
export function memberRowCluster(
  parent: Cluster,
  detId: string,
  detachmentsById: Map<string, DetachmentRef>,
  poolOf: (id: string) => string,
): Cluster {
  const det = detachmentsById.get(detId)
  const name = det?.name ?? detId
  const mainId = poolOf(detId)
  const isSub = mainId !== detId && parent.detachmentIds.includes(mainId)
  return {
    key: `${parent.key}::${detId}`,
    detachmentIds: [detId],
    label: isSub ? `${name} (pooled with ${detachmentsById.get(mainId)?.name ?? mainId})` : name,
    area: parent.area,
    saEmployeeId: parent.saEmployeeId,
    clientNames: det?.client_name ? [det.client_name] : [],
    workRestRatio: det?.reliever_ratio ?? parent.workRestRatio,
  }
}
