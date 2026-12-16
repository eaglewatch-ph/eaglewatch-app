// app/dashboard/admin/deployment/expiring-files/overview/ranked-figures.ts
//
// What the by-detachment table can say about ONE row under a document selection.
//
//   Expired docs   always exact: the sum of the selected documents' counts (`perType`).
//   Guards         distinct guards with at least one selected document expired.
//   Worst overdue  the longest overdue among the selected documents.
//   Expiring guards  distinct guards with at least one selected document due within 30 days: the sum of `expiringGuardSets` counts
//                  whose set shares a key with the selection (same rule as Guards; every guard sits in exactly ONE set). Always
//                  derived from the sets, so it is `null` ("—") when the RPC predates migration 20270223090000 (fail-soft below).
//
// EXACT for any selection when the RPC (doc201_expired_by_detachment) returned its selection columns:
//   guards = sum of `guardSets` counts whose set shares a key with the selection (each guard sits in exactly ONE set: the sorted,
//            comma-joined keys of the documents they have expired, e.g. 'drug_test,lesc'; a guard with two selected documents is
//            therefore counted once);
//   worst  = max of `perTypeWorst` over the selected keys.
//
// FAIL-SOFT: the app deploys before the migration that adds those columns reaches production, and an old RPC returns rows
// without them. Then (no `guardSets` / `perTypeWorst`) the figures are derived from the per-document counts alone, as before:
//   Guards   exact when (a) nothing is filtered, (b) the selection covers every document this detachment has expired (then it equals
//            the RPC's all-documents figure) or (c) exactly one selected document has any (a guard holds at most one record per
//            document - unique (employee, document type) - so that document's count is the number of guards). Otherwise `null`.
//   Worst    exact only in cases (a) and (b); otherwise `null`.
// `null` is rendered as "—" with RECOUNT_HINT. Nothing here guesses.

import { DOC201_GRID_KEYS, type Doc201GridKey } from '@/lib/doc201/expiry'
import type { RankedDetachmentRow } from './queries'

export const RECOUNT_HINT = 'Exact figure needs the full list: open View'

/** Expired documents of this detachment within the selection: the RPC's own total when nothing is filtered, else the selected types' sum. */
export function expiredIn(r: RankedDetachmentRow, keys: readonly Doc201GridKey[] | null): number {
  if (!keys) return r.expiredDocs
  let n = 0
  for (const k of keys) n += r.perType[k] ?? 0
  return n
}

/** Guards in `sets` (guards per exact document set) holding at least one selected document; `keys` null = every guard in any set. */
function guardsInSets(sets: Record<string, number>, keys: readonly Doc201GridKey[] | null): number {
  const selected = keys ? new Set<string>(keys) : null
  let n = 0
  for (const [setKey, count] of Object.entries(sets)) {
    if (!selected || setKey.split(',').some((k) => selected.has(k))) n += count
  }
  return n
}

export interface RankedFigures {
  expired: number
  /** null = not derivable from the per-document counts. */
  guards: number | null
  worst: number | null
  /** Guards with a selected document due within 30 days; null = the RPC did not return `expiringGuardSets` (not yet migrated). */
  expiringGuards: number | null
}

export function selectionFigures(r: RankedDetachmentRow, keys: readonly Doc201GridKey[] | null): RankedFigures {
  const expired = expiredIn(r, keys)
  const expiringGuards = r.expiringGuardSets ? guardsInSets(r.expiringGuardSets, keys) : null
  if (!keys) return { expired, guards: r.guardsAffected, worst: r.worstDaysOverdue, expiringGuards }
  if (r.guardSets && r.perTypeWorst) {
    const guards = guardsInSets(r.guardSets, keys)
    let worst: number | null = null
    for (const k of keys) {
      const w = r.perTypeWorst[k]
      if (w != null && (worst == null || w > worst)) worst = w
    }
    return { expired, guards, worst, expiringGuards }
  }
  const present = DOC201_GRID_KEYS.filter((k) => (r.perType[k] ?? 0) > 0)
  // The selection covers everything this detachment has expired: its all-documents figures ARE the selection's.
  if (present.every((k) => keys.includes(k))) return { expired, guards: r.guardsAffected, worst: r.worstDaysOverdue, expiringGuards }
  const selectedPresent = present.filter((k) => keys.includes(k))
  if (selectedPresent.length === 1) return { expired, guards: r.perType[selectedPresent[0]] ?? 0, worst: null, expiringGuards }
  return { expired, guards: null, worst: null, expiringGuards }
}

/**
 * Figures of an SA group (several stores of one chain client) under a document selection, from its children's own figures.
 * A guard belongs to exactly ONE detachment, so guards add up and the worst overdue is the max across stores. Exact only if EVERY child's
 * figure is exact: one dash among the children makes the group's cell a dash ("exact only where..." holds for group cells too). The
 * children are the rows the selection still shows (a store with nothing expired or expiring in it is hidden before grouping), so a hidden
 * store never turns a group cell into a dash.
 */
export function groupFigures(children: readonly RankedDetachmentRow[], keys: readonly Doc201GridKey[] | null): RankedFigures {
  let expired = 0
  let guards: number | null = 0
  let worst: number | null = 0
  let expiringGuards: number | null = 0
  for (const c of children) {
    const f = selectionFigures(c, keys)
    // A store with nothing expired in the selection (listed for its expiring guards only) has no overdue figure to be unsure about: it adds
    // no expired guards and no worst, so its dash never turns the group's figure into one.
    const noneExpired = f.expired === 0
    expired += f.expired
    if (!noneExpired) {
      guards = guards == null || f.guards == null ? null : guards + f.guards
      worst = worst == null || f.worst == null ? null : Math.max(worst, f.worst)
    }
    expiringGuards = expiringGuards == null || f.expiringGuards == null ? null : expiringGuards + f.expiringGuards
  }
  return { expired, guards, worst, expiringGuards }
}
