import { describe, it, expect } from 'vitest'
import { classifyRetroWarnings, type RetroWarningInput } from './retro-sweep'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-06-22T00:00:00Z')

const guard = (over: Partial<RetroWarningInput> = {}): RetroWarningInput => ({
  employeeId: 'e1', employeeType: 'guard', employeeStatus: 'on_duty', userId: 'u1', linkedUserIds: [],
  fullName: 'G', enforced: [{
    curriculumId: 'c1', curriculumName: 'Foot Locker', enrollmentComplete: false,
    enrollmentAssignedAt: new Date(NOW - 3 * DAY).toISOString(), modules: [],
  }], ...over,
})

describe('classifyRetroWarnings', () => {
  it('does NOT warn office staff on an enforced incomplete curriculum', () => {
    const office = guard({ employeeId: 'office', employeeType: 'office', employeeStatus: 'office_staff' })
    expect(classifyRetroWarnings([office, guard()], 'hard', 14, NOW).map(h => h.employeeId)).toEqual(['e1'])
  })
  it('warns a within-grace guard under hard mode (binding anchor + graceEndsAt)', () => {
    const hits = classifyRetroWarnings([guard()], 'hard', 14, NOW)
    expect(hits).toHaveLength(1)
    expect(hits[0].employeeId).toBe('e1')
    expect(hits[0].curriculumId).toBe('c1')
    expect(hits[0].reason).toBe('incomplete')
    expect(Date.parse(hits[0].graceEndsAt)).toBeGreaterThan(NOW) // grace still in the future
    expect(hits[0].anchorAt).not.toBeNull()
  })
  it('does NOT warn under soft mode (no lock is coming)', () => {
    expect(classifyRetroWarnings([guard()], 'soft', 14, NOW)).toHaveLength(0)
  })
  it('does NOT warn a guard already past grace (they are locked, not within grace)', () => {
    const past = guard({ enforced: [{ curriculumId: 'c1', curriculumName: 'FL', enrollmentComplete: false, enrollmentAssignedAt: '2026-01-01T00:00:00Z', modules: [] }] })
    expect(classifyRetroWarnings([past], 'hard', 14, NOW)).toHaveLength(0)
  })
  it('does NOT warn a compliant guard', () => {
    const ok = guard({ enforced: [{ curriculumId: 'c1', curriculumName: 'FL', enrollmentComplete: true, enrollmentAssignedAt: '2026-01-01T00:00:00Z', modules: [] }] })
    expect(classifyRetroWarnings([ok], 'hard', 14, NOW)).toHaveLength(0)
  })
})
