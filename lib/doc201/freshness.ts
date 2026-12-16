// lib/doc201/freshness.ts
//
// Per-document-type freshness for the 201 list.
//
// "Last import" is a single date only if every export carries every column.
// It doesn't. Four of the nine grid columns are OPTIONAL at the source
// (APE, Chest PA, Training, LESC — see DOC201_OPTIONAL_COLUMN_LABELS): when HR's export
// drops one, the parser records it in Doc201ParseResult.absentOptionalColumns,
// the import writes NOTHING for that type, and the previously-imported values
// simply stay put. The Overview then reported one global "Last import" date
// that was wrong for those types — the 2026-08-12 export dropped APE and
// Chest PA, so those two numbers were really as of the 2026-08-05 import while
// the header claimed 08-12.
//
// This module resolves, per grid key, the newest import that actually CARRIED
// that column. Pure — no Supabase, no React. Callers supply the committed
// batches newest-first (the Overview already has them; the digest reads them
// via getDoc201Freshness in ./read).

import { diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { DOC201_GRID_KEYS, DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from './expiry'

/** The grid keys whose source column may be absent from an export. Mirrors
 *  Doc201OptionalColumnKey in ./types, but expressed as grid keys so this
 *  module (and its client-component consumers) stay off the xlsx-importing
 *  module. The other five are required — a file missing one fails to parse at
 *  all, so they can never lag. */
export const DOC201_OPTIONAL_GRID_KEYS: readonly Doc201GridKey[] = ['medical_cert', 'chest_xray', 'training_sbr', 'lesc']

/** The ONE date every 201 surface headlines as "how old is this data" (#1763).
 *
 *  `asOf` is the export's own as-of date (the batch's file_date), falling back
 *  to the day it was imported when the filename carried none or a date
 *  later than the import day (an export cannot be newer than its import). `importedOn` is
 *  the import day, set ONLY when it differs from `asOf` — the secondary
 *  "imported 5 Nov" text. Staleness colouring on those surfaces ages `asOf`.
 *
 *  The import-reminder cron deliberately stays on the import day instead: it
 *  nags about the act of importing, not about the data's age. */
export interface DataAsOf {
  asOf: string
  importedOn: string | null
}

/** Resolve the headline basis from a batch's import day and file date. Pure. */
export function dataAsOf(b: { importDate: string; fileDate: string | null }): DataAsOf {
  // A file date can't be later than the day the file was imported (the filename token is only year-bounded, and a swapped day/month
  // would otherwise age the headline negative): clamp to the import day. ISO dates compare lexically.
  const asOf = b.fileDate && b.fileDate <= b.importDate ? b.fileDate : b.importDate
  return { asOf, importedOn: asOf === b.importDate ? null : b.importDate }
}

/** The same basis from a raw import row ({ importedAt } is the commit instant,
 *  so its PHT calendar day is the import day) — for surfaces that read the
 *  newest batch directly (getDoc201LastImport / CommittedBatchLite). */
export function dataAsOfFromImport(r: { fileDate: string | null; importedAt: string }): DataAsOf {
  return dataAsOf({ importDate: phtDateOf(r.importedAt), fileDate: r.fileDate })
}

/** One committed import, reduced to what freshness needs. */
export interface FreshnessBatch {
  /** PHT calendar date the batch was committed (phtDateOf(imported_at)) —
   *  the same basis the "Last import" line has always used. */
  importDate: string
  /** The export's own as-of date, parsed from the filename. Null when the
   *  filename carried no date token. */
  fileDate: string | null
  /** Optional columns this file did NOT carry. `null`/`undefined` means the
   *  batch predates the field being recorded (committed before 2026-08-13) —
   *  treated as "carried everything", which is what those exports did. */
  absentColumns?: readonly string[] | null
  /** Optional columns this batch had no way to record (see unrecordedColumns). Neither a carrier nor a drop for those keys. */
  unrecordedColumns?: readonly string[] | null
}

/** The optional columns a committed batch could not have recorded. A batch committed before the training certificate existed could never list
 *  it in absentOptionalColumns, so reading it as "carried everything" would date Training from a file that never had the column. Such a batch's
 *  stats.perType (staged by that release) has no training_sbr entry; a batch with no perType at all predates the map and keeps the old reading. */
export function unrecordedColumns(stats: { perType?: Record<string, unknown> | null } | null | undefined): string[] {
  const perType = stats?.perType
  return perType && !('training_sbr' in perType) ? ['training_sbr'] : []
}

export interface DocTypeFreshness {
  key: Doc201GridKey
  /** Short grid label ("APE", "Chest PA", "NBI"…). */
  label: string
  /** Import date of the newest batch that carried this column, or null when no
   *  recorded import ever did. */
  asOf: string | null
  /** That batch's own file date, when it had one. */
  fileDate: string | null
  /** What the type's values are really as of, on the headline basis: the
   *  carrier's file date, else its import day (null when never carried).
   *  Screens print this; `asOf` stays the import day for the staleness alarms. */
  dataAsOf: string | null
  /** Calendar days between this type's `asOf` and the newest import. 0 when
   *  current (or when there is nothing to compare against). */
  lagDays: number
  /** Same lag, measured between the headline-basis dates (`dataAsOf` against
   *  the newest batch's). What the screens print as "N days behind". */
  dataLagDays: number
  /** True when the newest import did not carry this column, so the values on
   *  screen come from an older file. */
  lagging: boolean
  /** How many consecutive newest imports dropped this column. */
  droppedFrom: number
}

export interface Doc201Freshness {
  /** Import date of the newest committed batch, or null before the first one. */
  newestImport: string | null
  /** That batch's file date, when it had one. */
  newestFileDate: string | null
  /** The headline basis of the newest batch (see DataAsOf), null before the
   *  first import. */
  newestData: DataAsOf | null
  /** Every grid key, in canonical DOC201_GRID_KEYS order. */
  types: DocTypeFreshness[]
  /** Just the types whose data is behind the newest import, worst lag first. */
  lagging: DocTypeFreshness[]
}

/**
 * Resolve per-type as-of dates from the committed import batches.
 *
 * `batches` MUST be newest-first (the order getCommittedBatches returns). An
 * empty list yields a null newestImport and a null asOf per type — the
 * "no 201 list imported yet" state.
 */
export function computeDoc201Freshness(batches: readonly FreshnessBatch[]): Doc201Freshness {
  const newest = batches[0] ?? null
  const newestData = newest ? dataAsOf(newest) : null

  const types: DocTypeFreshness[] = DOC201_GRID_KEYS.map((key) => {
    let droppedFrom = 0
    let carrier: FreshnessBatch | null = null
    for (const b of batches) {
      if (b.unrecordedColumns?.includes(key)) continue // could not record it: not a carrier and not a drop
      // A required column is present in every parseable file, so only the
      // optional keys can ever be listed as absent — but keying off the
      // recorded list (rather than DOC201_OPTIONAL_GRID_KEYS) means a future
      // column turning optional needs no change here.
      if (b.absentColumns?.includes(key)) {
        droppedFrom += 1
        continue
      }
      carrier = b
      break
    }
    const asOf = carrier?.importDate ?? null
    const carrierData = carrier ? dataAsOf(carrier).asOf : null
    return {
      key,
      label: DOC201_GRID_SHORT_LABELS[key],
      asOf,
      fileDate: carrier?.fileDate ?? null,
      dataAsOf: carrierData,
      dataLagDays: carrierData && newestData ? Math.max(0, diffDaysPHT(carrierData, newestData.asOf)) : 0,
      lagDays: asOf && newest ? Math.max(0, diffDaysPHT(asOf, newest.importDate)) : 0,
      // droppedFrom, not a date comparison: two imports on the SAME day would
      // give lagDays 0 even though the newer one dropped the column.
      lagging: droppedFrom > 0,
      droppedFrom,
    }
  })

  return {
    newestImport: newest?.importDate ?? null,
    newestFileDate: newest?.fileDate ?? null,
    newestData,
    types,
    lagging: types
      .filter((t) => t.lagging)
      .sort((a, b) => b.lagDays - a.lagDays || a.label.localeCompare(b.label)),
  }
}

/** Freshness for a subset of keys (the digest asks only about APE + Chest PA). */
export function freshnessFor(
  freshness: Doc201Freshness,
  keys: readonly Doc201GridKey[],
): DocTypeFreshness[] {
  return freshness.types.filter((t) => keys.includes(t.key))
}

/** A lagging type, aged against TODAY rather than against the newest import.
 *
 *  DocTypeFreshness.lagDays answers "how far behind the newest import is this
 *  column" — the right question for the screen, where the newest import is the
 *  reference the reader can see. It is the WRONG question for a staleness
 *  alarm: HR could ship a weekly export that drops APE every single time and
 *  lagDays would stay at 7, forever, while the actual APE dates rot for
 *  months. `daysSinceCarried` measures from the last import that carried the
 *  column to today, which is the same basis the whole-import staleness check
 *  (decideDoc201ImportReminder) uses — so the two thresholds mean the same
 *  thing. */
export type StaleColumn = {
  key: Doc201GridKey
  label: string
  /** Import date of the newest batch that carried the column (never null —
   *  never-carried types are excluded, see staleColumns). */
  asOf: string
  /** Calendar days from `asOf` to today. */
  daysSinceCarried: number
  /** Consecutive newest imports that dropped the column. */
  droppedFrom: number
}

/**
 * The lagging types whose data has now stood still longer than `thresholdDays`.
 *
 * Excluded on purpose:
 *  - types the newest import carried (`lagging === false`) — those are only as
 *    old as the import itself, which the whole-import staleness check already
 *    owns. Flagging them here would double-report one problem.
 *  - types NO import in the window ever carried (`asOf === null`). The batch
 *    window is bounded (getDoc201Freshness reads 12), so "never" really means
 *    "not in the last 12 imports" — a column carried 13 imports ago would
 *    read as never-carried and alarm forever with no date to name and no
 *    "restore the column" ask that makes sense. They still surface on the
 *    Overview chips as "never"; callers get them via `neverCarried` below if
 *    they want to report without alarming.
 *
 * Worst first, so a caller naming just one names the worst one.
 */
export function staleColumns(
  freshness: Doc201Freshness,
  today: string,
  thresholdDays: number,
): StaleColumn[] {
  return freshness.lagging
    .filter((t): t is DocTypeFreshness & { asOf: string } => t.asOf != null)
    .map((t) => ({
      key: t.key,
      label: t.label,
      asOf: t.asOf,
      daysSinceCarried: Math.max(0, diffDaysPHT(t.asOf, today)),
      droppedFrom: t.droppedFrom,
    }))
    .filter((t) => t.daysSinceCarried > thresholdDays)
    .sort((a, b) => b.daysSinceCarried - a.daysSinceCarried || a.label.localeCompare(b.label))
}

/** Lagging types no batch in the window ever carried — reported, never alarmed
 *  (see staleColumns). */
export function neverCarriedColumns(freshness: Doc201Freshness): DocTypeFreshness[] {
  return freshness.lagging.filter((t) => t.asOf == null)
}
