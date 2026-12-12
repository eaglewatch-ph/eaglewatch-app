// Pure rule for the "Auto-suggested: X hrs" / stale-start note on the guard
// sound-off form (app/dashboard/reports/guard/soundoff/new/).
//
// The page used to bound the "today's Start" lookup at server-local midnight
// (`new Date().setHours(0,0,0,0)`), which on Vercel is UTC midnight = 08:00
// PHT — an off-by-8h bug (CLAUDE.md invariant #5). Simply swapping in
// `phtDayBoundsUtc` (true PHT midnight) is ALSO wrong here: over 60 days of
// prod End sound-offs, a PHT-midnight bound finds the right Start only 48% of
// the time, because 52% of shifts are night shifts that cross midnight.
//
// The correct anchor is the guard's OPEN Start — the same unbounded
// "latest start/end" lookup `submitGuardSoundoff`'s own pairing trigger uses
// (see lib/soundoff/pair.ts) — not a calendar-day window at all. This module
// classifies that lookup's result into what the form should show.

export type LatestWorkedSoundoff = { submitted_at: string; type: string } | null

export type StartSuggestion =
  | { kind: 'open'; startAt: string }
  | { kind: 'stale'; startAt: string }
  | { kind: 'none' }

const DAY_MS = 24 * 3600 * 1000

/**
 * Classify the guard's latest worked (start/end) sound-off into a suggestion
 * for the new-sound-off form.
 *
 * - `'open'` — the latest worked sound-off is a Start no more than 24h old
 *   (inclusive boundary: exactly 24h old still counts as open). This is the
 *   Start an End filed now would close, per the same pairing the DB trigger
 *   uses — drives "Auto-suggested: X hrs".
 * - `'stale'` — a Start older than 24h with no matching End: a forgotten End
 *   (measured ~4.4% of prod cases). Too old to trust as an auto-suggest
 *   anchor, but still worth naming so the guard can enter hours manually
 *   with the right session in mind.
 * - `'none'` — the latest worked sound-off is an End (no open session), there
 *   is none at all, or the timestamp doesn't parse.
 */
export function suggestStartFor(latestWorked: LatestWorkedSoundoff, nowMs: number): StartSuggestion {
  if (!latestWorked || latestWorked.type !== 'start') return { kind: 'none' }
  const startMs = new Date(latestWorked.submitted_at).getTime()
  if (Number.isNaN(startMs)) return { kind: 'none' }
  const ageMs = nowMs - startMs
  if (ageMs <= DAY_MS) return { kind: 'open', startAt: latestWorked.submitted_at }
  return { kind: 'stale', startAt: latestWorked.submitted_at }
}
