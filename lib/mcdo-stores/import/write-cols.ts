// Pure — the column payloads commitImport writes. Split out of actions.ts so
// the update-scoping regression is directly testable.
//
// The distinction between these two is the entire point. An INSERT has no prior
// value to preserve, so it writes the full field set. An UPDATE writes ONLY the
// fields that actually changed — writing the full set is what let a single
// vanished column blank good data on every row the import happened to touch for
// some unrelated reason.
import { IMPORT_FIELDS, type CodeChange, type FieldChange, type NormalizedStoreRow } from './types'

export function insertCols(row: NormalizedStoreRow): Record<string, string | null> {
  const out: Record<string, string | null> = { store_code: row.store_code }
  for (const f of IMPORT_FIELDS) out[f] = (row[f as keyof NormalizedStoreRow] ?? null) as string | null
  return out
}

/** store_code is absent UNLESS the diff paired this row as a recode (same
 *  store, new code in the chart): then the file's code is written too. A
 *  leading-zero-only difference ("038" vs "38") is an exact match, not a
 *  recode, so the stored code is never rewritten for it. */
export function updateCols(
  row: NormalizedStoreRow,
  changes: readonly FieldChange[],
  recode?: CodeChange,
): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const c of changes) out[c.field] = (row[c.field as keyof NormalizedStoreRow] ?? null) as string | null
  return { ...out, ...recodeCols(recode) }
}

/** The code write for a recoded row, on its own. Used for conflict rows kept as
 *  "mine": the code is identity tracking (which chart row IS this store), not an
 *  editable value, so it follows the file whichever side the operator picks. */
export function recodeCols(recode: CodeChange | undefined): Record<string, string> {
  return recode ? { store_code: recode.to } : {}
}
