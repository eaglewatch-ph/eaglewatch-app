// lib/sa-payroll/open-duty-scan.ts
//
// Strict open-duty scan, sound-offs only. The question it answers — "which
// sound-offs would make Submit refuse, for any (SA, period) cell, however old?" —
// is exactly the one the existing surfaces answer through CAPPED, error-swallowing
// readers (loadSaPayrollLedgersForPairs drops the OLDEST pairs over its cap, and
// its fetchSaBatchRows turns a failed chunk into zero rows). This one never drops
// a cell and never turns an error into zero.
//
// Pairing is NOT reimplemented: buildDutyLedger computes openDuties, fed the same
// rows the Submit gate would fetch for that period (ledgerInputForPair clips to
// the pair's own window, then normalizes). Pairing is settings- and
// activity-independent (same as the existing anomaly rule), so activities /
// cover-ups are empty and settings are the nudge's defaults.

import 'server-only' // the scan reaches ledger-batch (service-role client) and ledger-fingerprint (node:crypto)
import type { SupabaseClient } from '@supabase/supabase-js'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { buildDutyLedger, PAIRING_SETTINGS, type LedgerSummary, type OpenDuty } from './duty-ledger'
import { ledgerInputForPair, partitionBySa, saLedgerPairKey, type SaLedgerPair } from './ledger-batch'
import { splitOnDutyNow } from './on-duty-now' // seam: confirmed in Task 0 step 3
import type { NudgeSoundoffRow } from './open-duty-nudge'
import { saFetchBounds, soundoffWindowQuery } from './fetch-window'

/** The sound-off row shape the scan reads (same columns the nudge reads). */
export type SoundoffScanRow = NudgeSoundoffRow
export type ScannedOpenDuty = { id: string; kind: 'unpaired_start' | 'orphan_end'; at: string; workDate: string }
export type CellScan = { openDutyCount: number; openDuties: ScannedOpenDuty[]; onDutyNow: ScannedOpenDuty | null }
export type ScanCell = SaLedgerPair

export function dedupeCells(cells: ScanCell[]): ScanCell[] {
  return [...new Map(cells.map((c) => [saLedgerPairKey(c), c])).values()]
}

/** The ONLY place the clock touches the scan. */
function classifyCell(summary: LedgerSummary, nowMs: number): LedgerSummary {
  return splitOnDutyNow(summary, new Date(nowMs).toISOString())
}

const toScanned = (saId: string, o: OpenDuty): ScannedOpenDuty => ({
  id: o.id ?? `${saId}|${o.at}`, kind: o.kind, at: o.at, workDate: o.workDate,
})

export function scanOpenDutiesFromRows(a: { cells: ScanCell[]; rows: SoundoffScanRow[]; nowMs: number }): Map<string, CellScan> {
  const bySa = partitionBySa(a.rows, 'sa_id')
  const out = new Map<string, CellScan>()
  for (const cell of dedupeCells(a.cells)) {
    const summary = classifyCell(buildDutyLedger(ledgerInputForPair(
      { soundoffs: bySa.get(cell.saId) ?? [], sp: [], det: [], other: [], incidents: [], coverups: [] },
      cell, PAIRING_SETTINGS,
    )), a.nowMs)
    const openDuties = summary.openDuties.map((o) => toScanned(cell.saId, o))
    out.set(saLedgerPairKey(cell), {
      openDutyCount: openDuties.length,
      openDuties,
      onDutyNow: summary.onDutyNow ? toScanned(cell.saId, summary.onDutyNow) : null,
    })
  }
  return out
}

export function dedupeOpenDuties(
  perCell: Array<{ cellKey: string; duties: ScannedOpenDuty[] }>,
): Map<string, { duty: ScannedOpenDuty; cellKeys: string[] }> {
  const out = new Map<string, { duty: ScannedOpenDuty; cellKeys: string[] }>()
  for (const { cellKey, duties } of perCell) {
    for (const d of duties) {
      const cur = out.get(d.id)
      if (cur) { if (!cur.cellKeys.includes(cellKey)) cur.cellKeys.push(cellKey) }
      else out.set(d.id, { duty: d, cellKeys: [cellKey] })
    }
  }
  return out
}

export type OpenDutyScan = { status: 'ok'; cells: Map<string, CellScan> } | { status: 'unavailable' }

/**
 * Strict, uncapped reader: one padded UNION window for every cell, sa_id-chunked and paged
 * to completion. ANY failed request makes the whole scan `unavailable` (never partial, never
 * zero). Only the READS sit inside the try: the pure scan runs outside it, so a code bug
 * throws instead of masquerading as "unavailable".
 */
export async function scanOpenDuties(
  supabase: SupabaseClient,
  cells: ScanCell[],
  opts: { nowMs: number },
): Promise<OpenDutyScan> {
  const deduped = dedupeCells(cells)
  if (deduped.length === 0) return { status: 'ok', cells: new Map() }
  // Each SA is read over the padded union of ITS OWN cells' windows, not every SA over the union of all of them. That is
  // lossless: scanOpenDutiesFromRows hands a cell only its own SA's rows, and ledgerInputForPair then clips them to the
  // cell's own saFetchBounds window, which lies inside this SA's union (the bounds are monotone in the period dates).
  // SAs sharing the same window are read together (still one request per 50 SAs), so a uniform backlog is unchanged.
  const windowBySa = new Map<string, { start: string; end: string }>()
  for (const c of deduped) {
    const w = windowBySa.get(c.saId)
    if (!w) windowBySa.set(c.saId, { start: c.periodStart, end: c.periodEnd })
    else {
      if (c.periodStart < w.start) w.start = c.periodStart
      if (c.periodEnd > w.end) w.end = c.periodEnd
    }
  }
  const groups = new Map<string, { start: string; end: string; saIds: string[] }>()
  for (const [saId, w] of windowBySa) {
    const key = `${w.start}|${w.end}`
    const g = groups.get(key)
    if (g) g.saIds.push(saId)
    else groups.set(key, { start: w.start, end: w.end, saIds: [saId] })
  }
  let rows: SoundoffScanRow[]
  try {
    // selectAllInChunks → fetchAllRows THROWS on any error or short page chain: a
    // missing chunk must never read as "no open duties". wide-scope: keyed on sa_id (roster ≤ ~30), chunked at 50.
    rows = (await Promise.all([...groups.values()].map((g) => {
      const bounds = saFetchBounds(g.start, g.end)
      return selectAllInChunks<SoundoffScanRow>(g.saIds, (chunk) => soundoffWindowQuery(supabase, chunk, bounds))
    }))).flat()
  } catch (e) {
    console.error('[sa-payroll] open-duty scan unavailable', e)
    return { status: 'unavailable' }
  }
  return { status: 'ok', cells: scanOpenDutiesFromRows({ cells: deduped, rows, nowMs: opts.nowMs }) }
}
