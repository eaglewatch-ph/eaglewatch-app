// app/dashboard/admin/deployment/expiring-files/overview/ranked-grouping.ts
//
// The "Expired — by detachment" table's side of the one-row-per-SA grouping (lib/doc201/sa-grouping.ts): the aggregate row of a group and
// its vs-target value. The figures under a document selection (guards / worst, exact or a dash) are groupFigures in ranked-figures.ts.
// Pure, no clock, no server or client imports.

import type { SaGroupInfo } from '@/lib/doc201/sa-grouping'
import { DOC201_GRID_KEYS, type Doc201GridKey } from '@/lib/doc201/expiry'
import type { RankedDetachmentRow } from './queries'

/**
 * One row standing for a group's stores: expiredDocs / guardsAffected sum (a guard belongs to one detachment), worstDaysOverdue is the max,
 * perType sums per key, perTypeWorst is the per-key max and guardSets the per-set sum. perTypeWorst and guardSets stay `undefined` when ANY
 * child lacks them (an RPC that predates the selection columns): a partial merge would claim exactness the data cannot back.
 * detachmentId is null and the name is the group label: the aggregate is a display row, never a drill / download target.
 */
export function aggregateRankedRows(children: readonly RankedDetachmentRow[], info: SaGroupInfo): RankedDetachmentRow {
  const perType: Partial<Record<Doc201GridKey, number>> = {}
  let expiredDocs = 0
  let guardsAffected = 0
  let worstDaysOverdue = 0
  for (const c of children) {
    expiredDocs += c.expiredDocs
    guardsAffected += c.guardsAffected
    worstDaysOverdue = Math.max(worstDaysOverdue, c.worstDaysOverdue)
    for (const k of DOC201_GRID_KEYS) {
      const n = c.perType[k]
      if (n != null) perType[k] = (perType[k] ?? 0) + n
    }
  }
  const haveWorst = children.length > 0 && children.every((c) => c.perTypeWorst)
  const perTypeWorst: Partial<Record<Doc201GridKey, number>> | undefined = haveWorst ? {} : undefined
  if (perTypeWorst) {
    for (const c of children) {
      for (const k of DOC201_GRID_KEYS) {
        const w = c.perTypeWorst?.[k]
        if (w != null && (perTypeWorst[k] == null || w > perTypeWorst[k]!)) perTypeWorst[k] = w
      }
    }
  }
  const haveSets = children.length > 0 && children.every((c) => c.guardSets)
  const guardSets: Record<string, number> | undefined = haveSets ? {} : undefined
  if (guardSets) {
    for (const c of children) {
      for (const [set, n] of Object.entries(c.guardSets ?? {})) guardSets[set] = (guardSets[set] ?? 0) + n
    }
  }
  return {
    detachmentId: null, detachmentName: info.label, expiredDocs, guardsAffected, worstDaysOverdue, perType,
    ...(perTypeWorst ? { perTypeWorst } : {}),
    ...(guardSets ? { guardSets } : {}),
  }
}

/** detachment id -> its owner-set target (the table's `targets` prop). */
type Targets = Record<string, { value: number } | undefined>

/** A group's vs-target value: the sum of its stores' targets, only when EVERY store that carries a backlog has one (else null = "—"). A store
 *  with nothing expired and no target (listed only for its expiring guards) has no backlog to plan against and is left out. Target editing stays per store. */
export function groupTargetValue(children: readonly RankedDetachmentRow[], targets: Targets): number | null {
  let sum = 0
  let counted = 0
  for (const c of children) {
    const t = c.detachmentId ? targets[c.detachmentId] : undefined
    if (!t) {
      if (c.detachmentId && c.expiredDocs === 0) continue
      return null
    }
    sum += t.value
    counted += 1
  }
  return counted === 0 ? null : sum
}
