// Pure proposal overlay for the SA territory map: applies a draft proposal's
// moves on top of the current classified stores and reports what is stale,
// unresolved, unchanged or unusable. No clock, no I/O. The overlay output is
// ordinary `ClassifiedStore[]`, so `computeTerritoryStats` and the map view-model
// run on it unchanged.

import type { SaStatsRow, TerritoryStats } from './stats'
import type { ClassifiedStore, StoreAssignee } from './types'

/** One proposal row (`sa_territory_proposal_rows`), camelCased. Plain data. */
export interface ProposalRow {
  detachmentId: string
  /** Target SA when known; wins over the label. */
  proposedEmployeeId: string | null
  /** Free-text "SA not in the app yet"; only used while `proposedEmployeeId` is null. */
  proposedSaLabel: string | null
  /** The store's clean state when the row was written: `[]` or `[one employee id]`. */
  baseEmployeeIds: string[]
}

export interface ProposalMove {
  detachmentId: string
  from: StoreAssignee
  to: StoreAssignee
}

export interface ProposalOverlay {
  /** Same stores in the same order, with proposed assignees applied. */
  stores: ClassifiedStore[]
  /** Stores whose SA differs from current after the overlay. */
  movedStoreIds: string[]
  moves: ProposalMove[]
  /** Rows whose store's current clean state no longer equals `baseEmployeeIds` (still overlaid). */
  staleRows: ProposalRow[]
  /** Label-only rows: no employee yet (drawn as TBD; apply refuses). */
  unresolvedRows: ProposalRow[]
  /** Rows proposing what the store already has. */
  noChangeRows: ProposalRow[]
  /** Moves whose target SA is no longer in the pickable set (left the SA role or inactive): still overlaid, but to be re-pointed or removed. */
  unavailableTargetRows: ProposalRow[]
  /** Rows on a needs-review store: never overlaid, never applyable. */
  reviewRows: ProposalRow[]
  /** Rows whose store is not in the current (eligible) set. */
  ineligibleRows: ProposalRow[]
}

/** A store's current clean state as an employee-id list; null when not clean (needs review). */
function cleanState(c: ClassifiedStore): string[] | null {
  if (c.store.needsReview || c.assignee.kind === 'needs_review') return null
  return c.assignee.kind === 'sa' ? [c.assignee.employeeId] : []
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return set.size === new Set(b).size && b.every((id) => set.has(id))
}

function proposedAssignee(row: ProposalRow): StoreAssignee | null {
  if (row.proposedEmployeeId) return { kind: 'sa', employeeId: row.proposedEmployeeId }
  const label = row.proposedSaLabel?.trim()
  return label ? { kind: 'label', label } : null
}

function sameAssignee(a: StoreAssignee, b: StoreAssignee): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'sa' && b.kind === 'sa') return a.employeeId === b.employeeId
  if (a.kind === 'label' && b.kind === 'label') return a.label === b.label
  return true
}

/**
 * `availableSaIds` = the SAs a store can still move to (the editor's pickable list); omit it to skip the availability check.
 */
