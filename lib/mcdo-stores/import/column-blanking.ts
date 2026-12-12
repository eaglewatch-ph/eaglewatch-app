// Pure — classify each import field as ok / partial / absent by comparing what
// the file carries against what the DB already holds.
//
// Two signals feed this and they are NOT interchangeable:
//   A. header absence — exact, and only the header-named CSV path can prove it
//   B. blanking rate  — statistical, and the only signal the positional xlsx
//      path has, because it has no headers to check
import {
  IMPORT_FIELDS,
  type ColumnBlanking, type ExistingStore, type ImportField, type NormalizedStoreRow,
} from './types'

// Below this many existing holders, a 100%-blank field is `partial` rather than
// `absent`: "both of the 2 stores that had an OC email lost it" is genuinely
// ambiguous between a dropped column and two real removals.
//
// This does NOT bind on real data — across the 510 active stores the
// thinnest-held field is om_phone at 410, every other 490-510. It is a safety
// valve against a degenerate future state, not a number to calibrate.
export const MIN_ABSENT_SAMPLE = 5

// The preview lists affected stores and the plan crosses the RSC boundary, so
// the list is capped. `blanked` always carries the true count.
export const MAX_BLANKED_STORES_LISTED = 25

export type BlankingInput = {
  /** (file row, matched DB row) for every store present in BOTH. New rows are
   *  excluded — they have no prior value that a blank could destroy. */
  pairs: { row: NormalizedStoreRow; existing: ExistingStore }[]
  /** Signal A. Empty for the xlsx path. */
  absentFields: readonly ImportField[]
  basis: 'header' | 'inferred'
}

export function classifyColumnBlanking(input: BlankingInput): ColumnBlanking[] {
  const { pairs, absentFields, basis } = input
  const absentSet = new Set<string>(absentFields)
  const out: ColumnBlanking[] = []

  for (const field of IMPORT_FIELDS) {
    let hadValue = 0
    let blanked = 0
    const stores: { code: string; name: string }[] = []

    for (const { row, existing } of pairs) {
      const from = (existing[field as keyof ExistingStore] ?? null) as string | null
      if (from === null) continue // nothing to lose
      hadValue++
      const to = (row[field as keyof NormalizedStoreRow] ?? null) as string | null
      if (to !== null) continue
      blanked++
      if (stores.length < MAX_BLANKED_STORES_LISTED) {
        stores.push({ code: existing.store_code, name: existing.store_name })
      }
    }

    const provedAbsent = absentSet.has(field)
    // Signal A reports unconditionally: a missing header is a template change
    // worth flagging even in the harmless case where no store holds a value.
    // Signal B only reports something it actually observed.
    if (!provedAbsent && blanked === 0) continue

    const isAbsent = provedAbsent || (blanked === hadValue && hadValue >= MIN_ABSENT_SAMPLE)
    out.push({
      field,
      status: isAbsent ? 'absent' : 'partial',
      hadValue,
      blanked,
      basis: provedAbsent ? 'header' : basis,
      stores,
      alsoMissingLastImport: false,
      previousQuarter: null,
    })
  }

  return out
}

/** Stamp the repeat-offender flag from the previous committed import's record.
 *  Mutates in place — the caller owns the array it just built. */
export function markPreviousDrops(
  columns: ColumnBlanking[],
  previousAbsent: readonly string[],
  previousQuarter: string | null,
): void {
  const prev = new Set<string>(previousAbsent)
  for (const c of columns) {
    if (!prev.has(c.field)) continue
    c.alsoMissingLastImport = true
    c.previousQuarter = previousQuarter
  }
}
