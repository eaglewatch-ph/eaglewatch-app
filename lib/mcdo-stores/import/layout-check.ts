// Pure — detect that an org-chart tab's columns have SHIFTED, which happens when
// McDonald's inserts a column into the positional layout parseStandard relies on.
//
// This is the mirror image of the dropped-column guard. A dropped column arrives
// EMPTY, and the blank guard refuses to erase on it. An inserted column shifts
// every read one place, so the cells arrive FULL — of the neighbour's value. The
// diff sees ordinary changes and writes them, so nothing downstream can catch it.
//
// The only detectable signature is that the values are the wrong KIND of thing:
// a phone where an email belongs, a name where a phone belongs.
import type { LayoutSuspectSheet, NormalizedStoreRow } from './types'

// A sheet needs at least this many store rows before the ratio means anything.
// "3 of 3 malformed" is as easily three odd rows as a shifted column.
export const LAYOUT_MIN_ROWS = 5

// Flag a sheet only when MORE than this fraction of its rows are malformed.
// Calibrated against the committed May 2026 fixture: the worst real tab
// (CHRISTIAN) sits at 3.6%, and a genuine shift puts essentially every row
// malformed — so this cut has ~14x headroom in both directions.
export const LAYOUT_MALFORMED_RATIO = 0.5

// Deliberately looser than normalizePhone, which rejects dot-separated numbers.
// This predicate only decides "does this look like a phone at all", so it must
// tolerate every format that legitimately appears. PARITZ and CHRISTIAN write
// "900.000.1234"; treating those as malformed flagged PARITZ at 100%.
// normalizePhone is NOT changed — parse output stays byte-identical.
export function isPhoneShaped(value: string | null): boolean {
  if (!value) return false
  const digits = value.replace(/[\s\-.()+]/g, '')
  // A +63 country code survives the strip as a 12-digit string; fold it back to
  // the local 0-prefixed form first. No such value exists in the May 2026 file,
  // but tolerating it costs nothing and a looser phone test can only ever
  // REDUCE false positives — a person's name is not phone-shaped either way.
  const local = digits.replace(/^63(?=\d{10}$)/, '0')
  return /^\d{10,11}$/.test(local)
}

export function isEmailShaped(value: string | null): boolean {
  return !!value && value.includes('@')
}

/** A row is malformed when a NON-EMPTY cell holds the wrong kind of value.
 *  Empty never counts — that is the dropped-column case, handled elsewhere.
 *
 *  `rgm_name` is deliberately not scored: under a one-column shift it receives
 *  the literal "RGM" marker text, which is a perfectly plausible name, so it
 *  carries no signal. The two scored fields both fail under that shift. */
export function isRowMalformed(row: NormalizedStoreRow): boolean {
  if (row.rgm_email && !isEmailShaped(row.rgm_email)) return true
  if (row.rgm_contact && !isPhoneShaped(row.rgm_contact)) return true
  return false
}

/** Returns a verdict when the sheet's layout looks shifted, else null. */
export function evaluateSheetLayout(
  sheet: string,
  rows: readonly NormalizedStoreRow[],
): LayoutSuspectSheet | null {
  if (rows.length < LAYOUT_MIN_ROWS) return null
  let malformed = 0
  for (const r of rows) if (isRowMalformed(r)) malformed++
  if (malformed / rows.length <= LAYOUT_MALFORMED_RATIO) return null
  return { sheet, storeCount: rows.length, checked: rows.length, malformed }
}
