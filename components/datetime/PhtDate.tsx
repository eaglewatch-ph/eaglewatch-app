// An on-screen calendar date: the SAME text as the PHT date helpers (lib/datetime/pht.ts) —
// formatDatePHT for a `date` column / "YYYY-MM-DD" key (`ymd`), formatTimestampDatePHT for an
// instant (`instant`) — wrapped in <time dateTime="YYYY-MM-DD"> so tests, browser translation and
// tools can read the day. No hooks, no 'use client', no clock read — renders identically in server
// and client trees. The text is ALWAYS the helper's own output for the same arguments (this
// component calls the helper, it never re-implements it), including for null / '' / invalid input;
// `dateTime` is emitted only when it is valid HTML AND agrees with that text, otherwise a plain
// <span> with no `title`. In a string context (PDF, email, CSV, an attribute) call the helper.
import { formatDatePHT, formatTimestampDatePHT } from '@/lib/datetime/pht'
import { formatPhtDateTime, parsePhtInstant } from '@/lib/datetime/pht-datetime'
import { htmlPhtDayOf } from './html-datetime'

type Common = { className?: string }
type YmdProps = Common & { ymd: string; instant?: never; month?: never; title?: string }
type InstantProps = Common & {
  instant: string
  ymd?: never
  month?: 'short' | 'long'
  /** Hover text. `true` = the full instant ("Sun, October 4, 2026 at 8:05 PM"). */
  title?: string | true
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/

// A YYYY-MM-DD that is a real calendar day: JS normalises 2026-02-30 to March 2, so the noon-anchored
// parse must round-trip, and year 0 is not a valid HTML date.
function isValidYmd(ymd: unknown): ymd is string {
  if (typeof ymd !== 'string' || !YMD_RE.test(ymd)) return false
  if (Number(ymd.slice(0, 4)) < 1) return false
  const d = new Date(ymd + 'T12:00:00Z')
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd
}

// A runtime typeof check: `new Date(null)` is epoch 0, so a null that slips through an untyped
// boundary would otherwise parse. parsePhtInstant (not new Date) so a non-existent day (2026-02-30) is rejected in every
// engine — the helpers print "Invalid Date" for it, and a <time> beside that text would be a lie.
function isParsableInstant(instant: unknown): instant is string {
  return typeof instant === 'string' && instant !== '' && !Number.isNaN(parsePhtInstant(instant).getTime())
}

export function PhtDate(props: YmdProps | InstantProps) {
  const { className } = props
  // Mode = which key the caller wrote (not whether its value is undefined): a ymd={undefined} that
  // slips through an untyped boundary must still print formatDatePHT's text, not the instant's.
  if (!('instant' in props)) {
    const { ymd, title } = props as YmdProps
    const text = formatDatePHT(ymd)
    if (!isValidYmd(ymd)) return <span className={className}>{text}</span>
    return <time dateTime={ymd} className={className} title={title}>{text}</time>
  }
  const { instant, month, title } = props as InstantProps
  const text = month ? formatTimestampDatePHT(instant, { month }) : formatTimestampDatePHT(instant)
  // htmlPhtDayOf, not phtDateOf: within 8 h of the largest Date phtDateOf throws RangeError (a render crash), and a PHT
  // day outside years 0001–9999 is no valid HTML date.
  const day = isParsableInstant(instant) ? htmlPhtDayOf(parsePhtInstant(instant)) : null
  if (day === null) return <span className={className}>{text}</span>
  const tip = title === true ? formatPhtDateTime(instant, 'weekdayLong') : title
  return <time dateTime={day} className={className} title={tip}>{text}</time>
}
