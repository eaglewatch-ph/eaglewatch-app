import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { resolveLoaderClients } from '@/lib/dashboard/role-home/fetchers/sa/clients'
import { buildSoundoffPageData } from '@/app/dashboard/reports/securityassistant/_shared/soundoff-page-data'
import { getSitesBoard } from '@/lib/dashboard/role-home/fetchers/sites-board'
import { mergeStoresBoard, splitBoardDetachments } from '@/lib/dashboard/role-home/fetchers/sa/stores-board-merge'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { OtherCoverage } from '@/lib/dashboard/role-home/fetchers/sa/stores-board-merge'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { SaSoundoffNewPill } from './SaSoundoffNewPill'

/**
 * Per-client sound-off board: tallies Full / Partial / None stores across the
 * SA's assigned clients for today. Uses resolveLoaderClients to determine which
 * loader-backed clients to call (McDonalds and/or Planet Sports). 'Other'
 * detachments use the client-agnostic getSitesBoard for on-duty-vs-IDOF coverage.
 *
 * NOTE (preview limitation): in ?preview mode buildSoundoffPageData resolves
 * scope from the viewer's userId (super-admin's full client scope), not the
 * subject SA's assigned stores — acceptable for super-admin QA.
 */
export default async function StoresBoardCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const clientFilter = ctx.sa?.clientFilter ?? 'all'
  const availableClients = ctx.sa?.clients ?? []
  const clientsToLoad = resolveLoaderClients(clientFilter, availableClients)

  // McDo/PS detachment ids (store-derived + head-client ones) and, by exclusion, the Other ids.
  const { boardDetIds: mcdoPsDetIdList, otherDetIds } = splitBoardDetachments({
    stores: ctx.sa?.stores ?? [],
    detachmentIds: ctx.detachmentIds,
    headBoardDetachmentIds: ctx.sa?.headBoardDetachmentIds ?? [],
  })

  // Include Other coverage only when the filter encompasses it and there are dets.
  const includeOther =
    (clientFilter === 'all' || clientFilter === 'Other') && otherDetIds.length > 0

  // Run the sound-off loader(s) and the Other coverage fetch concurrently.
  const dateStr = getRequestTodayPHT()
  const [soundoffResults, otherBoard] = await Promise.all([
    Promise.all(
      clientsToLoad.map((clientName) =>
        buildSoundoffPageData({
          supabase,
          clientName,
          userId: ctx.viewerUserId,
          isAdmin: ctx.sa?.viewerIsAdmin ?? false,
          isSA: ctx.sa?.viewerIsSa ?? false,
          headClientIds: ctx.sa?.headClientIds ?? [],
          dateStr,
          includeGroups: false,   // stats only — skip the load_store_groups round trip
        }),
      ),
    ),
    includeOther
      ? // name:'' is fine — we only read board.total / board.understaffedCount,
        // never the per-site `sites` array (the only place name would surface).
        getSitesBoard(supabase, otherDetIds.map((id) => ({ id, name: '' })))
      : Promise.resolve(null),
  ])

  const otherCoverage: OtherCoverage | null =
    otherBoard !== null
      ? { total: otherBoard.total, understaffed: otherBoard.understaffedCount }
      : null

  const soundoffStats = soundoffResults.map((r) => ({
    totalStores: r.stats.totalStores,
    fullCount: r.stats.fullCount,
    partialCount: r.stats.partialCount,
    noneCount: r.stats.noneCount,
  }))

  const merged = mergeStoresBoard(soundoffStats, otherCoverage)

  // --- Render: Other-only ---
  if (merged.totalStores === 0 && merged.other) {
    const { total, understaffed } = merged.other
    return (
      <CardShell
        cardKey="sa-stores-board"
        title="My stores"
        subtitle="sites understaffed (on-duty vs IDOF)"
        heroNum={understaffed}
        severity={understaffed > 0 ? 'danger' : 'ok'}
      >
        {/* No sound-off pill here: this branch shows on-duty-vs-IDOF coverage,
            which is driven by employee status — NOT by new guard sound-offs. */}
        <p className="text-sm text-gray-600 py-1">
          <span className="font-semibold">{total}</span> sites
          {' · '}
          <span className="font-semibold text-red-700">{understaffed}</span> understaffed
        </p>
      </CardShell>
    )
  }

  // --- Render: sound-off clients present (with optional Other line) ---
  if (merged.totalStores > 0) {
    const { totalStores, fullCount, partialCount, noneCount } = merged
    const severity = noneCount > 0 ? 'danger' : partialCount > 0 ? 'warn' : 'ok'

    // viewAllHref: link to the first loaded client's board
    const firstClient = clientsToLoad[0]
    const viewAllHref =
      firstClient === 'McDonalds'
        ? '/dashboard/reports/securityassistant/mcdonalds/soundoff'
        : '/dashboard/reports/securityassistant/planet-sports/soundoff'

    return (
      <CardShell
        cardKey="sa-stores-board"
        title="My stores"
        subtitle="stores with no guard on duty now"
        heroNum={noneCount}
        severity={severity}
        viewAllHref={viewAllHref}
      >
        {/* Scope the "N new sound-offs" count to the McDo/PS detachments whose
            Full/Partial/None board this card shows — the dets that refreshing
            actually updates (Other dets, if any, appear only as a coverage line). */}
        <SaSoundoffNewPill detachmentIds={mcdoPsDetIdList} />
        <p className="text-sm text-gray-600 py-1">
          Full{' '}
          <span className="font-semibold text-green-700">{fullCount}</span>
          {' · '}
          Partial{' '}
          <span className="font-semibold text-amber-700">{partialCount}</span>
          {' · '}
          None{' '}
          <span className="font-semibold text-red-700">{noneCount}</span>
          {' of '}
          <span className="font-semibold">{totalStores}</span>
        </p>
        {merged.other && (
          <p className="text-sm text-gray-600 py-1">
            Other:{' '}
            <span className="font-semibold">{merged.other.total}</span> sites
            {' · '}
            <span className="font-semibold text-red-700">{merged.other.understaffed}</span>{' '}
            understaffed
          </p>
        )}
      </CardShell>
    )
  }

  // --- Render: truly empty safety net (no stores, no Other dets) ---
  return (
    <CardShell cardKey="sa-stores-board" title="My stores" subtitle="per-store coverage">
      <p className="text-sm text-gray-400 py-1">No stores assigned.</p>
    </CardShell>
  )
}
