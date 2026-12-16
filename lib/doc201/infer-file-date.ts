// lib/doc201/infer-file-date.ts
//
// "What is the earliest day this export could possibly have been taken?"
//
// A 201 export carries its as-of date only in its FILENAME, and that token has
// now been wrong three times in seven imports (rounds 4, 6 and 7 — the worst
// was 15 days stale while the contents were current to the day). The date is
// not cosmetic: it is what the backlog trend plots, what `countExpiredActive-
// Scope` measures the headline number against, what the newly-expired window
// runs from and what the per-type freshness chips read. A stale token silently
// mis-dates all of it, and `checkFileDate` only catches the two cases where the
// token collides with or falls behind an ALREADY-COMMITTED batch — a file
// stamped a week early still sails straight through.
//
// The file can date itself, though, and the argument is a proof rather than a
// guess:
//
//   A document valid for at most 12 months and expiring on E was issued on or
//   after E − 12 months. A document cannot be issued after the export that
//   lists it was taken. Therefore  asOf ≥ max(E − 12 months)  over every such
//   document in the file.
//
// That is a LOWER BOUND, so it can only ever prove "this file is at least this
// new" — never "this file is older than it says". Two guards keep it honest:
//
//   * Only doc types whose real-world validity never exceeds 12 months take
//     part (DOC201_ASOF_BOUND_KEYS). Neuro-Psych runs five years in this data
//     (max 2031-09-09) and the security licence longer still (2208-09-20);
//     treating either as annual would date every export years into the future.
//   * Any implied issue date AFTER the upload day is discarded as impossible.
//     This is what neutralises HR's far-future year typos — an NBI keyed as
//     2105-07-14 implies an issue in 2104 and is thrown away, where a naive
//     `max(expiry)` would have dated the export to the next century.
//
// A single mistyped expiry can still pull the bound a few days late, which is
// exactly why this reports rather than decides: the caller shows the date with
// its supporting evidence and the admin confirms it. Pure — no Supabase, no
// React.

import { addDaysPHT, diffDaysPHT } from '@/lib/datetime/pht'
import { DOC201_DOC_SHORT_LABELS, type Doc201DocKey } from './expiry'
import type { Doc201ParsedRow } from './types'

/** Doc types that can bound the as-of date: real-world validity never exceeds
 *  12 months, so `expiry − 12 months` is a sound lower bound on issue. Excludes
 *  `neuro_psych` (multi-year in this data) and `training_sbr` (the license
 *  training certificate: no known validity, so no sound bound) — and the security licence never
 *  reaches here at all, since it is not a `Doc201DocKey`. */
export const DOC201_ASOF_BOUND_KEYS: readonly Doc201DocKey[] = [
  'drug_test',
  'nbi_clearance',
  'barangay_clearance',
  'police_clearance',
  'medical_cert',
  'chest_xray',
]

/** Documents implying an issue date within this many days of the bound count
 *  as corroboration. A lone document setting the date could be a typo; a
 *  trickle across the preceding week is a real export cadence. */
export const DOC201_ASOF_CORROBORATION_DAYS = 7

/** How many worked examples the notice shows. */
const SAMPLE_SIZE = 3

export interface Doc201AsOfEvidence {
  key: Doc201DocKey
  /** Short label ('NBI', 'Drug Test') — the notice names the document type. */
  label: string
  expiry: string
  impliedIssue: string
}

export interface Doc201InferredAsOf {
  /** Earliest day this export could have been taken. Never after `uploadedOn`. */
  earliestAsOf: string
  /** Documents implying an issue date on exactly `earliestAsOf`. */
  supportingDocs: number
  /** Documents implying an issue date in the trailing corroboration window,
   *  `earliestAsOf` included. One is weak evidence; a dozen is a cadence. */
  corroboratingDocs: number
  /** Newest-first worked examples, at most SAMPLE_SIZE. */
  sample: Doc201AsOfEvidence[]
}

/**
 * `iso` minus one calendar year, clamped so 29 Feb lands on 28 Feb rather than
 * rolling forward into March. Erring EARLIER matters: the result is a lower
 * bound, and a bound one day too strong would invent a staleness that is not
 * there. Anchored at noon UTC per the PHT date-string convention.
 */
function minusOneYear(iso: string): string {
  const [y, m, d] = iso.split('-')
  const year = Number(y) - 1
  if (m === '02' && d === '29') {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    return `${year}-02-${leap ? '29' : '28'}`
  }
  return `${year}-${m}-${d}`
}

/**
 * Derives the earliest possible as-of date from the file's own contents.
 * Returns null when nothing in the file can bound it — no bounded doc type
 * carried a date, or every one of them implied an impossible future issue.
 *
 * `uploadedOn` is the PHT day the file was handed to the importer; it is the
 * ceiling, so the result is always a real, non-future date.
 */
export function inferAsOfDate(
  rows: readonly Doc201ParsedRow[],
  uploadedOn: string,
): Doc201InferredAsOf | null {
  const evidence: Doc201AsOfEvidence[] = []
  for (const row of rows) {
    for (const key of DOC201_ASOF_BOUND_KEYS) {
      const expiry = row.expiries[key]
      if (!expiry) continue
      const impliedIssue = minusOneYear(expiry)
      // Impossible: nothing in the file can have been issued after the export
      // was taken. This is the filter that defuses the far-future year typos.
      if (impliedIssue > uploadedOn) continue
      evidence.push({ key, label: DOC201_DOC_SHORT_LABELS[key], expiry, impliedIssue })
    }
  }
  if (evidence.length === 0) return null

  evidence.sort((a, b) => (a.impliedIssue < b.impliedIssue ? 1 : a.impliedIssue > b.impliedIssue ? -1 : 0))
  const earliestAsOf = evidence[0].impliedIssue
  const windowStart = addDaysPHT(earliestAsOf, -DOC201_ASOF_CORROBORATION_DAYS)

  return {
    earliestAsOf,
    supportingDocs: evidence.filter((e) => e.impliedIssue === earliestAsOf).length,
    corroboratingDocs: evidence.filter((e) => e.impliedIssue > windowStart).length,
    sample: evidence.slice(0, SAMPLE_SIZE),
  }
}

export interface Doc201AsOfStaleness {
  /** The date the file's contents prove it cannot predate. */
  suggested: string
  /** Days the filename's token falls short, or null when it carried no date. */
  staleByDays: number | null
}

/**
 * Is the filename's date provably too early? Null on the ordinary path — the
 * token is on or after the bound, or the file offered no evidence.
 *
 * A filename date LATER than the bound is never flagged: the bound only proves
 * a floor, and an export genuinely taken after its newest document is the
 * normal case.
 */
export function asOfStaleness(
  fileDate: string | null,
  inferred: Doc201InferredAsOf | null,
): Doc201AsOfStaleness | null {
  if (!inferred) return null
  if (fileDate === null) return { suggested: inferred.earliestAsOf, staleByDays: null }
  if (fileDate >= inferred.earliestAsOf) return null
  return {
    suggested: inferred.earliestAsOf,
    staleByDays: diffDaysPHT(fileDate, inferred.earliestAsOf),
  }
}
