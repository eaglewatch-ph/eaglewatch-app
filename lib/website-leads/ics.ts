// lib/website-leads/ics.ts
// Site-survey VEVENT builder. RFC5545 primitives live in lib/ics/rfc5545.ts.
import { foldLine, icsEscape, ymdToIcsDate, nextDayIcsDate, icsStamp } from '@/lib/ics/rfc5545'

export function buildSurveyIcs(args: {
  uid: string
  date: string         // 'yyyy-mm-dd' — all-day event
  summary: string
  description?: string
  location?: string
  dtstamp: string      // ISO timestamp (pass explicitly for deterministic output)
}): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Eaglewatch//Website Survey//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${args.uid}`,
    `DTSTAMP:${icsStamp(args.dtstamp)}`,
    `DTSTART;VALUE=DATE:${ymdToIcsDate(args.date)}`,
    `DTEND;VALUE=DATE:${nextDayIcsDate(args.date)}`,
    `SUMMARY:${icsEscape(args.summary)}`,
  ]
  if (args.description) lines.push(`DESCRIPTION:${icsEscape(args.description)}`)
  if (args.location) lines.push(`LOCATION:${icsEscape(args.location)}`)
  lines.push('END:VEVENT', 'END:VCALENDAR')
  return lines.map(foldLine).join('\r\n') + '\r\n'
}
