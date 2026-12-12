import { describe, it, expect } from 'vitest'
import { sortTrainingRows } from './dashboard-sort'
import type { TrainingDashboardRow } from './dashboard-loader'

function row(over: Partial<TrainingDashboardRow>): TrainingDashboardRow {
  return {
    employeeId: over.employeeId ?? 'e1',
    guardCode: null,
    fullName: 'Zulu Guard',
    status: 'on_duty',
    detachmentId: null,
    detachmentName: null,
    dateHired: null,
    assignedAt: '2026-01-01T00:00:00Z',
    completedAt: null,
    enrollmentStatus: 'in_progress',
    requiredModulesTotal: 3,
    requiredModulesComplete: 0,
    overallPct: 0,
    requiredComplete: false,
    lastActivityAt: null,
    daysStuck: 0,
    state: 'on_track',
    curriculumId: 'c1',
    curriculumName: 'Onboarding',
    moduleProgress: [],
    ...over,
  }
}

const names = (rows: TrainingDashboardRow[]) => rows.map((r) => r.fullName)

describe('sortTrainingRows', () => {
  it('returns the input untouched for a null sort', () => {
    const rows = [row({ fullName: 'B' }), row({ fullName: 'A' })]
    expect(sortTrainingRows(rows, null)).toBe(rows)
  })

  it('returns the input untouched for an unknown sort key', () => {
    const rows = [row({ fullName: 'B' }), row({ fullName: 'A' })]
    expect(sortTrainingRows(rows, { key: 'nope', dir: 'asc' })).toBe(rows)
  })

  it('does not mutate the input array', () => {
    const rows = [row({ fullName: 'B' }), row({ fullName: 'A' })]
    sortTrainingRows(rows, { key: 'fullName', dir: 'asc' })
    expect(names(rows)).toEqual(['B', 'A'])
  })

  it('sorts text ascending and descending, case-insensitively', () => {
    const rows = [row({ fullName: 'bravo' }), row({ fullName: 'Alpha' }), row({ fullName: 'Charlie' })]
    expect(names(sortTrainingRows(rows, { key: 'fullName', dir: 'asc' }))).toEqual(['Alpha', 'bravo', 'Charlie'])
    expect(names(sortTrainingRows(rows, { key: 'fullName', dir: 'desc' }))).toEqual(['Charlie', 'bravo', 'Alpha'])
  })

  it('sinks null text values to the bottom in BOTH directions', () => {
    const rows = [
      row({ employeeId: 'a', fullName: 'A', detachmentName: null }),
      row({ employeeId: 'b', fullName: 'B', detachmentName: 'Beta' }),
      row({ employeeId: 'c', fullName: 'C', detachmentName: 'Alpha' }),
    ]
    expect(names(sortTrainingRows(rows, { key: 'detachmentName', dir: 'asc' }))).toEqual(['C', 'B', 'A'])
    expect(names(sortTrainingRows(rows, { key: 'detachmentName', dir: 'desc' }))).toEqual(['B', 'C', 'A'])
  })

  it('treats a blank string as missing', () => {
    const rows = [
      row({ employeeId: 'a', fullName: 'A', detachmentName: '   ' }),
      row({ employeeId: 'b', fullName: 'B', detachmentName: 'Beta' }),
    ]
    expect(names(sortTrainingRows(rows, { key: 'detachmentName', dir: 'asc' }))).toEqual(['B', 'A'])
  })

  it('sorts dates chronologically, nulls last', () => {
    const rows = [
      row({ employeeId: 'a', fullName: 'A', lastActivityAt: '2026-03-01T00:00:00Z' }),
      row({ employeeId: 'b', fullName: 'B', lastActivityAt: null }),
      row({ employeeId: 'c', fullName: 'C', lastActivityAt: '2026-01-15T00:00:00Z' }),
    ]
    expect(names(sortTrainingRows(rows, { key: 'lastActivityAt', dir: 'asc' }))).toEqual(['C', 'A', 'B'])
    expect(names(sortTrainingRows(rows, { key: 'lastActivityAt', dir: 'desc' }))).toEqual(['A', 'C', 'B'])
  })

  it('treats an unparseable date as missing', () => {
    const rows = [
      row({ employeeId: 'a', fullName: 'A', dateHired: 'not-a-date' }),
      row({ employeeId: 'b', fullName: 'B', dateHired: '2026-01-01' }),
    ]
    expect(names(sortTrainingRows(rows, { key: 'dateHired', dir: 'asc' }))).toEqual(['B', 'A'])
  })

  it('sorts numbers numerically, not lexically', () => {
    const rows = [
      row({ employeeId: 'a', fullName: 'A', overallPct: 100 }),
      row({ employeeId: 'b', fullName: 'B', overallPct: 9 }),
      row({ employeeId: 'c', fullName: 'C', overallPct: 80 }),
    ]
    expect(names(sortTrainingRows(rows, { key: 'overallPct', dir: 'asc' }))).toEqual(['B', 'C', 'A'])
    expect(names(sortTrainingRows(rows, { key: 'overallPct', dir: 'desc' }))).toEqual(['A', 'C', 'B'])
  })

  it('sorts "days stuck" with completed guards (null) always last', () => {
    // Descending "days stuck" is the headline use — worst stragglers on top.
    // Completed rows carry null and must sink, not lead.
    const rows = [
      row({ employeeId: 'a', fullName: 'A', daysStuck: 9 }),
      row({ employeeId: 'b', fullName: 'B', daysStuck: null, state: 'complete' }),
      row({ employeeId: 'c', fullName: 'C', daysStuck: 41 }),
      row({ employeeId: 'd', fullName: 'D', daysStuck: 0 }),
    ]
    expect(names(sortTrainingRows(rows, { key: 'daysStuck', dir: 'desc' }))).toEqual(['C', 'A', 'D', 'B'])
    expect(names(sortTrainingRows(rows, { key: 'daysStuck', dir: 'asc' }))).toEqual(['D', 'A', 'C', 'B'])
  })

  it('sorts state by severity, not alphabetically', () => {
    // Alphabetical would put "complete" first, which reads backwards for a
    // follow-up queue.
    const rows = [
      row({ employeeId: 'a', fullName: 'complete', state: 'complete' }),
      row({ employeeId: 'b', fullName: 'overdue', state: 'overdue' }),
      row({ employeeId: 'c', fullName: 'on_track', state: 'on_track' }),
      row({ employeeId: 'd', fullName: 'due_soon', state: 'due_soon' }),
    ]
    expect(names(sortTrainingRows(rows, { key: 'state', dir: 'asc' })))
      .toEqual(['overdue', 'due_soon', 'on_track', 'complete'])
  })

  it('breaks ties on the composite row id so paging is deterministic', () => {
    // Same sort value → order must come from `employeeId:curriculumId`, not from
    // whatever order the loader happened to return.
    const rows = [
      row({ employeeId: 'e3', curriculumId: 'c1', fullName: 'Same', overallPct: 50 }),
      row({ employeeId: 'e1', curriculumId: 'c1', fullName: 'Same', overallPct: 50 }),
      row({ employeeId: 'e2', curriculumId: 'c1', fullName: 'Same', overallPct: 50 }),
    ]
    const ids = (rs: TrainingDashboardRow[]) => rs.map((r) => r.employeeId)
    expect(ids(sortTrainingRows(rows, { key: 'overallPct', dir: 'asc' }))).toEqual(['e1', 'e2', 'e3'])
    // Descending flips the SORT KEY, not the tiebreak — ties keep a stable,
    // ascending id order in both directions.
    expect(ids(sortTrainingRows(rows, { key: 'overallPct', dir: 'desc' }))).toEqual(['e1', 'e2', 'e3'])
  })

  it('breaks ties between two rows of the same guard on curriculum id', () => {
    const rows = [
      row({ employeeId: 'e1', curriculumId: 'c2', fullName: 'Same', overallPct: 10 }),
      row({ employeeId: 'e1', curriculumId: 'c1', fullName: 'Same', overallPct: 10 }),
    ]
    expect(sortTrainingRows(rows, { key: 'fullName', dir: 'asc' }).map((r) => r.curriculumId))
      .toEqual(['c1', 'c2'])
  })
})
