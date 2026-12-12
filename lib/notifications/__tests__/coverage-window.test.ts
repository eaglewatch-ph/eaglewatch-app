import { describe, expect, it } from 'vitest'
import { isCoverageActiveOn } from '@/lib/notifications/coverage-window'

const w = (from: string | null, until: string | null, revoked: string | null = null) => ({ covering_from: from, covering_until: until, revoked_at: revoked })

describe('isCoverageActiveOn (both ends inclusive, PHT day keys)', () => {
  it.each([
    ['the day before it starts', w('2026-11-10', '2026-11-12'), false],
    ['its start day', w('2026-11-09', '2026-11-12'), true],
    ['a day inside', w('2026-11-01', '2026-11-12'), true],
    ['its end day', w('2026-11-01', '2026-11-09'), true],
    ['the day after it ends', w('2026-11-01', '2026-11-08'), false],
    ['revoked, otherwise inside', w('2026-11-01', '2026-11-12', '2026-11-05T00:00:00Z'), false],
    ['missing ends', w(null, '2026-11-12'), false],
    ['a legacy infinity / BC bound (expired as a Postgres date, but string-compares as in force)', w('-infinity', '3000-01-01 BC'), false],
  ])('%s', (_n, row, expected) => expect(isCoverageActiveOn(row, '2026-11-09')).toBe(expected))
  it('null / undefined row', () => {
    expect(isCoverageActiveOn(null, '2026-11-09')).toBe(false)
    expect(isCoverageActiveOn(undefined, '2026-11-09')).toBe(false)
  })
})
