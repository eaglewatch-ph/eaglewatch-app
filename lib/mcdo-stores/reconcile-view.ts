// Pure view logic for the Reconcile page: status pills, linked-row flags, filters and the summary tallies.
// No React, no I/O - the client component and the unit tests share it.
import { STATUS_LABELS } from '@/lib/detachments/filter'
import { isActiveDetachmentStatus, type GuardCoverage } from '@/lib/mcdo-stores/coverage'
import type {
  ReconRow, LinkedRow, ClassifiedRow, StoreLite, DetachmentLite, ReconClassification,
} from '@/app/dashboard/reports/securityassistant/mcdonalds/stores/reconcile/types'

// ── Status ──────────────────────────────────────────────────────────────────

export type StatusTone = 'active' | 'terminated' | 'other'

/** Plain-words status for a detachment: both deployable statuses read "Active" (the exact one is the hover text). */
export function statusPill(status: string): { label: string; tone: StatusTone; detail: string } {
  const detail = (STATUS_LABELS as Record<string, string>)[status] ?? status
  if (isActiveDetachmentStatus(status)) return { label: 'Active', tone: 'active', detail }
  if (status === 'terminated') return { label: 'Terminated', tone: 'terminated', detail }
  return { label: detail.charAt(0).toUpperCase() + detail.slice(1).replace(/_/g, ' '), tone: 'other', detail }
}

export type StatusFilter = 'active' | 'terminated' | 'all'
export const STATUS_FILTER_LABELS: Record<StatusFilter, string> = { active: 'Active', terminated: 'Terminated / other', all: 'All statuses' }

export function matchesStatus(status: string, f: StatusFilter): boolean {
  if (f === 'all') return true
  return f === 'active' ? isActiveDetachmentStatus(status) : !isActiveDetachmentStatus(status)
}

// ── Guards ──────────────────────────────────────────────────────────────────

export type GuardsFilter = '' | 'posted' | 'on_shift' | 'none'
export const GUARDS_FILTER_LABELS: Record<Exclude<GuardsFilter, ''>, string> = {
  posted: 'Has guard posted',
  on_shift: 'On shift now',
  none: 'No guard posted',
}

export function matchesGuards(c: GuardCoverage, f: GuardsFilter): boolean {
  // Unknown figures never match a guard filter (they are not zero).
  if (c.unavailable) return f === ''
  if (f === 'posted') return c.posted > 0
  if (f === 'on_shift') return c.onShift > 0
  if (f === 'none') return c.posted === 0
  return true
}

/** The red flag: a detachment that is not active but still has guards posted to it. */
export function isTerminatedWithGuards(status: string, c: GuardCoverage): boolean {
  return !c.unavailable && !isActiveDetachmentStatus(status) && c.posted > 0
}

// ── Linked-row flags ────────────────────────────────────────────────────────

export type LinkedFlag = 'closed_active' | 'terminated_open'
export type FlagFilter = '' | LinkedFlag
export const LINKED_FLAG_LABELS: Record<LinkedFlag, string> = {
  closed_active: 'Store closed in ROG chart but detachment still active',
  terminated_open: 'Detachment terminated but store open',
}

/** The one action-needed flag a linked pair carries, if any. `severe` = guards are still posted there. */
export function linkedFlag(row: Pick<LinkedRow, 'detachment' | 'store' | 'coverage'>): { flag: LinkedFlag | null; severe: boolean } {
  const active = isActiveDetachmentStatus(row.detachment.status)
  const closed = !!row.store.closed_at
  if (closed && active) return { flag: 'closed_active', severe: row.coverage.posted > 0 }
  if (!active && !closed) return { flag: 'terminated_open', severe: row.coverage.posted > 0 }
  return { flag: null, severe: false }
}

/** Flagged pairs first (severe, then plain), then by detachment name. */
export function sortLinkedRows(rows: LinkedRow[]): LinkedRow[] {
  const rank = (r: LinkedRow) => { const f = linkedFlag(r); return f.flag ? (f.severe ? 0 : 1) : 2 }
  return [...rows].sort((a, b) => rank(a) - rank(b) || a.detachment.name.localeCompare(b.detachment.name) || a.detachment.id.localeCompare(b.detachment.id))
}

// ── Filters ─────────────────────────────────────────────────────────────────

