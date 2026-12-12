// lib/ics/rfc5545.ts
// Minimal RFC5545 iCalendar primitives (line folding, text escaping, date and
// timestamp formatting). No external deps. Shared by every .ics producer —
// originally written for the website-leads site survey, now also used by the
// 201 clinic-month calendar download.

import { addDaysPHT } from '@/lib/datetime/pht'

/**
 * RFC5545 §3.1 line folding: break content lines longer than 75 UTF-8 octets
 * at or before the limit, joining continuations with CRLF + a single space.
 * Short lines are returned unchanged (folding a short line is a no-op).
 */
export function foldLine(line: string): string {
  const bytes = Buffer.from(line, 'utf8')
  if (bytes.length <= 75) return line
  const chunks: string[] = []
  let buf = Buffer.alloc(0)
  for (const ch of line) {
    const chBuf = Buffer.from(ch, 'utf8')
    // first line max 75 octets; continuation lines max 74 (leading space counts toward the 75 wire limit)
    const limit = chunks.length === 0 ? 75 : 74
    if (buf.length + chBuf.length > limit) { chunks.push(buf.toString('utf8')); buf = Buffer.alloc(0) }
    buf = Buffer.concat([buf, chBuf])
  }
  if (buf.length) chunks.push(buf.toString('utf8'))
  return chunks.join('\r\n ')
}

export function icsEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')
}

/** 'yyyy-mm-dd' → 'yyyymmdd' (for DTSTART;VALUE=DATE). */
export function ymdToIcsDate(ymd: string): string {
  return ymd.replace(/-/g, '')
}

/** Next calendar day of 'yyyy-mm-dd' as 'yyyymmdd' — a VEVENT all-day DTEND is exclusive. */
export function nextDayIcsDate(ymd: string): string {
  return addDaysPHT(ymd, 1).replace(/-/g, '')
}

/** ISO timestamp → 'yyyymmddThhmmssZ' (UTC, basic format). */
export function icsStamp(iso: string): string {
  return new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}
