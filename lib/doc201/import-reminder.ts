// lib/doc201/import-reminder.ts
// Pure decision logic for the doc201 (201-list) import-staleness reminder
// cron. No server imports → unit-testable. Dates are PHT calendar strings
// (YYYY-MM-DD). Mirrors lib/mcdo-stores/import/reminder.ts's shape/naming —
// see that file for the sibling cron's version of this same pattern.

import { DOC201_IMPORT_STALE_DAYS } from './expiry'
import { staleColumns, neverCarriedColumns, type Doc201Freshness, type StaleColumn } from './freshness'

/** Re-nudge cadence while stale, so the admin inbox doesn't get a fresh row
 *  every single day. */
export const RENUDGE_DAYS = 7

/** Whole days from `from` → `to` (both YYYY-MM-DD), noon-anchored so DST/TZ
 *  never shift the count. Negative if `to` precedes `from`. */
export function daysBetween(from: string, to: string): number {
  const a = new Date(`${from}T12:00:00Z`).getTime()
  const b = new Date(`${to}T12:00:00Z`).getTime()
  return Math.round((b - a) / 86_400_000)
}

export type Doc201ImportReminderInput = {
  /** PHT calendar date (YYYY-MM-DD) of the newest COMMITTED import, or null
   *  when no committed batch exists yet. The route converts the batch's
   *  `imported_at` timestamptz via phtDateOf() before calling in — this fn
   *  never sees a raw ISO timestamp. */
  lastImportedAt: string | null
  /** Re-nudge cursor (`doc201.import_reminder.last_nudge_date` in
   *  app_settings), or '' before the first nudge has ever fired. */
  lastNudgeDate: string
  /** PHT "today" (YYYY-MM-DD). */
  today: string
}

export type Doc201ImportReminderDecision =
  | { kind: 'fresh'; daysSince: number; neverImported: false }
  | {
      kind: 'skip_renudge'
      daysSince: number | null
      neverImported: boolean
      lastNudgeDate: string
    }
  | { kind: 'nudge'; daysSince: number | null; neverImported: boolean }

/**
 * fresh        = newest committed import is within DOC201_IMPORT_STALE_DAYS
 *                (daysSince <= threshold; never true when neverImported).
 * skip_renudge = stale, but the re-nudge cursor is still within RENUDGE_DAYS
 *                — computed fully, just skip the notify + cursor write.
 * nudge        = stale and the re-nudge window has elapsed (or never
 *                nudged) — caller should notify admins + advance the cursor.
 */
export function decideDoc201ImportReminder(
  input: Doc201ImportReminderInput,
): Doc201ImportReminderDecision {
  const neverImported = input.lastImportedAt == null
  const daysSince = neverImported
    ? null
    : daysBetween(input.lastImportedAt as string, input.today)
  const stale = neverImported || (daysSince as number) > DOC201_IMPORT_STALE_DAYS

  if (!stale) {
    return { kind: 'fresh', daysSince: daysSince as number, neverImported: false }
  }

  const lastNudge = (input.lastNudgeDate ?? '').trim()
  const renudgeElapsed = !lastNudge || daysBetween(lastNudge, input.today) >= RENUDGE_DAYS
  if (!renudgeElapsed) {
    return { kind: 'skip_renudge', daysSince, neverImported, lastNudgeDate: lastNudge }
  }

  return { kind: 'nudge', daysSince, neverImported }
}

// ---------------------------------------------------------------------------
// Per-COLUMN staleness — the same tripwire as above, one level down.
//
// The check above asks "is a 201 list arriving at all". A file can arrive
// every week and still leave a document type frozen: three of the eight grid
// columns are optional at source, and an export that drops one writes nothing
// for it. Whoever ran that import saw an amber preview notice; nobody else saw
// anything, and by the next export it is invisible. Twenty-one days later
// those dates are exactly as stale as if no list had been imported at all —
// which is the argument for reusing the same threshold rather than inventing a
// second one.
//
// What this deliberately does NOT do is treat it as the same PROBLEM. The
// remedy differs: the import-staleness nudge says "run an import", and here
// that is actively wrong advice — imports are running. The column has to be
// restored in HR's export template, which is a conversation, not a click.
// Hence a separate kind, a separate cursor, and separate wording.
// ---------------------------------------------------------------------------

