// Pure workbench sort — applied to the FILTERED rows before pagination, in both
// the client CaseExplorer and (potentially) any server-side consumer. Sorting is
// opt-in: a null sort preserves the rows' incoming order (newest-first, as the
// queries return them). Two keys are offered:
//   - 'stalled'    → days a case has sat unactioned (most-stalled-first on desc);
//                    resolved cases (actioned / voided / no-IAS) get rank -1 so
//                    they sink to the bottom on desc.
//   - 'detachment' → detachment name, A–Z on asc.
// The comparators are stable (Array.prototype.sort is stable), so rows with an
// equal sort key keep their incoming newest-first order.

import { diffDaysPHT } from './case-status'
import type { DeviationCaseRow, RbtdCaseRow } from './types'

export type CaseSortKey = 'stalled' | 'detachment'
export type CaseSort = { key: CaseSortKey; dir: 'asc' | 'desc' } | null

/** Stall age (whole days) for an unactioned deviation IAS; -1 for resolved /
 *  flagged / undated rows so they sort last on a descending stalled sort. */
function devStallRank(r: DeviationCaseRow, today: string): number {
  const unresolved = r.kind === 'ias' && !r.voidedAt && !(r.actionTaken?.trim())
  if (!unresolved || !r.filedAt) return -1
  return diffDaysPHT(r.filedAt, today)
}

/** Stall age for an RBTD case whose linked IAS has no recorded action; -1 once
 *  the linked IAS is actioned or voided. */
function rbtdStallRank(r: RbtdCaseRow, today: string): number {
  const unresolved = !(r.iasActionTaken?.trim()) && !r.iasVoidedAt
  if (!unresolved || !r.effectiveDate) return -1
  return diffDaysPHT(r.effectiveDate, today)
}

function byStall(rankOf: (r: any, today: string) => number, dir: 'asc' | 'desc', today: string) {
  return (a: any, b: any) => {
    const d = rankOf(a, today) - rankOf(b, today)
    return dir === 'desc' ? -d : d
  }
}

function byDetachment(dir: 'asc' | 'desc') {
  return (a: { detachmentName: string }, b: { detachmentName: string }) => {
    const d = a.detachmentName.localeCompare(b.detachmentName)
    return dir === 'desc' ? -d : d
  }
}

export function sortDeviationRows(rows: DeviationCaseRow[], sort: CaseSort, today: string): DeviationCaseRow[] {
  if (!sort) return rows
  const cmp = sort.key === 'detachment' ? byDetachment(sort.dir) : byStall(devStallRank, sort.dir, today)
  return [...rows].sort(cmp)
}

export function sortRbtdRows(rows: RbtdCaseRow[], sort: CaseSort, today: string): RbtdCaseRow[] {
  if (!sort) return rows
  const cmp = sort.key === 'detachment' ? byDetachment(sort.dir) : byStall(rbtdStallRank, sort.dir, today)
  return [...rows].sort(cmp)
}
