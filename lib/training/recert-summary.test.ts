import { describe, it, expect } from 'vitest'
import { summarizeCertifications, summarizeRecertDue, type CertificationInput } from './recert-summary'

const DAY = 24 * 60 * 60 * 1000
const now = Date.parse('2026-06-22T00:00:00.000Z')

function mk(overrides: Partial<CertificationInput>): CertificationInput {
  return {
    moduleId: 'm1', moduleTitle: 'Module', cycle: 1, source: 'initial',
    completedAt: '2026-06-01T00:00:00.000Z', intervalValue: null, intervalUnit: null,
    ...overrides,
  }
}

describe('summarizeCertifications', () => {
  it('classifies recurring modules and leaves non-recurring as none/null due', () => {
    const rows = summarizeCertifications(
      [
        mk({ moduleId: 'a', moduleTitle: 'Alpha', intervalValue: 6, intervalUnit: 'months',
             completedAt: new Date(now - 200 * DAY).toISOString() }),
        mk({ moduleId: 'b', moduleTitle: 'Bravo', intervalValue: 30, intervalUnit: 'days',
             completedAt: new Date(now - 20 * DAY).toISOString() }),
        mk({ moduleId: 'c', moduleTitle: 'Charlie' }),
      ],
      now,
    )
    const byId = Object.fromEntries(rows.map((r) => [r.moduleId, r]))
    expect(byId.a.recertState).toBe('overdue')
    expect(byId.a.dueAt).not.toBeNull()
    expect(byId.b.recertState).toBe('due_soon')
    expect(byId.c.recertState).toBe('none')
    expect(byId.c.dueAt).toBeNull()
  })

  it('sorts by state urgency (overdue → due_soon → up_to_date → none), then by title', () => {
    const rows = summarizeCertifications(
      [
        mk({ moduleId: 'z', moduleTitle: 'Zulu' }),
        mk({ moduleId: 'a', moduleTitle: 'Alpha', intervalValue: 6, intervalUnit: 'months',
             completedAt: new Date(now - 400 * DAY).toISOString() }),
        mk({ moduleId: 'u', moduleTitle: 'Uniform', intervalValue: 24, intervalUnit: 'months',
             completedAt: new Date(now - 10 * DAY).toISOString() }),
      ],
      now,
    )
    expect(rows.map((r) => r.moduleId)).toEqual(['a', 'u', 'z'])
  })
})

describe('summarizeRecertDue', () => {
  const mk = (employeeId: string, recertState: 'overdue' | 'due_soon' | 'up_to_date') =>
    ({ employeeId, recertState })

  it('counts DISTINCT guards per bucket (a guard overdue on two modules counts once)', () => {
    const counts = summarizeRecertDue([
      mk('g1', 'overdue'),
      mk('g1', 'overdue'),
      mk('g2', 'overdue'),
      mk('g3', 'due_soon'),
      mk('g4', 'up_to_date'),
    ])
    expect(counts).toEqual({ overdue: 2, dueSoon: 1 })
  })

  it('counts a guard in BOTH buckets when overdue on one module and due-soon on another', () => {
    const counts = summarizeRecertDue([
      mk('g1', 'overdue'),
      mk('g1', 'due_soon'),
    ])
    expect(counts).toEqual({ overdue: 1, dueSoon: 1 })
  })

  it('returns zeros for an empty list or only up-to-date guards', () => {
    expect(summarizeRecertDue([])).toEqual({ overdue: 0, dueSoon: 0 })
    expect(summarizeRecertDue([mk('g1', 'up_to_date'), mk('g2', 'up_to_date')]))
      .toEqual({ overdue: 0, dueSoon: 0 })
  })
})
