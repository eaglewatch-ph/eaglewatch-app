// Shared precedence core for "what is this guard's duty state today", derived
// from their sound-offs. This is the single TS encoding of the rule the SQL
// trigger (apply_soundoff_to_dtr / soundoff_work_date) enforces on dtr_entries;
// keep the two in sync. Consumers:
//   • deriveTodaySoundoffState (lib/dashboard/role-home/fetchers/guard/soundoff-state)
//     — the guard/SA hero card
//   • day-offs.ts stays query-shaped but cites this module.
//
// Precedence for one guard's day (sound-offs fed ascending by submitted_at):
//   start  >  end  >  day_off
//   • A 'start' means the guard reported for duty: the latest start wins and a
//     later stray 'day_off' never flips them off duty (production mechanism 1).
//     A 'day_off' filed FIRST is overridden once the guard then starts
//     (mechanism 2).
//   • An 'end' — even an orphan end with no same-day start (an NS shift that
//     ended this morning, or an SA-backfilled end) — also shields against a
//     later 'day_off'. But an end is NOT itself an on-duty state.
//   • A 'day_off' only sticks when the guard has no worked sound-off that day.

import { phtDateOf } from '@/lib/datetime/pht'

/** PHT work-date a worked sound-off anchors to, mirroring the SQL
 *  soundoff_work_date(): a start (or day_off) belongs to its own PHT date; an
 *  end belongs to the PHT date of the matching OPEN start it closes (else its
 *  own date — an orphan end). Feed the guard's start/end sound-offs ascending
 *  by submitted_at. Used by the Day-Off submit guard so it refuses exactly the
 *  cases the DB trigger would no-op (start OR end anchored to the date). */
export function anchoredWorkDatePHT(
  so: { type: string; submitted_at: string },
  guardSoundoffsAsc: { type: string; submitted_at: string }[],
): string {
  if (so.type !== 'end') return phtDateOf(so.submitted_at)
  let openStart: { submitted_at: string } | null = null
  for (const s of guardSoundoffsAsc) {
    if (s.submitted_at >= so.submitted_at) break
    if (s.type === 'start') openStart = s
    else if (s.type === 'end') openStart = null // this end closed the pending start
  }
  return phtDateOf((openStart ?? so).submitted_at)
}

/** Pure per-guard reducer: the winning sound-off under the precedence above,
 *  or null when the list is empty. Rows must be ascending by submitted_at. */
export function pickDutyWinner<T extends { type: string }>(soundoffsAsc: T[]): T | null {
  let winner: T | null = null
  for (const so of soundoffsAsc) {
    if (so.type === 'start') {
      winner = so // latest start always wins
    } else if (so.type === 'end') {
      if (winner?.type !== 'start') winner = so // end beats day_off / nothing, never a start
    } else {
      // day_off: only sticks when nothing worked (no start, no end) has been seen
      if (winner?.type !== 'start' && winner?.type !== 'end') winner = so
    }
  }
  return winner
}
