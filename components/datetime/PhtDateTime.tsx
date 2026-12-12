// An on-screen date + time: the SAME text as formatPhtDateTime (lib/datetime/pht-datetime.ts),
// wrapped in <time dateTime="<ISO instant>"> — a machine-readable instant for tests, browser
// translation and tools. No hooks, no 'use client', no clock read — renders identically in
// server and client trees (toISOString is engine-independent). In a string context (PDF, email,
// CSV, a title attribute) call formatPhtDateTime instead. `title` is computed with the same
// formatter, so it is engine-stable too.
import { formatPhtDateTime, parsePhtInstant, type PhtDateTimeOptions, type PhtDateTimePreset } from '@/lib/datetime/pht-datetime'
import { htmlInstantOf } from './html-datetime'

type Props = PhtDateTimeOptions & {
  value: Date | number | string | null | undefined
  preset: PhtDateTimePreset
  className?: string
  /** Hover text. `true` = the full instant ("Sun, October 4, 2026 at 8:05 PM") — useful on short presets. */
  title?: string | true
}

export function PhtDateTime({ value, preset, hour12, timeZone, fallback, className, title }: Props) {
  const opts: PhtDateTimeOptions = {}
  if (hour12 !== undefined) opts.hour12 = hour12
  if (timeZone !== undefined) opts.timeZone = timeZone
  if (fallback !== undefined) opts.fallback = fallback
  const text = formatPhtDateTime(value, preset, opts)
  if (value === null || value === undefined || value === '') return <span className={className}>{text}</span>
  const d = value instanceof Date ? value : parsePhtInstant(value) // not new Date: a non-existent day (2026-02-30) is Invalid in EVERY engine, like the text
  const iso = htmlInstantOf(d) // null: Invalid, or a year outside 0001–9999 (no valid HTML instant) → plain <span>
  if (iso === null) return <span className={className}>{text}</span>
  const tip = title === true ? formatPhtDateTime(d, 'weekdayLong', opts) : title
  return <time dateTime={iso} className={className} title={tip}>{text}</time>
}
