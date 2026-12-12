// lib/sa-payroll/corrections/fix-window.ts  (pure, no clock, no I/O)
// The QUERY bound for "which stored fixes could touch these payroll periods?": the one place the applied-fix count (applied-counts.ts) and the DMC
// card (dmc-fixes.ts via history.ts) narrow their corrections read, so neither fetches an SA's whole correction history.
//
// What the in-memory rule keys on (period-touch.ts): the PHT dates of the target snapshot's submitted_at and of the committed time
// (reviewer_proposed_at ?? proposed_at). Only the snapshot is a reliable single key: it exists on every row (jsonb NOT NULL), while the committed
// time is null for trash / day off. And the committed time is never further from the snapshot than the correction-shape rules allow (add_end /
// add_start within ADD_EVENT_MAX_GAP_MS = 24 h, correct_time within CORRECT_TIME_MAX_SHIFT_MS = 48 h; enforced by the SA request AND by the approve RPC
// at the reviewer's time too), so a fix with an instant inside the periods has its snapshot inside the periods widened by the larger of the two.
//
// The bound is a superset of the rows the rule can accept, never a subset:
//  - the window is the UNION (earliest start .. latest end) of the periods involved, PHT day bounds (phtDayBoundsUtc, never UTC midnight), widened by the slack;
//  - the snapshot instant is compared as TEXT (`target_snapshot->>submitted_at`): the stored form is the fixed-width ms ISO-Z image (to_char in
//    sa_soundoff_image_ms, which the approve path compares with equality), so text order is time order;
//  - a row whose snapshot instant is missing or is NOT a valid canonical instant is always fetched, so the strict reader still meets it and answers "unknown" (never a quiet skip).
//    "Valid" is decided by CANONICAL_INSTANT, a strict anchored regex (real month 01-12, real day for that month incl. leap-year Feb 29, hour 00-23, minute/second 00-59, 3 ms digits, Z),
//    NOT by a loose shape like 20*Z: a malformed value such as 2026-13-01T00:00:00.000Z or 2026-05-01T25:00:00.000Z matches the loose shape yet sorts outside the text bounds, so it would be
//    dropped by the query and never reach the reader. Only a value that is a genuine instant is subject to the window. This also closes the calendar-invalid days (Feb 30, Apr 31, Feb 29 of a
//    non-leap year): JS Date.parse ROLLS those over to a real instant (so the reader does not throw), but their text sorts away from that instant, so they are fetched rather than windowed.
//    Nothing is left over: for a value that matches the regex, text order IS time order.
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { ADD_EVENT_MAX_GAP_MS, CORRECT_TIME_MAX_SHIFT_MS } from './rules'

/** The widest distance between a fix's committed time and its target's snapshot instant. */
export const FIX_SLACK_MS = Math.max(ADD_EVENT_MAX_GAP_MS, CORRECT_TIME_MAX_SHIFT_MS)

const SNAPSHOT_AT = 'target_snapshot->>submitted_at'

// Pieces of the canonical `YYYY-MM-DDTHH:MM:SS.mmmZ` image. Character classes only (no backslashes, no commas, no quotes) so the pattern needs just PostgREST double-quoting for its parentheses.
const LEAP_YEAR = '([0-9]{2}(0[48]|[2468][048]|[13579][26])|([02468][048]|[13579][26])00)' // divisible by 4; centuries only when divisible by 400
const ANY_YEAR = '[0-9]{4}'
const DAY_31 = '(0[1-9]|[12][0-9]|3[01])'
const DAY_30 = '(0[1-9]|[12][0-9]|30)'
const DAY_28 = '(0[1-9]|1[0-9]|2[0-8])'
const DATE = `(${ANY_YEAR}-(0[13578]|1[02])-${DAY_31}|${ANY_YEAR}-(0[469]|11)-${DAY_30}|${ANY_YEAR}-02-${DAY_28}|${LEAP_YEAR}-02-29)`
const TIME = 'T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z'
/** A POSIX regex (Postgres `~`) matching exactly the valid canonical fixed-width ISO-Z instants. Exported for its test. */
export const CANONICAL_INSTANT = `^${DATE}${TIME}$`

export type FixWindow = { gteUtc: string; lteUtc: string }

/** The slack-widened UTC bounds of the union of these periods (PHT dates, inclusive). Null when there are none. */
export function fixWindowFor(periods: { start_date: string; end_date: string }[]): FixWindow | null {
  if (periods.length === 0) return null
  const start = periods.reduce((m, p) => (p.start_date < m ? p.start_date : m), periods[0].start_date)
  const end = periods.reduce((m, p) => (p.end_date > m ? p.end_date : m), periods[0].end_date)
  return {
    gteUtc: new Date(Date.parse(phtDayBoundsUtc(start).gteUtc) - FIX_SLACK_MS).toISOString(),
    lteUtc: new Date(Date.parse(phtDayBoundsUtc(end).lteUtc) + FIX_SLACK_MS).toISOString(),
  }
}

/** The PostgREST `or=` logic tree for the bound (see the header for why each branch is there). */
export function fixWindowFilter(w: FixWindow): string {
  return [
    `${SNAPSHOT_AT}.is.null`,
    `${SNAPSHOT_AT}.not.match."${CANONICAL_INSTANT}"`,   // double-quoted: the pattern holds parentheses and | (PostgREST reserved characters in a logic tree)
    `and(${SNAPSHOT_AT}.gte.${w.gteUtc},${SNAPSHOT_AT}.lte.${w.lteUtc})`,
  ].join(',')
}

/** Narrow a corrections query to the window. `q` is any supabase-js filter builder. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const withFixWindow = (q: any, w: FixWindow): any => q.or(fixWindowFilter(w))
