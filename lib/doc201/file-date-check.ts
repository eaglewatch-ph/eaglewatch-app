// lib/doc201/file-date-check.ts
//
// "Is this file's as-of date sane against what we have already committed?"
//
// A 201 export carries its own as-of date in the filename (`..._20260812.xls`),
// and that date — not the upload time — is what the backlog trend plots, what
// the newly-expired window measures from, and what the staleness line reads.
// Two failure modes have both actually happened and neither announced itself:
//
//   1. DUPLICATE. HR exported "23 July" twice, nine days apart, and both were
//      committed. The two batches then sat on ONE x-position in the trend, and
//      the vs-previous delta compared across them — reading +980 where the
//      truth was +149 (fixed in #814; this notice is the upstream half).
//   2. STALE. A file whose content is current but whose filename still says an
//      older date lands "behind" a batch already committed, so the trend walks
//      backwards and the import reads as weeks old on arrival.
//
// Both are recoverable at the preview step by cancelling and re-uploading the
// file renamed to its TRUE date — cheap then, permanent once committed. So this
// is a notice, not a block: a same-date re-import is sometimes exactly right
// (a corrected re-export of the same list), and the admin is the one who knows
// which case this is.
//
// Pure — no Supabase, no React. The caller supplies the committed batches.

import { phtDateOf } from '@/lib/datetime/pht'

export interface CommittedBatchSummary {
  /** The batch's own as-of date, null when its filename carried none. */
  fileDate: string | null
  importedAt: string
  sourceFilename: string | null
}

export interface FileDateConflictMatch {
  /** 'YYYY-MM-DD' PHT date the batch was committed — what the notice shows. */
  importedOn: string
  /** Raw commit timestamp. Identity, not display: two batches can be committed
   *  on one PHT day, so `importedOn` cannot tell them apart. */
  importedAt: string
  sourceFilename: string | null
}

export type FileDateConflict =
  | {
      kind: 'duplicate'
      /** The as-of date this file shares with already-committed batches. */
      fileDate: string
      /** Newest commit first. */
      matches: FileDateConflictMatch[]
    }
  | {
      kind: 'older'
      fileDate: string
      /** As-of date of the newest committed batch this one falls behind. */
      latestFileDate: string
      latest: FileDateConflictMatch
    }

/** The date a batch occupies on the trend: its file_date, or the PHT date it
 *  was committed when the filename carried none. Mirrors `toBacklogPoints` —
 *  a check that disagreed with the chart would flag the wrong pairs. */
function asOfDate(b: CommittedBatchSummary): string {
  return b.fileDate ?? phtDateOf(b.importedAt)
}

function toMatch(b: CommittedBatchSummary): FileDateConflictMatch {
  return {
    importedOn: phtDateOf(b.importedAt),
    importedAt: b.importedAt,
    sourceFilename: b.sourceFilename,
  }
}

/**
 * Compares an incoming file's as-of date against the committed history.
 * Returns null when the date is new and the newest one — the ordinary case.
 *
 * `fileDate` null returns null too: an undated filename is already called out
 * by its own preview notice, and it has no date to conflict with.
 *
 * Duplicate outranks older, since a shared date is the more damaging of the two
 * (it survives into the trend permanently) and an out-of-order file is usually
 * a duplicate as well.
 */
export function checkFileDate(
  fileDate: string | null,
  committed: CommittedBatchSummary[],
): FileDateConflict | null {
  if (!fileDate) return null

  const byNewestCommit = [...committed].sort(
    (a, b) => Date.parse(b.importedAt) - Date.parse(a.importedAt),
  )

  const matches = byNewestCommit.filter((b) => asOfDate(b) === fileDate)
  if (matches.length > 0) {
    return { kind: 'duplicate', fileDate, matches: matches.map(toMatch) }
  }

  let newest: CommittedBatchSummary | null = null
  for (const b of byNewestCommit) {
    if (!newest || asOfDate(b) > asOfDate(newest)) newest = b
  }
  if (newest && asOfDate(newest) > fileDate) {
    return {
      kind: 'older',
      fileDate,
      latestFileDate: asOfDate(newest),
      latest: toMatch(newest),
    }
  }

  return null
}

/**
 * Did the history change under an open preview? A preview can sit on screen for
 * hours; if another import commits meanwhile, the admin would confirm against a
 * comparison that no longer holds — and the duplicate they were never warned
 * about becomes permanent.
 *
 * True only when the LATER check found something the earlier one did not:
 * a new same-date commit, a duplicate where there was none, or a newer batch
 * that this file now falls behind. A conflict the admin already read and
 * accepted at preview is not re-raised.
 */
export function conflictWorsened(
  before: FileDateConflict | null,
  after: FileDateConflict | null,
): boolean {
  if (!after) return false
  if (!before) return true
  if (before.kind !== after.kind) return true

  if (after.kind === 'duplicate' && before.kind === 'duplicate') {
    const seen = new Set(before.matches.map((m) => m.importedAt))
    return after.matches.some((m) => !seen.has(m.importedAt))
  }
  if (after.kind === 'older' && before.kind === 'older') {
    return after.latest.importedAt !== before.latest.importedAt
  }
  return false
}

export interface BoundedFileDate {
  /** The date to stage — the filename's own, or null when it was unusable. */
  fileDate: string | null
  /** The filename's date when it was refused for being after `today`. */
  ignoredFutureDate: string | null
}

/**
 * Applies the manual as-of edit's rule ("cannot be in the future") to the date
 * parsed from a filename. A swapped day/month (`20261211` uploaded on
 * 2026-11-11) would otherwise be staged as the batch's as-of date and put the
 * batch ahead of every real import on the trend, age the commit diff against a
 * day that has not happened, and flag every later correctly-dated import as
 * older. A future date is dropped to null — the same "no date in the filename"
 * path the preview already handles — and reported so the notice can say why.
 * Today itself is kept. `today` is the PHT day, ISO `YYYY-MM-DD`.
 */
export function boundFilenameDate(fileDate: string | null, today: string): BoundedFileDate {
  if (fileDate !== null && fileDate > today) return { fileDate: null, ignoredFutureDate: fileDate }
  return { fileDate, ignoredFutureDate: null }
}
