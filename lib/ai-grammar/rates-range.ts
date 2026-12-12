// The AI-rates window for UIR Statistics (3c). The page's `to` is INCLUSIVE; the action wants an
// EXCLUSIVE upper bound (PHT calendar dates — never a raw string into a timestamptz) and refuses
// a span over 400 days (MAX_RANGE_DAYS in ai-grammar-actions.ts). Pure, client-safe.
import { addDaysPHT, addMonthsPHT, diffDaysPHT, validPeriodParams } from '@/lib/datetime/pht'

export const MAX_RATE_RANGE_DAYS = 400
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

export type RatesRange =
  | { kind: 'ok'; range: { from: string; toExclusive: string } }
  | { kind: 'too_long' }
  | { kind: 'invalid' }

export function ratesRangeFor(from: string, to: string): RatesRange {
  // validPeriodParams also rejects impossible days (2026-02-31) and to < from; the span cap is ours (too_long), not its.
  if (!ISO_DAY.test(from) || !ISO_DAY.test(to) || !validPeriodParams(from, to, Infinity)) return { kind: 'invalid' }
  const toExclusive = addDaysPHT(to, 1)
  if (diffDaysPHT(from, toExclusive) > MAX_RATE_RANGE_DAYS) return { kind: 'too_long' }
  return { kind: 'ok', range: { from, toExclusive } }
}

// The Approved UIRs page (U2) lists by APPROVAL date but the rates count by INCIDENT date, so it needs its own
// window: whichever bound the viewer set, else a six-month default. ONE six, shared with ApprovedSection's trend.
export const APPROVED_RATES_MONTHS = 6
const realDay = (d: string) => ISO_DAY.test(d) && validPeriodParams(d, d, 0) !== null

export function approvedRatesWindow(filters: { from?: string; to?: string }, today: string): { from: string; to: string } {
  const { from, to } = filters
  // The bounds come straight from URL params: a junk or impossible one must not reach addMonthsPHT (it throws on an
  // unparsable date). Hand the bounds back as given so ratesRangeFor reports 'invalid' and the AI columns hide.
  if ((from && !realDay(from)) || (to && !realDay(to))) return { from: from ?? '', to: to ?? '' }
  if (from && to) return { from, to }
  // Only `to`: step back from THAT `to`, never from today (an older `to` would end up before `from` -> invalid -> hidden columns).
  if (to) return { from: addMonthsPHT(to, -APPROVED_RATES_MONTHS), to }
  // Only `from`: six months on, but never into the future. The 400-day cap is ratesRangeFor's.
  if (from) {
    const sixOn = addMonthsPHT(from, APPROVED_RATES_MONTHS)
    return { from, to: sixOn < today ? sixOn : today }
  }
  return { from: addMonthsPHT(today, -APPROVED_RATES_MONTHS), to: today }
}
