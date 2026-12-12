import { describe, it, expect } from 'vitest'
import { moduleCsvColumns } from '../TrainingDashboardClient'
import type { TrainingDashboardModule } from '@/lib/training/dashboard-loader'
import type { ModuleProgressEntry } from '@/lib/training/module-progress'

const ONBOARDING = 'c-onboarding'
const FOOTLOCKER = 'c-fl'

const mod = (id: string, title: string, curriculumId: string, curriculumName: string): TrainingDashboardModule =>
  ({ id, title, position: 1, curriculumId, curriculumName })

const MODULES = [
  mod('m1', 'Attendance & Leaves', ONBOARDING, 'New Guard Onboarding'),
  mod('m2', 'Code of Discipline', ONBOARDING, 'New Guard Onboarding'),
]

/** Read one column's cell for a row — `field` is a function for these columns. */
function cell(
  columns: ReturnType<typeof moduleCsvColumns>,
  label: string,
  moduleProgress: ModuleProgressEntry[],
): unknown {
  const col = columns.find((c) => c.label === label)!
  const row = { moduleProgress } as Parameters<Extract<typeof col.field, (r: never) => unknown>>[0]
  return typeof col.field === 'function' ? col.field(row) : row[col.field]
}

describe('moduleCsvColumns', () => {
  it('emits one column per module, titled by the module', () => {
    expect(moduleCsvColumns(MODULES).map((c) => c.label))
      .toEqual(['Attendance & Leaves', 'Code of Discipline'])
  })

  it('writes the PHT completion date for a completed module', () => {
    const cols = moduleCsvColumns(MODULES)
    // 18:00Z is already the next calendar day in Manila (UTC+8) — a raw
    // `.slice(0,10)` of the ISO string would report Jul 15.
    expect(cell(cols, 'Attendance & Leaves', [
      { moduleId: 'm1', title: 'x', complete: true, completedAt: '2026-07-15T18:00:00Z' },
    ])).toBe('2026-07-16')
  })

  it('writes "Pending" for an incomplete module', () => {
    expect(cell(moduleCsvColumns(MODULES), 'Attendance & Leaves', [
      { moduleId: 'm1', title: 'x', complete: false, completedAt: null },
    ])).toBe('Pending')
  })

  it('writes "Complete" when a finished module carries no timestamp', () => {
    // Zero-step module: complete for everyone, but nothing supplied a date.
    expect(cell(moduleCsvColumns(MODULES), 'Attendance & Leaves', [
      { moduleId: 'm1', title: 'x', complete: true, completedAt: null },
    ])).toBe('Complete')
  })

  it('leaves the cell EMPTY when the module is not in this row\'s curriculum', () => {
    // Distinct from 'Pending' on purpose — a Foot Locker guard is not "pending"
    // an Onboarding-track module; the question simply doesn't apply.
    expect(cell(moduleCsvColumns(MODULES), 'Code of Discipline', [
      { moduleId: 'm1', title: 'x', complete: true, completedAt: '2026-07-15T02:00:00Z' },
    ])).toBe('')
  })

  it('prefixes the curriculum when two curricula are on screen', () => {
    // Two tracks can hold same-titled modules; a duplicated header is unreadable
    // in a spreadsheet.
    const cols = moduleCsvColumns([
      ...MODULES,
      mod('m9', 'Critical Reminders', FOOTLOCKER, 'Foot Locker Track'),
    ])
    expect(cols.map((c) => c.label)).toEqual([
      'New Guard Onboarding — Attendance & Leaves',
      'New Guard Onboarding — Code of Discipline',
      'Foot Locker Track — Critical Reminders',
    ])
  })

  it('returns no columns when there are no modules', () => {
    expect(moduleCsvColumns([])).toEqual([])
  })
})
