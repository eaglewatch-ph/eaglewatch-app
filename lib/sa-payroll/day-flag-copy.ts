// lib/sa-payroll/day-flag-copy.ts
//
// Client-safe (no imports). The fixed refusal copy of the flag / clear actions, shared by the server actions (which return it) and the
// admin FlagDayPanel (which recognises the stale ones to leave a breadcrumb and refresh once: the panel is showing a state the server has
// moved past). Same shape as day-review-copy.ts; a 'use server' file can only export async functions, so the strings live here.

export const FLAG_BAD_INPUT = 'This day could not be flagged — reload and try again.'
/** The DMC was approved / denied / withdrawn since the page rendered. */
export const FLAG_NOT_PENDING = 'This payroll is no longer pending.'
export const FLAG_OUT_OF_PERIOD = 'That day is outside this payroll period.'
/** Another admin flagged this day since the page rendered. */
export const FLAG_ALREADY_OPEN = 'This day already has an open flag — clear it first.'
/** Another admin cleared this flag since the page rendered. */
export const FLAG_ALREADY_CLEARED = 'This flag was already cleared.'

/** True for a refusal that means "your panel is behind the data": the component refreshes once so the admin sees what the server now holds. */
export function isDayFlagStaleRefusal(message: string): boolean {
  return message === FLAG_NOT_PENDING || message === FLAG_ALREADY_OPEN || message === FLAG_ALREADY_CLEARED
}
