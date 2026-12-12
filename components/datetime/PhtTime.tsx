// An on-screen PHT time of day: the SAME text as formatPhtTimeIso (lib/datetime/pht.ts), wrapped
// in <time dateTime="<ISO instant>"> — a machine-readable instant for tests, browser translation
// and tools. No hooks, no 'use client', no clock read — renders identically in server and client
// trees. The text is ALWAYS the helper's own output for the same arguments, including for
// null / '' / invalid input; `dateTime` is emitted only for a string that parses to a valid HTML instant (years 0001–9999), otherwise a
// plain <span> with no `title`. In a string context (PDF, email, CSV, an attribute) call
// formatPhtTimeIso instead.
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import { formatPhtDateTime, parsePhtInstant } from '@/lib/datetime/pht-datetime'
import { htmlInstantOf } from './html-datetime'

type Props = {
  value: string
  hour12?: boolean
  className?: string
  /** Hover text. `true` = the full instant ("Sun, October 4, 2026 at 8:05 PM"). */
  title?: string | true
}

export function PhtTime({ value, hour12, className, title }: Props) {
  const text = hour12 === undefined ? formatPhtTimeIso(value) : formatPhtTimeIso(value, hour12)
  // A runtime typeof check: `new Date(null)` is epoch 0, so a null that slips through an untyped
  // boundary would otherwise parse.
  if (typeof value !== 'string' || value === '') return <span className={className}>{text}</span>
  const d = parsePhtInstant(value) // not new Date: a non-existent day is Invalid in every engine, like the helper's text
  const iso = htmlInstantOf(d) // null: Invalid, or a year outside 0001–9999 (no valid HTML instant)
  if (iso === null) return <span className={className}>{text}</span>
  const tip = title === true
    ? formatPhtDateTime(value, 'weekdayLong', hour12 === false ? { hour12: false } : undefined)
    : title
  return <time dateTime={iso} className={className} title={tip}>{text}</time>
}
