import { describe, it, expect } from 'vitest'
import {
  filterLockRoster, sortLockRoster, lockRosterCurricula, EMPTY_RETRO_LOCK_FILTERS,
  type RetroLockRow,
} from './retro-lock-roster'

function row(over: Partial<RetroLockRow>): RetroLockRow {
  return {
    employeeId: over.employeeId ?? 'e1',
    fullName: 'Zulu Guard',
    guardCode: 'EW-0001',
    detachmentName: 'Alpha Site',
    reason: 'incomplete',
    curriculumName: 'New Guard Onboarding',
    graceEndsAt: '2026-09-01T00:00:00Z',
    ...over,
  }
}

const names = (rows: RetroLockRow[]) => rows.map((r) => r.fullName)

describe('filterLockRoster', () => {
  it('returns the input untouched when no filter is active', () => {
    const rows = [row({ fullName: 'B' }), row({ fullName: 'A' })]
    expect(filterLockRoster(rows, EMPTY_RETRO_LOCK_FILTERS)).toBe(rows)
  })

  it('matches the search across name, guard code AND detachment', () => {
    const rows = [
      row({ employeeId: 'a', fullName: 'Dela Cruz, Juan', guardCode: '11110', detachmentName: 'Store 126' }),
      row({ employeeId: 'b', fullName: 'Santos, Maria', guardCode: '22220', detachmentName: 'Store 154' }),
    ]
    const f = (q: string) => names(filterLockRoster(rows, { ...EMPTY_RETRO_LOCK_FILTERS, q }))
    expect(f('juan')).toEqual(['Dela Cruz, Juan'])       // name
    expect(f('2222')).toEqual(['Santos, Maria'])          // guard code
    expect(f('154')).toEqual(['Santos, Maria'])        // detachment
  })

  it('search is case-insensitive and ignores surrounding whitespace', () => {
    const rows = [row({ fullName: 'Dela Cruz, Juan' })]
    expect(filterLockRoster(rows, { ...EMPTY_RETRO_LOCK_FILTERS, q: '  DELA  ' })).toHaveLength(1)
  })

  it('filters by curriculum and by reason, and combines them', () => {
    const rows = [
      row({ employeeId: 'a', fullName: 'A', curriculumName: 'Onboarding', reason: 'incomplete' }),
      row({ employeeId: 'b', fullName: 'B', curriculumName: 'Onboarding', reason: 'overdue' }),
      row({ employeeId: 'c', fullName: 'C', curriculumName: 'GADC', reason: 'overdue' }),
    ]
    expect(names(filterLockRoster(rows, { ...EMPTY_RETRO_LOCK_FILTERS, curriculumName: 'Onboarding' }))).toEqual(['A', 'B'])
    expect(names(filterLockRoster(rows, { ...EMPTY_RETRO_LOCK_FILTERS, reason: 'overdue' }))).toEqual(['B', 'C'])
    expect(names(filterLockRoster(rows, { ...EMPTY_RETRO_LOCK_FILTERS, curriculumName: 'Onboarding', reason: 'overdue' }))).toEqual(['B'])
  })

  it('tolerates a null detachment and null guard code in the search', () => {
    const rows = [row({ fullName: 'A', guardCode: null, detachmentName: null })]
    expect(filterLockRoster(rows, { ...EMPTY_RETRO_LOCK_FILTERS, q: 'zzz' })).toEqual([])
    expect(filterLockRoster(rows, { ...EMPTY_RETRO_LOCK_FILTERS, q: 'a' })).toHaveLength(1)
  })
})

describe('sortLockRoster', () => {
  it('does not mutate the input array', () => {
    const rows = [row({ employeeId: 'b', fullName: 'B' }), row({ employeeId: 'a', fullName: 'A' })]
    sortLockRoster(rows, 'fullName')
    expect(names(rows)).toEqual(['B', 'A'])
  })

  it('sorts grace expiry soonest-first by default', () => {
    const rows = [
      row({ employeeId: 'a', fullName: 'A', graceEndsAt: '2026-10-01T00:00:00Z' }),
      row({ employeeId: 'b', fullName: 'B', graceEndsAt: '2026-08-20T00:00:00Z' }),
      row({ employeeId: 'c', fullName: 'C', graceEndsAt: '2026-09-05T00:00:00Z' }),
    ]
    expect(names(sortLockRoster(rows, 'graceEndsAt'))).toEqual(['B', 'C', 'A'])
    expect(names(sortLockRoster(rows, 'graceEndsAt', 'desc'))).toEqual(['A', 'C', 'B'])
  })

  it('sinks a guard with no grace expiry to the bottom in BOTH directions', () => {
    // Already past grace → no future expiry. Floating them to the top of
    // "soonest first" would bury the guards you can still act on.
    const rows = [
      row({ employeeId: 'a', fullName: 'NoGrace', graceEndsAt: null }),
      row({ employeeId: 'b', fullName: 'B', graceEndsAt: '2026-09-05T00:00:00Z' }),
      row({ employeeId: 'c', fullName: 'C', graceEndsAt: '2026-08-20T00:00:00Z' }),
    ]
    expect(names(sortLockRoster(rows, 'graceEndsAt'))).toEqual(['C', 'B', 'NoGrace'])
    expect(names(sortLockRoster(rows, 'graceEndsAt', 'desc'))).toEqual(['B', 'C', 'NoGrace'])
  })

  it('treats an unparseable grace date as missing', () => {
    const rows = [
      row({ employeeId: 'a', fullName: 'A', graceEndsAt: 'not-a-date' }),
      row({ employeeId: 'b', fullName: 'B', graceEndsAt: '2026-09-05T00:00:00Z' }),
    ]
    expect(names(sortLockRoster(rows, 'graceEndsAt'))).toEqual(['B', 'A'])
  })

  it('sorts text keys case-insensitively and sinks blanks', () => {
    const rows = [
      row({ employeeId: 'a', fullName: 'A', detachmentName: 'bravo' }),
      row({ employeeId: 'b', fullName: 'B', detachmentName: '   ' }),
      row({ employeeId: 'c', fullName: 'C', detachmentName: 'Alpha' }),
    ]
    expect(names(sortLockRoster(rows, 'detachmentName'))).toEqual(['C', 'A', 'B'])
  })

  it('breaks ties on employeeId so the list is stable between renders', () => {
    const rows = [
      row({ employeeId: 'e3', fullName: 'Same' }),
      row({ employeeId: 'e1', fullName: 'Same' }),
      row({ employeeId: 'e2', fullName: 'Same' }),
    ]
    const ids = (rs: RetroLockRow[]) => rs.map((r) => r.employeeId)
    expect(ids(sortLockRoster(rows, 'fullName'))).toEqual(['e1', 'e2', 'e3'])
    // Descending flips the SORT KEY, not the tiebreak.
    expect(ids(sortLockRoster(rows, 'fullName', 'desc'))).toEqual(['e1', 'e2', 'e3'])
  })
})

describe('lockRosterCurricula', () => {
  it('returns distinct names, sorted, dropping nulls', () => {
    const rows = [
      row({ employeeId: 'a', curriculumName: 'Onboarding' }),
      row({ employeeId: 'b', curriculumName: 'GADC' }),
      row({ employeeId: 'c', curriculumName: 'Onboarding' }),
      row({ employeeId: 'd', curriculumName: null }),
    ]
    expect(lockRosterCurricula(rows)).toEqual(['GADC', 'Onboarding'])
  })
})