const has = (hay: (string | null | undefined)[], needle: string) =>
  hay.some((h) => (h ?? '').toLowerCase().includes(needle))

export type ConfBand = '' | 'high' | 'medium' | 'manual'

/** True when the top candidate is a store the ROG chart has closed (bulk confirm and Enter never act on those). */
export function topIsClosed(r: ReconRow): boolean {
  return !!r.candidates[0]?.store.closed_at
}

/** True when the top candidate is a high-confidence match to an OPEN store - the only rows "Confirm all High-confidence" may link. */
export function isBulkConfirmable(r: ReconRow): boolean {
  const top = r.candidates[0]
  return !!top && top.band === 'high' && !top.store.closed_at
}

export function filterQueueRows(
  rows: ReconRow[],
  f: { q: string; conf: ConfBand; status: StatusFilter; guards: GuardsFilter },
): ReconRow[] {
  const needle = f.q.trim().toLowerCase()
  return rows.filter((r) => {
    if (needle && !has([r.detachment.name], needle)) return false
    if (!matchesStatus(r.detachment.status, f.status)) return false
    if (!matchesGuards(r.coverage, f.guards)) return false
    if (f.conf === 'manual') return (r.candidates[0]?.band ?? 'low') === 'low' || r.candidates.length === 0
    if (f.conf) return r.candidates[0]?.band === f.conf
    return true
  })
}

export function filterLinkedRows(
  rows: LinkedRow[],
  f: { q: string; status: StatusFilter; guards: GuardsFilter; flag: FlagFilter },
): LinkedRow[] {
  const needle = f.q.trim().toLowerCase()
  return rows.filter((r) => {
    if (needle && !has([r.detachment.name, r.store.store_name, r.store.store_code, r.store.region, r.store.pc], needle)) return false
    if (!matchesStatus(r.detachment.status, f.status)) return false
    if (!matchesGuards(r.coverage, f.guards)) return false
    if (f.flag && linkedFlag(r).flag !== f.flag) return false
    return true
  })
}

export function filterClassifiedRows(
  rows: ClassifiedRow[],
  f: { q: string; status: StatusFilter; guards: GuardsFilter; classification: ReconClassification | '' },
): ClassifiedRow[] {
  const needle = f.q.trim().toLowerCase()
  return rows.filter((r) =>
    (!f.classification || r.classification === f.classification)
    && (!needle || has([r.detachment.name, r.note], needle))
    && matchesStatus(r.detachment.status, f.status)
    && matchesGuards(r.coverage, f.guards))
}

export function filterStores(stores: StoreLite[], q: string): StoreLite[] {
  const needle = q.trim().toLowerCase()
  if (!needle) return stores
  return stores.filter((s) => has([s.store_name, s.store_code, s.region, s.pc], needle))
}

// ── Summary tiles ───────────────────────────────────────────────────────────

export type SummaryTallies = {
  gaps: number                 // active, unlinked, unclassified
  intentional: number          // classified posts other than franchise (franchise has its own tile)
  franchise: number            // classified franchise
  storesUnlinked: number
  closedStillActive: number    // linked pairs flagged closed_active
  terminatedWithGuards: number // non-active detachments with guards posted, any bucket
}

export function summarize(
  queue: ReconRow[],
  linked: LinkedRow[],
  classified: ClassifiedRow[],
  storesUnlinked: StoreLite[],
): SummaryTallies {
  const dets: { d: DetachmentLite; c: GuardCoverage }[] = [
    ...queue.map((r) => ({ d: r.detachment, c: r.coverage })),
    ...linked.map((r) => ({ d: r.detachment, c: r.coverage })),
    ...classified.map((r) => ({ d: r.detachment, c: r.coverage })),
  ]
  return {
    gaps: queue.filter((r) => isActiveDetachmentStatus(r.detachment.status)).length,
    intentional: classified.filter((r) => r.classification !== 'franchise').length,
    franchise: classified.filter((r) => r.classification === 'franchise').length,
    storesUnlinked: storesUnlinked.length,
    closedStillActive: linked.filter((r) => linkedFlag(r).flag === 'closed_active').length,
    terminatedWithGuards: dets.filter(({ d, c }) => isTerminatedWithGuards(d.status, c)).length,
  }
}
