import { describe, it, expect } from 'vitest'
import { LONG_BACKOUT_MIN_DAYS, longBackoutDays } from '../rules/long-backout'
import { EXIT_BACKFILL_DATE, EXIT_BACKFILL_SOURCE } from '@/lib/experience/constants'

const ep = (over: Partial<Parameters<typeof longBackoutDays>[0]>) => ({
  exit_reason: 'backout',
  start_date: '2026-01-01',
  end_date: '2026-01-08',
  source: 'movement',
  ...over,
})

describe('longBackoutDays', () => {
  it('flags a back-out spanning more than the threshold, returning its span', () => {
    expect(longBackoutDays(ep({ end_date: '2026-04-15' }))).toBe(104)
  })

  it('ignores ordinary paperwork lag (the ~8-day prod median) and the exact boundary', () => {
    expect(longBackoutDays(ep({}))).toBeNull()
    // Exactly LONG_BACKOUT_MIN_DAYS is NOT flagged — the predicate is strict.
    expect(longBackoutDays(ep({ start_date: '2026-01-01', end_date: '2026-04-01' }))).toBeNull()
    expect(90).toBe(LONG_BACKOUT_MIN_DAYS)
  })

  it('only ever fires on back-outs', () => {
    expect(longBackoutDays(ep({ exit_reason: 'resigned', end_date: '2026-12-01' }))).toBeNull()
    expect(longBackoutDays(ep({ exit_reason: null, end_date: '2026-12-01' }))).toBeNull()
  })

  it('skips undated rows — no span exists to judge', () => {
    expect(longBackoutDays(ep({ start_date: null, end_date: '2026-12-01' }))).toBeNull()
    expect(longBackoutDays(ep({ end_date: null }))).toBeNull()
  })

  it('skips bulk-close placeholder exit dates — the span is placeholder arithmetic', () => {
    expect(longBackoutDays(ep({
      start_date: '2025-01-01', end_date: EXIT_BACKFILL_DATE, source: EXIT_BACKFILL_SOURCE,
    }))).toBeNull()
    // Same date from a non-import source is a REAL date — still judged.
    expect(longBackoutDays(ep({
      start_date: '2025-01-01', end_date: EXIT_BACKFILL_DATE, source: 'movement',
    }))).not.toBeNull()
  })
})
