// lib/sa-payroll/day-flag-rules.ts
//
// Pure input rules of the SA payroll day flags (A2 day reviews PR 2). Client-safe: no imports. The same 1-500 bound lives in the
// table's check constraint (sa_payroll_day_flags_note_len: char_length BETWEEN 1 AND 500 AND note ~ '\S'); here it is applied to the TRIMMED text,
// in UTF-16 units, so the app is never looser than the database: an all-whitespace note trims to '' and is refused before any write.

export const DAY_FLAG_NOTE_MAX = 500
export const DAY_FLAG_NOTE_ERROR = 'Write a note of 1 to 500 characters.'

export function cleanFlagNote(raw: unknown): { ok: true; note: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: DAY_FLAG_NOTE_ERROR }
  const note = raw.trim()
  if (note.length < 1 || note.length > DAY_FLAG_NOTE_MAX) return { ok: false, error: DAY_FLAG_NOTE_ERROR }
  return { ok: true, note }
}

/** A real calendar date key (YYYY-MM-DD). Noon-UTC anchored round trip, so no host timezone can shift it (invariant 5). */
export function isDateKey(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(`${s}T12:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

export function isUuid(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)
}

/** Inclusive on both ends; all three are date keys, so string comparison is calendar comparison. */
export function dateInPeriod(date: string, start: string, end: string): boolean {
  return date >= start && date <= end
}
