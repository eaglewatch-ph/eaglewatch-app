// Pure assembly of the detachment page's Manpower Roster Computation matrix on POOLS (spec §4/§6.2/§8).
// The panel fetches; this file decides which rows feed the matrix and which builder mode applies, then hands them
// to buildRosterMatrix (the roster's builder, so one formula everywhere).
//   main / unlinked / terminated -> a 'full' pool: every live member's permanent lines and staff pool in.
//   sub                          -> 'sub-only': the sub's OWN rows and staff only, no verdict, link to the main.
import type { IdofEntry } from '@/types/master-lists'
import type { StaffRow } from '@/lib/staffing/on-duty'
import type { Pool, PoolMemberRow } from '@/lib/detachments/pools'
import type { SavedCountStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { buildRosterMatrix, type RosterPoolInput } from '@/app/dashboard/supervisors-portal/roster/build-matrix'
import type { ManpowerMatrixData } from '@/app/dashboard/supervisors-portal/roster/ManpowerMatrix'

export type ResolvedPools = {
  pools: Map<string, Pool>
  poolOf: Map<string, string>
  rowsById: Map<string, PoolMemberRow>
}

/** The pool this detachment's page belongs to, if it is a live member of one; `isSub` when it is not the main. */
function poolFor(detachmentId: string, resolved: ResolvedPools): { pool: Pool; isSub: boolean } | null {
  const mainId = resolved.poolOf.get(detachmentId)
  const pool = mainId ? resolved.pools.get(mainId) : undefined
  return pool ? { pool, isSub: mainId !== detachmentId } : null
}

/** Whose idof_entries and employees the matrix reads: a main its whole pool, anything else only itself. */
export function panelMemberIds(detachmentId: string, resolved: ResolvedPools): string[] {
  const p = poolFor(detachmentId, resolved)
  return p && !p.isSub ? p.pool.memberIds : [detachmentId]
}

export function buildPanelMatrix(args: {
  detachmentId: string
  resolved: ResolvedPools
  idofRows: IdofEntry[]            // rows of panelMemberIds (extra rows are ignored)
  /** Ids (of panelMemberIds) a PERMANENT IDOF covers, date-free (loadPermanentCoverage): the page's reads of other members are date-filtered. */
  permanentCovered: ReadonlySet<string>
  staff: StaffRow[]
  overdueIds: ReadonlySet<string>
  mainOfficeId: string | null
  today: string
}): { matrix: ManpowerMatrixData; mainLink: { id: string; name: string } | null } {
  const { detachmentId, resolved, idofRows, permanentCovered, staff, overdueIds, mainOfficeId, today } = args
  const storesOf = (ids: string[]): Map<string, SavedCountStore> => {
    const m = new Map<string, SavedCountStore>()
    for (const id of ids) {
      const r = resolved.rowsById.get(id)
      if (r) m.set(id, { id, ds_count: r.ds_count, ns_count: r.ns_count, status: r.status, start_date: r.start_date })
    }
    return m
  }
  const detNames = new Map<string, string>()
  for (const r of resolved.rowsById.values()) detNames.set(r.id, r.name)
  const own = resolved.rowsById.get(detachmentId)
  const found = poolFor(detachmentId, resolved)
  const common = { detNames, overdueIds, mainOfficeId, today, relieverPositionGuardIds: new Set<string>() as ReadonlySet<string> }

  if (found?.isSub) {
    const { pool } = found
    const ownRatio = own?.reliever_ratio ?? null
    // The main's rows and staff never enter a sub's page payload: filter to the sub itself.
    const input: RosterPoolInput = {
      mainId: pool.mainId, mainName: pool.mainName, memberIds: [detachmentId], subIds: [detachmentId],
      relieverRatio: pool.relieverRatio, visibility: 'sub-only',
      idofRows: idofRows.filter((r) => r.detachment_id === detachmentId),
      staff: staff.filter((s) => s.detachment_id === detachmentId),
      subRatios: { [detachmentId]: ownRatio },
      stores: storesOf([detachmentId]), covered: permanentCovered,
    }
    return {
      matrix: buildRosterMatrix({ ...common, pools: [input], scopeIds: new Set([detachmentId]), displayRatio: ownRatio }),
      mainLink: { id: pool.mainId, name: pool.mainName },
    }
  }

  // Main, unlinked, or terminated (no pool): the admin sees the full pool. scopeIds is this page only, so a sub's
  // lines are labelled generically (the page's own IDOF list shows this detachment's lines only).
  const memberIds = found ? found.pool.memberIds : [detachmentId]
  const ratio = found ? found.pool.relieverRatio : own?.reliever_ratio ?? null
  const members = new Set(memberIds)
  const input: RosterPoolInput = {
    mainId: found ? found.pool.mainId : detachmentId,
    mainName: found ? found.pool.mainName : own?.name ?? '',
    memberIds, subIds: found ? found.pool.subIds : [],
    relieverRatio: ratio, visibility: 'full',
    idofRows: idofRows.filter((r) => members.has(r.detachment_id)),
    staff: staff.filter((s) => s.detachment_id !== null && members.has(s.detachment_id)),
    stores: storesOf(memberIds), covered: permanentCovered,
  }
  return {
    matrix: buildRosterMatrix({ ...common, pools: [input], scopeIds: new Set([detachmentId]), displayRatio: ratio }),
    mainLink: null,
  }
}
