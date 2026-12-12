import { describe, it, expect } from 'vitest'
import { sortOverdueRows } from './overdue-sort'
import type { OverdueRow } from './loader'

function row(over: Partial<OverdueRow>): OverdueRow {
  return {
    id: over.id ?? 'p1',
    email: 'guard@example.com',
    accountIds: ['p1'],
    accountEmails: ['guard@example.com'],
    guardName: 'Zulu Guard',
    guardCode: 'EW-0001',
    detachmentId: null,
    detachmentName: null,
    lastSubmittedAt: '2026-01-01T00:00:00Z',
    daysOverdue: 30,
    lastNudgedAt: null,
    emailFailed: false,
    status: 'overdue',
    employeeId: null,
    lastSeenAt: null,
    lastSignInAt: null, lastSignInUnknown: false,
    ...over,
  }
}

const names = (rows: OverdueRow[]) => rows.map((r) => r.guardName)

describe('sortOverdueRows', () => {
  it('returns the input untouched for a null sort', () => {
    const rows = [row({ guardName: 'B' }), row({ guardName: 'A' })]
    expect(sortOverdueRows(rows, null)).toBe(rows)
  })

  it('returns the input untouched for an unknown sort key', () => {
    // e.g. a stale ?sort=emailFailed:asc bookmark — the loader's default
    // "never-submitted first, then oldest" order must survive it.
    const rows = [row({ guardName: 'B' }), row({ guardName: 'A' })]
    expect(sortOverdueRows(rows, { key: 'emailFailed', dir: 'asc' })).toBe(rows)
  })

  it('does not mutate the input array', () => {
    const rows = [row({ guardName: 'B' }), row({ guardName: 'A' })]
    sortOverdueRows(rows, { key: 'guardName', dir: 'asc' })
    expect(names(rows)).toEqual(['B', 'A'])
  })

  it('sorts text ascending and descending, case-insensitively', () => {
    const rows = [row({ guardName: 'bravo' }), row({ guardName: 'Alpha' }), row({ guardName: 'Charlie' })]
    expect(names(sortOverdueRows(rows, { key: 'guardName', dir: 'asc' }))).toEqual(['Alpha', 'bravo', 'Charlie'])
    expect(names(sortOverdueRows(rows, { key: 'guardName', dir: 'desc' }))).toEqual(['Charlie', 'bravo', 'Alpha'])
  })

  it('sinks a missing detachment to the bottom in BOTH directions', () => {
    const rows = [
      row({ id: 'a', guardName: 'A', detachmentName: null }),
      row({ id: 'b', guardName: 'B', detachmentName: 'Beta' }),
      row({ id: 'c', guardName: 'C', detachmentName: 'Alpha' }),
    ]
    expect(names(sortOverdueRows(rows, { key: 'detachmentName', dir: 'asc' }))).toEqual(['C', 'B', 'A'])
    expect(names(sortOverdueRows(rows, { key: 'detachmentName', dir: 'desc' }))).toEqual(['B', 'C', 'A'])
  })

  it('treats a blank guard code as missing', () => {
    const rows = [
      row({ id: 'a', guardName: 'A', guardCode: '   ' }),
      row({ id: 'b', guardName: 'B', guardCode: 'EW-9' }),
    ]
    expect(names(sortOverdueRows(rows, { key: 'guardCode', dir: 'asc' }))).toEqual(['B', 'A'])
  })

  it('sorts numerically, not lexically, on daysOverdue', () => {
    // The bug a string compare would produce: '9' > '100'.
    const rows = [
      row({ id: 'a', guardName: 'A', daysOverdue: 9 }),
      row({ id: 'b', guardName: 'B', daysOverdue: 100 }),
      row({ id: 'c', guardName: 'C', daysOverdue: 20 }),
    ]
    expect(names(sortOverdueRows(rows, { key: 'daysOverdue', dir: 'asc' }))).toEqual(['A', 'C', 'B'])
    expect(names(sortOverdueRows(rows, { key: 'daysOverdue', dir: 'desc' }))).toEqual(['B', 'C', 'A'])
  })

  it('sinks never-submitted guards (daysOverdue null) to the bottom in BOTH directions', () => {
    // They are the MOST overdue, not the least — so they must not be treated as
    // 0 days and float to the top of an ascending sort.
    const rows = [
      row({ id: 'a', guardName: 'Never', daysOverdue: null, lastSubmittedAt: null, status: 'never' }),
      row({ id: 'b', guardName: 'B', daysOverdue: 40 }),
      row({ id: 'c', guardName: 'C', daysOverdue: 10 }),
    ]
    expect(names(sortOverdueRows(rows, { key: 'daysOverdue', dir: 'asc' }))).toEqual(['C', 'B', 'Never'])
    expect(names(sortOverdueRows(rows, { key: 'daysOverdue', dir: 'desc' }))).toEqual(['B', 'C', 'Never'])
  })

  it('sorts dates chronologically — ascending puts the stalest first', () => {
    const rows = [
      row({ id: 'a', guardName: 'A', lastSubmittedAt: '2026-03-01T00:00:00Z' }),
      row({ id: 'c', guardName: 'C', lastSubmittedAt: '2026-01-15T00:00:00Z' }),
      row({ id: 'b', guardName: 'B', lastSubmittedAt: '2026-06-01T00:00:00Z' }),
    ]
    expect(names(sortOverdueRows(rows, { key: 'lastSubmittedAt', dir: 'asc' }))).toEqual(['C', 'A', 'B'])
    expect(names(sortOverdueRows(rows, { key: 'lastSubmittedAt', dir: 'desc' }))).toEqual(['B', 'A', 'C'])
  })

  it('sinks a never-nudged guard to the bottom in both directions', () => {
    const rows = [
      row({ id: 'a', guardName: 'A', lastNudgedAt: null }),
      row({ id: 'b', guardName: 'B', lastNudgedAt: '2026-02-01T00:00:00Z' }),
    ]
    expect(names(sortOverdueRows(rows, { key: 'lastNudgedAt', dir: 'asc' }))).toEqual(['B', 'A'])
    expect(names(sortOverdueRows(rows, { key: 'lastNudgedAt', dir: 'desc' }))).toEqual(['B', 'A'])
  })

  it('treats an unparseable date as missing', () => {
    const rows = [
      row({ id: 'a', guardName: 'A', lastSubmittedAt: 'not-a-date' }),
      row({ id: 'b', guardName: 'B', lastSubmittedAt: '2026-01-01' }),
    ]
    expect(names(sortOverdueRows(rows, { key: 'lastSubmittedAt', dir: 'asc' }))).toEqual(['B', 'A'])
  })

  it('breaks ties on id so paging is deterministic', () => {
    // Same sort value → order must come from the unique row id, not from
    // whatever order the loader happened to return. Otherwise two rows can swap
    // between page 1 and page 2 of the same section.
    const rows = [
      row({ id: 'p3', guardName: 'Same' }),
      row({ id: 'p1', guardName: 'Same' }),
      row({ id: 'p2', guardName: 'Same' }),
    ]
    const ids = (rs: OverdueRow[]) => rs.map((r) => r.id)
    expect(ids(sortOverdueRows(rows, { key: 'guardName', dir: 'asc' }))).toEqual(['p1', 'p2', 'p3'])
    // Descending flips the SORT KEY, not the tiebreak — ties keep a stable,
    // ascending id order in both directions.
    expect(ids(sortOverdueRows(rows, { key: 'guardName', dir: 'desc' }))).toEqual(['p1', 'p2', 'p3'])
  })
})
