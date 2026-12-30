import { describe, it, expect, vi } from 'vitest'
import { classifyRetroWarnings, runTrainingRetroSweep, type RetroWarningInput } from './retro-sweep'

const db = vi.hoisted(() => ({ replies: {} as Record<string, unknown>, writes: [] as string[] }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const query: Record<string, unknown> = {
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(db.replies[table] ?? { data: [], error: null, status: 200 }).then(resolve),
      }
      for (const m of ['select', 'eq', 'or', 'in', 'is', 'not', 'order', 'range']) query[m] = () => query
      for (const m of ['insert', 'upsert']) query[m] = () => { db.writes.push(table); return query }
      return query
    },
  }),
}))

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

describe('runTrainingRetroSweep', () => {
  // A lost exemptions read counted exempt sites as not exempt, and their guards were warned.
  it('stops before it warns anybody when the exemptions do not load', async () => {
    db.replies = {
      app_settings: { data: [{ key: 'training.retro_enforcement_mode', value: 'hard' }], error: null, status: 200 },
      training_enrollments: {
        data: [{
          employee_id: 'e1', status: 'in_progress', assigned_at: new Date(NOW - 3 * DAY).toISOString(), curriculum_id: 'c1',
          training_curricula: { name: 'Foot Locker' },
          employees: { full_name: 'G', employee_type: 'guard', status: 'on_duty', user_id: 'u1', detachment_id: 'd1' },
        }],
        error: null, status: 200,
      },
      training_retro_exemptions: { data: null, error: null, status: 0 },
    }
    db.writes = []
    await expect(runTrainingRetroSweep(new Date(NOW))).rejects.toThrow()
    expect(db.writes).toEqual([])
  })
})