/** Stable identity for a set of stale columns, so a CHANGE in which columns
 *  are stale re-nudges immediately instead of waiting out the re-nudge window.
 *  Chest PA joining an already-stale APE is new information; repeating "APE is
 *  stale" every day is not. */
export function columnStalenessFingerprint(stale: readonly StaleColumn[]): string {
  return [...stale.map((t) => t.key)].sort().join(',')
}

/** Cursor value written to app_settings: `YYYY-MM-DD|key,key`. A bare date
 *  (no pipe) is read as an unknown fingerprint, so the first run after this
 *  ships re-nudges once — deliberate, not a bug: it is how a pre-existing
 *  stale column gets announced at all. */
export function parseColumnStalenessCursor(raw: string): { date: string; fingerprint: string } {
  const [date = '', fingerprint = ''] = (raw ?? '').trim().split('|')
  return { date, fingerprint }
}

export function formatColumnStalenessCursor(today: string, fingerprint: string): string {
  return `${today}|${fingerprint}`
}

export type Doc201ColumnStalenessDecision =
  | { kind: 'clear'; stale: StaleColumn[]; neverCarried: string[] }
  | { kind: 'suppressed_import_stale'; stale: StaleColumn[]; neverCarried: string[] }
  | { kind: 'skip_renudge'; stale: StaleColumn[]; neverCarried: string[]; lastNudgeDate: string }
  | { kind: 'nudge'; stale: StaleColumn[]; neverCarried: string[]; fingerprint: string }

export type Doc201ColumnStalenessInput = {
  /** Per-type freshness over the committed batches, newest-first. */
  freshness: Doc201Freshness
  /** True when the whole-import check above already found the newest import
   *  stale. The per-column nudge is then suppressed: the admin's first move is
   *  to run an import, and two notifications about one silence is noise. The
   *  columns are still REPORTED (and still drive the degraded verdict) — only
   *  the notify is held back. */
  importStale: boolean
  /** `doc201.column_staleness.last_nudge` in app_settings, or '' before the
   *  first nudge. */
  cursor: string
  /** PHT "today" (YYYY-MM-DD). */
  today: string
  /** Defaults to DOC201_IMPORT_STALE_DAYS — see the block comment. */
  thresholdDays?: number
}

/**
 * clear                  = no lagging column has stood still past the threshold.
 * suppressed_import_stale= some have, but no import at all is overdue too —
 *                          report, don't notify.
 * skip_renudge           = same set of stale columns, still inside the
 *                          re-nudge window.
 * nudge                  = a newly-stale set, or the window has elapsed —
 *                          caller should notify + write the cursor.
 */
export function decideDoc201ColumnStaleness(
  input: Doc201ColumnStalenessInput,
): Doc201ColumnStalenessDecision {
  const threshold = input.thresholdDays ?? DOC201_IMPORT_STALE_DAYS
  const stale = staleColumns(input.freshness, input.today, threshold)
  const neverCarried = neverCarriedColumns(input.freshness).map((t) => t.label)

  if (stale.length === 0) return { kind: 'clear', stale, neverCarried }
  if (input.importStale) return { kind: 'suppressed_import_stale', stale, neverCarried }

  const fingerprint = columnStalenessFingerprint(stale)
  const { date: lastNudgeDate, fingerprint: lastFingerprint } = parseColumnStalenessCursor(input.cursor)
  const unchanged = lastFingerprint === fingerprint
  const renudgeElapsed = !lastNudgeDate || daysBetween(lastNudgeDate, input.today) >= RENUDGE_DAYS
  if (unchanged && !renudgeElapsed) {
    return { kind: 'skip_renudge', stale, neverCarried, lastNudgeDate }
  }

  return { kind: 'nudge', stale, neverCarried, fingerprint }
}
