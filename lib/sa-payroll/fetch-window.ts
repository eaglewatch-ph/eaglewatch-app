// lib/sa-payroll/fetch-window.ts
//
// THE definition of the SA payroll ledger's padded fetch window, and of the one
// `sa_soundoffs` query that uses it. Before this file the same literal lived in
// fetchSaBatchRows, sliceBatchRowsToPairWindow and loadLedgerInput, and the three
// had to stay byte-identical by hand. The open-duty scan MUST read through here:
// a scan with its own bounds would pair boundary sound-offs differently from the
// Submit gate and show an admin a clean badge on a draft the SA cannot submit
// (the production divergence documented in ledger-batch.test.ts).
//
// DO NOT "tidy" the naive-Z shape into phtDayBoundsUtc: the ±1-day pad leaves 16h of
// slack before PHT-midnight of periodStart and 32h after the last PHT millisecond of
// periodEnd, and sound-off PAIRING (the one window-sensitive output) depends on it.
// See the long note in ledger-loader.ts (incident_date fix, 2026-08-19) and #1229.

import { addDaysPHT } from '@/lib/datetime/pht'
import { LEDGER_SELECTS, withKey } from './ledger-selects'

export type SaFetchBounds = {
  /** date columns: >= */ fetchStartDate: string
  /** date columns: <= */ fetchEndDate: string
  /** timestamp columns: >= */ startIso: string
  /** timestamp columns: <  */ endIso: string
  startMs: number
  endMs: number
}

export function saFetchBounds(periodStart: string, periodEnd: string): SaFetchBounds {
  const fetchStartDate = addDaysPHT(periodStart, -1)
  const fetchEndDate = addDaysPHT(periodEnd, 1)
  // day-bounds-ok: ±1d naive-Z pad ⊇ the Manila period window; the engine clips totals to Manila days (see note above)
  const startIso = `${fetchStartDate}T00:00:00Z`
  // day-bounds-ok: ±1d naive-Z pad ⊇ the Manila period window; the engine clips totals to Manila days (see note above)
  const endIso = `${addDaysPHT(periodEnd, 2)}T00:00:00Z`
  return { fetchStartDate, fetchEndDate, startIso, endIso, startMs: Date.parse(startIso), endMs: Date.parse(endIso) }
}

/** The `sa_soundoffs` window read: a FRESH builder per call (callers page it), no
 *  order / range. Shared by fetchSaBatchRows and the open-duty scan. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function soundoffWindowQuery(supabase: any, chunk: string[], b: SaFetchBounds): any {
  return supabase.from('sa_soundoffs')
    .select(withKey('sa_id', LEDGER_SELECTS.soundoffs))
    .in('sa_id', chunk)
    .gte('submitted_at', b.startIso)
    .lt('submitted_at', b.endIso)
    .is('deleted_at', null)
}

/** The window of the two DETACHMENT inspection reads: by visit_date inside the same +-1 day pad the SP path uses. An undated det row
 *  (visit_date NULL) is never fetched and never credited (exactly the old behaviour, where inspection_time was never written; the column was dropped in 20270101100000). */
export function withDetWindow<Q extends { gte: (c: string, v: string) => Q; lte: (c: string, v: string) => Q }>(q: Q, fetchStartDate: string, fetchEndDate: string): Q {
  return q.gte('visit_date', fetchStartDate).lte('visit_date', fetchEndDate)
}

/** The `.or()` filter of the two SP inspection reads. A legacy row is fetched by when it was submitted; a DATED row
 *  (visit_date set) by its visit date, so a visit typed into the period but submitted after `endIso` (restored
 *  draft, offline replay) is not missed. A row submitted in-window but dated outside is harmless: the engine clips
 *  to the period. */
export function spWindowOr(startIso: string, endIso: string, fetchStartDate: string, fetchEndDate: string): string {
  return `and(submitted_at.gte.${startIso},submitted_at.lt.${endIso}),and(visit_date.gte.${fetchStartDate},visit_date.lte.${fetchEndDate})`
}
