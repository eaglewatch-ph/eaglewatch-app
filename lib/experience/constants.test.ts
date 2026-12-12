// lib/experience/constants.test.ts
import { describe, it, expect } from 'vitest'
import {
  DATABLE_EXIT_REASONS, NEVER_STARTED_EXIT_REASON, TERMINAL_EXIT_REASONS, isNeverStartedExit,
} from './constants'
import { EXIT_BACKFILL_DATE, EXIT_BACKFILL_SOURCE, isUndatedExit } from './constants'

describe('isUndatedExit', () => {
  it('flags the bulk-close placeholder (date AND source both match)', () => {
    expect(isUndatedExit({ end_date: EXIT_BACKFILL_DATE, source: EXIT_BACKFILL_SOURCE })).toBe(true)
  })

  it('keeps a real exit that happens to fall on the backfill date', () => {
    // A movement-filed exit dated 2026-05-27 is a genuine event — excluding it
    // would be the bug in reverse.
    expect(isUndatedExit({ end_date: EXIT_BACKFILL_DATE, source: 'movement' })).toBe(false)
    expect(isUndatedExit({ end_date: EXIT_BACKFILL_DATE, source: 'manual' })).toBe(false)
  })

  it('keeps imported exits that carry their real date', () => {
    // Most xls_import exits DO have a recoverable date — they populate every
    // month before May '26 and must not be swept up by the source alone.
    expect(isUndatedExit({ end_date: '2026-05-29', source: EXIT_BACKFILL_SOURCE })).toBe(false)
    expect(isUndatedExit({ end_date: '2025-08-14', source: EXIT_BACKFILL_SOURCE })).toBe(false)
  })

  it('is false for an open episode / missing source', () => {
    expect(isUndatedExit({ end_date: null, source: EXIT_BACKFILL_SOURCE })).toBe(false)
    expect(isUndatedExit({ end_date: EXIT_BACKFILL_DATE })).toBe(false)
  })
})

describe('never-started exits (back-outs)', () => {
  it('isNeverStartedExit matches only the backout reason', () => {
    expect(isNeverStartedExit(NEVER_STARTED_EXIT_REASON)).toBe(true)
    expect(isNeverStartedExit('backout')).toBe(true)
    expect(isNeverStartedExit('resigned')).toBe(false)
    expect(isNeverStartedExit(null)).toBe(false)
    expect(isNeverStartedExit(undefined)).toBe(false)
  })

  it('DATABLE_EXIT_REASONS = the terminal set minus back-outs', () => {
    expect(DATABLE_EXIT_REASONS).not.toContain(NEVER_STARTED_EXIT_REASON)
    expect(DATABLE_EXIT_REASONS).toHaveLength(TERMINAL_EXIT_REASONS.length - 1)
    for (const r of DATABLE_EXIT_REASONS) expect(TERMINAL_EXIT_REASONS).toContain(r)
  })
})
