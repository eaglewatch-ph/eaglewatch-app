import { clientBucket } from '@/lib/dashboard/role-home/fetchers/sa/scope'
export interface SoundoffClientStats {
  totalStores: number
  fullCount: number
  partialCount: number
  noneCount: number
}

/** On-duty-vs-IDOF coverage rollup for 'Other' detachments (from getSitesBoard). */
export interface OtherCoverage {
  total: number
  understaffed: number
}

export interface MergedStoresBoard extends SoundoffClientStats {
  /** null when the SA has no 'Other'-client detachments in the active scope. */
  other: OtherCoverage | null
}

/**
 * Aggregate the per-client sound-off stats (McDonald's / Planet Sports loaders)
 * and attach the 'Other'-client coverage rollup. Pure — no Supabase.
 */
export function mergeStoresBoard(
  soundoffResults: SoundoffClientStats[],
  otherCoverage: OtherCoverage | null,
): MergedStoresBoard {
  const summed = soundoffResults.reduce(
    (acc, r) => ({
      totalStores: acc.totalStores + r.totalStores,
      fullCount: acc.fullCount + r.fullCount,
      partialCount: acc.partialCount + r.partialCount,
      noneCount: acc.noneCount + r.noneCount,
    }),
    { totalStores: 0, fullCount: 0, partialCount: 0, noneCount: 0 },
  )
  return { ...summed, other: otherCoverage }
}

/**
 * Split the SA's scoped detachments into the ones the McDo/PS sound-off board covers and the ones the
 * client-agnostic "Other" coverage line covers. A detachment is "board" when a scoped McDo/PS store row
 * carries it, or when it is a head-client McDo/PS detachment (`headBoardDetachmentIds`): head scope adds
 * every detachment of the client, including ones with no store row (Planet Sports stores may not carry a
 * detachment_id), which must not leak into "Other". An ordinary SA's detachment-only assignment with no
 * store row still lands in Other, exactly as before. Pure.
 */
export function splitBoardDetachments(args: {
  stores: { clientName: string | null; detachmentId: string | null }[]
  detachmentIds: string[]
  headBoardDetachmentIds: string[]
}): { boardDetIds: string[]; otherDetIds: string[] } {
  const board = new Set<string>(args.headBoardDetachmentIds)
  for (const s of args.stores) {
    if (s.detachmentId && clientBucket(s.clientName) !== 'Other') board.add(s.detachmentId)
  }
  return {
    boardDetIds: [...board],
    otherDetIds: args.detachmentIds.filter((id) => !board.has(id)),
  }
}
