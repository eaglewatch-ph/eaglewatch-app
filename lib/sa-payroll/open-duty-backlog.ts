// lib/sa-payroll/open-duty-backlog.ts
//
// Pure: candidate cells + scan → what the Open duties tab, the Compliance badges
// and both CSVs render. Candidates come from computeObligations (window-matched,
// submitted/decided-over-draft precedence, pre-data flagged), so this file cannot
// disagree with the matrix about which (SA, period) cells are owed.

import 'server-only'
// SERVER-ONLY module (imports the scan → ledger-batch → service-role client, node:crypto).
// A 'use client' file must NEVER import this at runtime: use `import type` for its types and
// ./open-duty-shared for formatAge / labels / window options / cellKeyOf.
import { OWED_STATUSES, type ObligationCell, type ObligationStatus } from './obligations'
import { dedupeOpenDuties, type OpenDutyScan, type ScannedOpenDuty } from './open-duty-scan'
import { saLedgerPairKey } from './ledger-batch'

const PARTNER_MAX_GAP_MS = 7 * 24 * 3_600_000

/** Elapsed OR current, still owed (draft / missing), not pre-data. A current period
 *  held by a submitted twin is excluded by the same precedence computeObligations applies. */
export function candidateCells(cells: ObligationCell[]): ObligationCell[] {
  return cells.filter((c) => OWED_STATUSES.includes(c.status) && !c.preData)
}

export function cellKey(c: { saId: string; period: { start_date: string; end_date: string } }): string {
  return saLedgerPairKey({ saId: c.saId, periodStart: c.period.start_date, periodEnd: c.period.end_date })
}

export type CellState = { state: 'ok'; openDutyCount: number; onDutyNow: boolean } | { state: 'unknown' }
export type BacklogPeriod = { periodId: string; periodCode: string; periodStart: string; periodEnd: string; status: ObligationStatus; dmcId: string | null }
export type BacklogRow = {
  soundoffId: string; saId: string; kind: ScannedOpenDuty['kind']; at: string; workDate: string
  periods: BacklogPeriod[]
  /** The partner sound-off's timestamp (P8): lets the client render "likely its late End, filed Xh later"
   *  without the partner row being present after a kind filter. */
  partnerAt: string | null
}
export type OnDutyNowItem = { saId: string; soundoffId: string; at: string; periodCode: string }
export type Backlog = {
  available: boolean
  cellStates: Map<string, CellState>
  rows: BacklogRow[]
  onDutyNow: OnDutyNowItem[]
}

export function buildBacklog(a: { candidates: ObligationCell[]; scan: OpenDutyScan }): Backlog {
  const cellStates = new Map<string, CellState>()
  if (a.scan.status === 'unavailable') {
    for (const c of a.candidates) cellStates.set(cellKey(c), { state: 'unknown' })
    return { available: false, cellStates, rows: [], onDutyNow: [] }
  }
  const scanned = a.scan.cells
  const byKey = new Map(a.candidates.map((c) => [cellKey(c), c]))
  const perCell: Array<{ cellKey: string; duties: ScannedOpenDuty[] }> = []
  const onDutyNow: OnDutyNowItem[] = []
  for (const c of a.candidates) {
    const key = cellKey(c)
    const s = scanned.get(key)
    if (!s) { cellStates.set(key, { state: 'unknown' }); continue }   // not returned ⇒ unknown, never 0
    cellStates.set(key, { state: 'ok', openDutyCount: s.openDutyCount, onDutyNow: !!s.onDutyNow })
    perCell.push({ cellKey: key, duties: s.openDuties })
    if (s.onDutyNow) onDutyNow.push({ saId: c.saId, soundoffId: s.onDutyNow.id, at: s.onDutyNow.at, periodCode: c.period.period_code })
  }
  const deduped = dedupeOpenDuties(perCell)
  const rows: BacklogRow[] = [...deduped.values()].map(({ duty, cellKeys }) => {
    const cs = cellKeys.map((k) => byKey.get(k)!).filter(Boolean)
    return {
      soundoffId: duty.id, saId: cs[0].saId, kind: duty.kind, at: duty.at, workDate: duty.workDate,
      periods: cs.map((c) => ({
        periodId: c.period.id, periodCode: c.period.period_code, periodStart: c.period.start_date,
        periodEnd: c.period.end_date, status: c.status, dmcId: c.dmcId,
      })),
      partnerAt: null,
    }
  }).sort((x, y) => x.at.localeCompare(y.at) || x.soundoffId.localeCompare(y.soundoffId))
  linkPartners(rows)
  return { available: true, cellStates, rows, onDutyNow }
}

/** An unpaired Start whose NEXT open duty (same SA) is an orphan End within 7 days is
 *  almost always "the End was filed late": one story, two open sound-offs. Hint only. */
function linkPartners(rows: BacklogRow[]) {
  const bySa = new Map<string, BacklogRow[]>()
  for (const r of rows) (bySa.get(r.saId) ?? bySa.set(r.saId, []).get(r.saId)!).push(r)
  for (const list of bySa.values()) {
    for (let i = 0; i + 1 < list.length; i++) {
      const s = list[i], e = list[i + 1]
      if (s.kind !== 'unpaired_start' || e.kind !== 'orphan_end') continue
      if (s.partnerAt || e.partnerAt) continue
      if (Date.parse(e.at) - Date.parse(s.at) > PARTNER_MAX_GAP_MS) continue
      s.partnerAt = e.at
      e.partnerAt = s.at
    }
  }
}
