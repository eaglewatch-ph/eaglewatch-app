// scripts/lib/pht-date-time-entry.ts — bundled (esbuild, IIFE) by load-pht-date-time.mjs and injected into
// WebKit / Chromium by scripts/webkit-datetime-parity.mjs. Re-exports the three PHT date / time helpers so
// the browsers run the REAL lib/datetime/pht.ts (and its pht-datetime import), never a hand copy.
export { formatDatePHT, formatTimestampDatePHT, formatPhtTimeIso } from '@/lib/datetime/pht'
// formatPhtDateTime too: its overflow-day behaviour (parsePhtInstant) is pinned here without touching the shared preset fixture.
export { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
// The date-arithmetic helpers: a day the month lacks (2026-02-30) must give the same answer in every engine (V8 rolls it
// over; JavaScriptCore alone used to return Invalid Date and throw RangeError). The parity runner compares strings, so the
// two non-string results are serialised here — test-only adapters, the helpers themselves are the real ones.
import { dayOfWeekPHT, diffDaysPHT, eachDayPHT, monthBoundsPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
export { addDaysPHT, addMonthsPHT, addYearsPHT, mondayOfWeekPHT } from '@/lib/datetime/pht'
export const dayOfWeekPHTText = (date: string): string => String(dayOfWeekPHT(date))
export const eachDayPHTText = (from: string, to: string): string => JSON.stringify(eachDayPHT(from, to))
export const diffDaysPHTText = (from: string, to: string): string => String(diffDaysPHT(from, to))
export const monthBoundsPHTText = (month: string): string => JSON.stringify(monthBoundsPHT(month))
export const phtDayBoundsUtcText = (date: string): string => JSON.stringify(phtDayBoundsUtc(date))
