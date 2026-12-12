// lib/soundoff/hours-range.ts
// The hours a guard may file on an End of Duty: the sound-off form's own range (NewGuardSoundoffForm: min 0.5, max 24). hours_rendered is
// numeric(5,2) on guard_soundoffs and dtr_entries, so anything past 999.99 fails the write with "numeric field overflow" (#2450).
export const MIN_SOUNDOFF_HOURS = 0.5
export const MAX_SOUNDOFF_HOURS = 24

export const SOUNDOFF_HOURS_ERROR = `Hours rendered must be a number between ${MIN_SOUNDOFF_HOURS} and ${MAX_SOUNDOFF_HOURS}.`

/** True for a finite number inside the form's range. */
export function isSoundoffHoursInRange(hours: number): boolean {
  return Number.isFinite(hours) && hours >= MIN_SOUNDOFF_HOURS && hours <= MAX_SOUNDOFF_HOURS
}

/** The correction forms (staff edit, SA backfill, the guard's own edit) take 0-48; an End in them always carries hours. */
export const MAX_CORRECTION_HOURS = 48
export const CORRECTION_HOURS_ERROR = `Hours must be between 0 and ${MAX_CORRECTION_HOURS}.`
export function isCorrectionHoursInRange(hours: unknown): hours is number {
  return typeof hours === 'number' && Number.isFinite(hours) && hours >= 0 && hours <= MAX_CORRECTION_HOURS
}

/** Largest value numeric(5,2) holds (hours_rendered / hours_worked). A derived gap above this cannot be stored. */
export const MAX_STORABLE_HOURS = 999.99