export function overlayProposal(
  current: readonly ClassifiedStore[],
  rows: readonly ProposalRow[],
  availableSaIds?: ReadonlySet<string>,
): ProposalOverlay {
  const byStore = new Map<string, ClassifiedStore>()
  for (const c of current) byStore.set(c.store.detachmentId, c)

  // One row per store (the table's primary key); if a caller passes two, the last wins.
  const latest = new Map<string, ProposalRow>()
  for (const r of rows) latest.set(r.detachmentId, r)

  const out: ProposalOverlay = {
    stores: [],
    movedStoreIds: [],
    moves: [],
    staleRows: [],
    unresolvedRows: [],
    noChangeRows: [],
    unavailableTargetRows: [],
    reviewRows: [],
    ineligibleRows: [],
  }
  const applied = new Map<string, StoreAssignee>()

  for (const r of latest.values()) {
    const c = byStore.get(r.detachmentId)
    if (!c) {
      out.ineligibleRows.push(r)
      continue
    }
    const base = cleanState(c)
    if (base === null) {
      out.reviewRows.push(r)
      continue
    }
    const to = proposedAssignee(r)
    if (!to) continue // an empty row (the table forbids it); nothing to draw
    if (!sameSet(base, r.baseEmployeeIds)) out.staleRows.push(r)
    if (!r.proposedEmployeeId) out.unresolvedRows.push(r)
    if (sameAssignee(c.assignee, to)) {
      out.noChangeRows.push(r)
      continue
    }
    if (r.proposedEmployeeId && availableSaIds && !availableSaIds.has(r.proposedEmployeeId)) out.unavailableTargetRows.push(r)
    applied.set(r.detachmentId, to)
    out.movedStoreIds.push(r.detachmentId)
    out.moves.push({ detachmentId: r.detachmentId, from: c.assignee, to })
  }

  out.stores = current.map((c) => {
    const to = applied.get(c.store.detachmentId)
    if (!to) return c
    return {
      assignee: to,
      store: { ...c.store, saEmployeeIds: to.kind === 'sa' ? [to.employeeId] : [] },
    }
  })
  return out
}

// ---------------------------------------------------------------------------
// Stats deltas ("stats with deltas" in the editor)
// ---------------------------------------------------------------------------

export interface NumberDelta {
  current: number | null
  proposed: number | null
  /** proposed - current; null when either side is unknown. */
  delta: number | null
}

export interface SaStatsDeltaRow {
  key: string
  assignee: SaStatsRow['assignee']
  name: string
  storeCount: { current: number; proposed: number; delta: number }
  avgKm: NumberDelta
  maxKm: NumberDelta
  /** Store count or either km figure differs. */
  changed: boolean
}

export interface TerritoryStatsDelta {
  rows: SaStatsDeltaRow[]
  unassigned: { current: number; proposed: number; delta: number }
  needsReview: { current: number; proposed: number; delta: number }
  total: { current: number; proposed: number; delta: number }
}

const EPS = 1e-9

const numDelta = (current: number | null, proposed: number | null): NumberDelta => ({
  current,
  proposed,
  delta: current === null || proposed === null ? null : proposed - current,
})

const countDelta = (current: number, proposed: number) => ({ current, proposed, delta: proposed - current })

const kmChanged = (d: NumberDelta): boolean =>
  d.delta !== null ? Math.abs(d.delta) > EPS : d.current !== d.proposed

/** Per-SA difference between two stats results (typically current vs the proposal overlay). */
export function statsDelta(currentStats: TerritoryStats, proposedStats: TerritoryStats): TerritoryStatsDelta {
  const before = new Map(currentStats.rows.map((r) => [r.key, r]))
  const after = new Map(proposedStats.rows.map((r) => [r.key, r]))
  const keys = new Set([...before.keys(), ...after.keys()])

  const rows: SaStatsDeltaRow[] = []
  for (const key of keys) {
    const cur = before.get(key)
    const prop = after.get(key)
    const ref = (prop ?? cur)!
    const avgKm = numDelta(cur?.avgKm ?? null, prop?.avgKm ?? null)
    const maxKm = numDelta(cur?.maxKm ?? null, prop?.maxKm ?? null)
    const storeCount = countDelta(cur?.storeCount ?? 0, prop?.storeCount ?? 0)
    rows.push({
      key,
      assignee: ref.assignee,
      name: ref.name,
      storeCount,
      avgKm,
      maxKm,
      changed: storeCount.delta !== 0 || kmChanged(avgKm) || kmChanged(maxKm),
    })
  }
  rows.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key))

  return {
    rows,
    unassigned: countDelta(currentStats.unassigned.storeCount, proposedStats.unassigned.storeCount),
    needsReview: countDelta(currentStats.needsReview.count, proposedStats.needsReview.count),
    total: countDelta(currentStats.total.storeCount, proposedStats.total.storeCount),
  }
}
