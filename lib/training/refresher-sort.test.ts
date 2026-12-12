import { describe, it, expect } from 'vitest'
import { sortRefresherRows } from './refresher-sort'
import type { RefresherDueRow } from './recert-admin'

function row(over: Partial<RefresherDueRow>): RefresherDueRow {
  return {
    position: null,
    completionId: over.completionId ?? 'cm1',
    employeeId: 'e1',
    fullName: 'Zulu Guard',
    guardCode: null,
    employeeStatus: 'on_duty',
    detachmentId: null,
    detachmentName: null,
    clientId: null,
    clientName: null,
    moduleId: 'm1',
    moduleTitle: 'Fire Safety',
    curriculumId: 'c1',
    curriculumName: 'Refreshers',
    cycle: 1,
    completedAt: '2026-01-01T00:00:00Z',
    dueAt: '2027-01-01T00:00:00Z',
    recertState: 'up_to_date',
    cadenceSource: 'module',
    retroEnforced: false,
    wouldLock: false,
    enforcement: 'none',
    ...over,
  }
}

const names = (rows: RefresherDueRow[]) => rows.map((r) => r.fullName)

describe('sortRefresherRows', () => {
  it('returns the input untouched for a null sort', () => {
    const rows = [row({ fullName: 'B' }), row({ fullName: 'A' })]
    expect(sortRefresherRows(rows, null)).toBe(rows)
  })

  it('returns the input untouched for an unknown sort key', () => {
    const rows = [row({ fullName: 'B' }), row({ fullName: 'A' })]
    expect(sortRefresherRows(rows, { key: 'nope', dir: 'asc' })).toBe(rows)
  })

  it('does not mutate the input array', () => {
    const rows = [row({ fullName: 'B' }), row({ fullName: 'A' })]
    sortRefresherRows(rows, { key: 'fullName', dir: 'asc' })
    expect(names(rows)).toEqual(['B', 'A'])
  })

  it('sorts text ascending and descending, case-insensitively', () => {
    const rows = [row({ fullName: 'bravo' }), row({ fullName: 'Alpha' }), row({ fullName: 'Charlie' })]
    expect(names(sortRefresherRows(rows, { key: 'fullName', dir: 'asc' }))).toEqual(['Alpha', 'bravo', 'Charlie'])
    expect(names(sortRefresherRows(rows, { key: 'fullName', dir: 'desc' }))).toEqual(['Charlie', 'bravo', 'Alpha'])
  })

  it('sinks a missing client to the bottom in BOTH directions', () => {
    // Rows with no client are common (unassigned / house accounts) — flipping to
    // descending must not float them to the top of the queue.
    const rows = [
      row({ completionId: 'a', fullName: 'A', clientName: null }),
      row({ completionId: 'b', fullName: 'B', clientName: 'Beta' }),
      row({ completionId: 'c', fullName: 'C', clientName: 'Alpha' }),
    ]
    expect(names(sortRefresherRows(rows, { key: 'clientName', dir: 'asc' }))).toEqual(['C', 'B', 'A'])
    expect(names(sortRefresherRows(rows, { key: 'clientName', dir: 'desc' }))).toEqual(['B', 'C', 'A'])
  })

  it('treats a blank string as missing', () => {
    const rows = [
      row({ completionId: 'a', fullName: 'A', detachmentName: '   ' }),
      row({ completionId: 'b', fullName: 'B', detachmentName: 'Beta' }),
    ]
    expect(names(sortRefresherRows(rows, { key: 'detachmentName', dir: 'asc' }))).toEqual(['B', 'A'])
  })

  it('sorts due dates chronologically — ascending puts the most overdue first', () => {
    const rows = [
      row({ completionId: 'a', fullName: 'A', dueAt: '2026-03-01T00:00:00Z' }),
      row({ completionId: 'c', fullName: 'C', dueAt: '2026-01-15T00:00:00Z' }),
      row({ completionId: 'b', fullName: 'B', dueAt: '2026-06-01T00:00:00Z' }),
    ]
    expect(names(sortRefresherRows(rows, { key: 'dueAt', dir: 'asc' }))).toEqual(['C', 'A', 'B'])
    expect(names(sortRefresherRows(rows, { key: 'dueAt', dir: 'desc' }))).toEqual(['B', 'A', 'C'])
  })

  it('treats an unparseable date as missing', () => {
    const rows = [
      row({ completionId: 'a', fullName: 'A', completedAt: 'not-a-date' }),
      row({ completionId: 'b', fullName: 'B', completedAt: '2026-01-01' }),
    ]
    expect(names(sortRefresherRows(rows, { key: 'completedAt', dir: 'asc' }))).toEqual(['B', 'A'])
  })

  it('sorts state by severity, not alphabetically', () => {
    // Alphabetical would put "due_soon" above "overdue", which reads backwards
    // for a follow-up queue.
    const rows = [
      row({ completionId: 'a', fullName: 'up_to_date', recertState: 'up_to_date' }),
      row({ completionId: 'b', fullName: 'due_soon', recertState: 'due_soon' }),
      row({ completionId: 'c', fullName: 'overdue', recertState: 'overdue' }),
    ]
    expect(names(sortRefresherRows(rows, { key: 'recertState', dir: 'asc' })))
      .toEqual(['overdue', 'due_soon', 'up_to_date'])
  })

  it('breaks ties on completionId so paging is deterministic', () => {
    // Same sort value → order must come from the unique row id, not from
    // whatever order the loader happened to return. Otherwise two rows can swap
    // between page 1 and page 2 of the same section.
    const rows = [
      row({ completionId: 'cm3', fullName: 'Same' }),
      row({ completionId: 'cm1', fullName: 'Same' }),
      row({ completionId: 'cm2', fullName: 'Same' }),
    ]
    const ids = (rs: RefresherDueRow[]) => rs.map((r) => r.completionId)
    expect(ids(sortRefresherRows(rows, { key: 'fullName', dir: 'asc' }))).toEqual(['cm1', 'cm2', 'cm3'])
    // Descending flips the SORT KEY, not the tiebreak — ties keep a stable,
    // ascending id order in both directions.
    expect(ids(sortRefresherRows(rows, { key: 'fullName', dir: 'desc' }))).toEqual(['cm1', 'cm2', 'cm3'])
  })

  it('keeps the two modules of one guard in a stable order', () => {
    // A guard appears once per recurring module, so same-name ties are the norm
    // on this lens, not an edge case.
    const rows = [
      row({ completionId: 'cm2', employeeId: 'e1', fullName: 'Same', moduleTitle: 'First Aid' }),
      row({ completionId: 'cm1', employeeId: 'e1', fullName: 'Same', moduleTitle: 'Fire Safety' }),
    ]
    expect(sortRefresherRows(rows, { key: 'fullName', dir: 'asc' }).map((r) => r.moduleTitle))
      .toEqual(['Fire Safety', 'First Aid'])
  })
})
