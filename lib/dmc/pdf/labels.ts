/** Printed text for DMC PDFs. Dates are plain YYYY-MM-DD work dates, read at UTC noon so no zone can shift the day. */
export const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']

/** "Sep 19" — the supplement's Date column (the period header already carries the year). */
export function monthDayLabel(iso: string): string {
  const d = new Date(iso + 'T12:00:00Z')
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`
}

/** "Sep 19, 2026" — the period header. */
export function longDateLabel(iso: string): string {
  const d = new Date(iso + 'T12:00:00Z')
  return `${monthDayLabel(iso)}, ${d.getUTCFullYear()}`
}

/** "Group No." value: an ungrouped branch (formatDmcGroupNo returns '', also frozen that way) prints a dash, not a blank. */
export function groupNoText(value: number | string | null | undefined): string {
  const v = value == null ? '' : String(value).trim()
  return v || '—'
}
