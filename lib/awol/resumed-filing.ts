// lib/awol/resumed-filing.ts
//
// Pure triage of an open AWOL candidate against the guard's DTR record.
//
// WHY THIS EXISTS. The detection sweep opens an `awol_cases` row and never
// closes it — only a human dismiss, a confirm, or the `awol_auto_offramp`
// trigger does. The off-ramp only fires on an `employees.status` CHANGE, so a
// guard who simply started filing DTR again *without* a status movement leaves
// their case sitting in Review indefinitely. As of 2026-08-27 that was 39 of
// 193 open candidates, several filing attendance the same day their 80-day-old
// case was still on the queue.
//
// Those 39 are not AWOL. Mixed in with the ones who genuinely never came back
// they are pure noise, and noise on a queue like this is expensive: it makes
// the real exposure — guards with no attendance at all since we flagged them —
// impossible to see. This module splits the queue into the three states an
// admin actually acts on differently.
//
// Client-safe (no server-only imports) so the Review client can render the
// chip from the same classifier the page groups by — one source of truth, the
// way `lib/awol/address-complete.ts` is shared by the Addresses tab and the
// letter gate.

import { diffDaysPHT } from '@/lib/datetime/pht'

export type FilingBucket =
  /** DTR `present` AFTER the case was opened — the guard came back, or never
   *  actually left. Almost always a stale candidate to dismiss. */
  | 'resumed'
  /** Filed up to (or before) detection, nothing since. The real AWOL exposure. */
  | 'silent'
  /** No `present` DTR row at all, ever. NOT the same as `silent`: these are
   *  usually guards who were assigned but never started, so "stopped showing
   *  up" is the wrong story and a notice may be the wrong instrument. Kept as
   *  its own bucket rather than folded into `silent` for exactly that reason. */
  | 'never_filed'

export type FilingSignal = {
  bucket: FilingBucket
  /** Latest DTR `present` work_date ('YYYY-MM-DD'), or null if there is none. */
  lastPresent: string | null
  /** Days between detection and that last present day. Positive only in the
   *  `resumed` bucket — it is the headline number ("filed 78 days after we
   *  flagged them"), which is what makes a stale candidate obvious at a glance. */
  daysAfterDetection: number | null
  /** Days from the last present day to `today`. Null when never filed. Lets the
   *  UI distinguish "resumed, still filing yesterday" from "resumed once in
   *  June then stopped again" — the second is NOT safe to bulk-dismiss. */
  daysSinceLastPresent: number | null
}

export const BUCKET_LABEL: Record<FilingBucket, string> = {
  resumed: 'Resumed filing',
  silent: 'No DTR since detection',
  never_filed: 'Never filed DTR',
}

/** Display order: the actionable bucket first, then real exposure, then the
 *  data-quality tail. Also the filter-strip order. */
export const BUCKET_ORDER: FilingBucket[] = ['resumed', 'silent', 'never_filed']

/**
 * Classify one candidate.
 *
 * `detectedOn` is the case's own creation day ('YYYY-MM-DD', PHT) — deliberately
 * NOT `last_duty_date`. The sweep REFRESHES `last_duty_date` on unconfirmed
 * cases every night, so anchoring on it would make the window slide and a guard
 * who resumed could silently fall back out of the `resumed` bucket. `created_at`
 * is the one date on the row that never moves, and "did they file after we
 * flagged them" is the question an admin is actually asking.
 *
 * All date maths goes through `diffDaysPHT` (noon-UTC anchored), so a
 * `work_date` DATE and a PHT calendar day compare correctly regardless of the
 * host timezone.
 */
export function classifyFiling(args: {
  detectedOn: string
  lastPresent: string | null
  today: string
}): FilingSignal {
  const { detectedOn, lastPresent, today } = args

  if (!lastPresent) {
    return { bucket: 'never_filed', lastPresent: null, daysAfterDetection: null, daysSinceLastPresent: null }
  }

  const daysAfterDetection = diffDaysPHT(detectedOn, lastPresent)
  const daysSinceLastPresent = diffDaysPHT(lastPresent, today)

  // Strictly after: a present row ON the detection day is part of the picture
  // that OPENED the case (the no-show rule looks back ≥7 days), not evidence
  // the guard came back afterwards.
  if (daysAfterDetection > 0) {
    return { bucket: 'resumed', lastPresent, daysAfterDetection, daysSinceLastPresent }
  }
  return { bucket: 'silent', lastPresent, daysAfterDetection: null, daysSinceLastPresent }
}

/**
 * Short chip text. Kept here rather than in the component so the CSV export and
 * the row chip can never word the same fact differently.
 */
export function filingChipText(sig: FilingSignal): string {
  switch (sig.bucket) {
    case 'resumed':
      return `Resumed filing — last DTR ${sig.lastPresent} (${sig.daysAfterDetection}d after detection)`
    case 'silent':
      return `No DTR since detection — last filed ${sig.lastPresent}`
    case 'never_filed':
      return 'Never filed DTR'
  }
}

/**
 * Is this candidate safe to sweep up in a bulk dismiss?
 *
 * Only `resumed` rows, and only when the resumption is RECENT. A guard who
 * filed a handful of days in June and then vanished again is `resumed` by the
 * letter of the rule but is genuinely absent now — bulk-dismissing them would
 * close a live case and stop a notice that should go out. `staleAfterDays`
 * defaults to 30: they must have filed within the last month.
 *
 * The server re-derives this; it is never trusted from the client.
 */
export function isBulkDismissable(sig: FilingSignal, staleAfterDays = 30): boolean {
  return (
    sig.bucket === 'resumed' &&
    sig.daysSinceLastPresent !== null &&
    sig.daysSinceLastPresent <= staleAfterDays
  )
}

/** Default dismissal reason, so the audit row says what the evidence was. */
export function bulkDismissReason(sig: FilingSignal): string {
  return `Resumed filing — DTR present on ${sig.lastPresent}, ${sig.daysAfterDetection} day(s) after the case was opened.`
}
