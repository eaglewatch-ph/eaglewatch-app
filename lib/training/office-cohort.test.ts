import { describe, it, expect, vi } from 'vitest'
import { getRetroEnforcementImpact } from './retro-admin'
import { loadTargetingUniverse } from './targeting-bulk'
import { loadTrainingCoverage } from './coverage-queries'
import { getBulkInviteCandidates } from './bulk-invite-candidates'
import { fetchBulkInviteCandidates } from '@/app/dashboard/admin/training/dashboard/bulk-invite-actions'

const { from } = vi.hoisted(() => ({ from: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true, access: { isAdmin: true } }) }))
vi.mock('@/lib/training/settings', () => {
  const settings = async () => ({ retroEnforcementMode: 'hard', retroGraceDays: 14, retroScheduledHardAt: null })
  return { getTrainingDashboardSettings: settings, getTrainingDashboardSettingsStrict: settings }
})

const employees = [
  { id: 'guard', full_name: 'Guard', employee_type: 'guard', status: 'on_duty', guard_code: 'G1', detachment_id: 'd1', user_id: 'u1' },
  { id: 'office', full_name: 'Office admin', employee_type: 'office', status: 'office_staff', guard_code: null, detachment_id: null, user_id: 'u2' },
]

// Exercise the real loaders and pagination with local query responses only.
function seed(tables: Record<string, Record<string, unknown>[]>) {
  from.mockImplementation((table: string) => {
    const rows = tables[table] ?? []
    const query = {
      select: () => query,
      eq: () => query, not: () => query, in: () => query, is: () => query, or: () => query,
      order: () => query,
      range: async () => ({ data: rows, error: null }),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(resolve),
    }
    return query
  })
}

function seedCoverage(withAccounts = true) {
  seed({
    employees: employees.map(e => ({ ...e, user_id: withAccounts ? e.user_id : null })),
    training_curricula: [{ id: 'c1', name: 'Default', is_default: true }],
    training_enrollments: employees.map(e => ({ employee_id: e.id, curriculum_id: 'c1' })),
    v_training_required_complete: employees.map(e => ({ employee_id: e.id, curriculum_id: 'c1', last_activity_at: '2026-06-01T00:00:00Z', required_complete: true })),
  })
}

describe('training office cohort boundaries', () => {
  it.each([
    ['locked', 'in_progress', '2026-01-01T00:00:00Z'],
    ['withinGrace', 'in_progress', '2026-06-20T00:00:00Z'],
    ['compliant', 'complete', '2026-01-01T00:00:00Z'],
  ])('excludes office from the %s impact bucket and locked roster', async (bucket, status, assignedAt) => {
    seed({ training_enrollments: employees.map(e => ({
      employee_id: e.id, employees: e, curriculum_id: 'c1', status, assigned_at: assignedAt,
      training_curricula: { id: 'c1', name: 'Enforced', active: true, retro_enforced: true },
    })) })
    const impact = await getRetroEnforcementImpact(new Date('2026-06-22T00:00:00Z'))
    expect({ locked: impact.locked, withinGrace: impact.withinGrace, compliant: impact.compliant })
      .toEqual({ locked: 0, withinGrace: 0, compliant: 0, [bucket]: 1 })
    expect(impact.lockedGuards.map(e => e.employeeId)).toEqual(bucket === 'locked' ? ['guard'] : [])
  })

  it('uses the real employee type even if an office record has a field status', async () => {
    seed({ training_enrollments: [{
      employee_id: 'office', employees: { ...employees[1], status: 'on_duty' },
      curriculum_id: 'c1', status: 'in_progress', assigned_at: '2026-01-01T00:00:00Z',
      training_curricula: { id: 'c1', name: 'Enforced', active: true, retro_enforced: true },
    }] })
    const impact = await getRetroEnforcementImpact(new Date('2026-06-22T00:00:00Z'))
    expect(impact.locked).toBe(0)
    expect(impact.lockedGuards).toEqual([])
  })

  it('defaults the targeting universe to guards', async () => {
    seedCoverage()
    const universe = await loadTargetingUniverse({ from })
    expect(universe.employees.map(e => e.employeeId)).toEqual(['guard'])
    expect([...universe.targeted.keys()]).toEqual(['guard'])
  })

  it('keeps office available to an explicit office audience', async () => {
    seedCoverage()
    const universe = await loadTargetingUniverse({ from }, { audience: 'office' })
    expect(universe.employees.map(e => e.employeeId)).toEqual(['office'])
  })

  it('preserves both audiences for the enrollment backfill', async () => {
    seedCoverage()
    const universe = await loadTargetingUniverse({ from }, { audience: null })
    expect(universe.employees.map(e => e.employeeId)).toEqual(['guard', 'office'])
    expect(universe.targeted.get('office')).toEqual(['c1'])
  })

  it('counts only guards in overall and per-track coverage', async () => {
    seedCoverage()
    const coverage = await loadTrainingCoverage()
    expect(coverage.overall).toEqual({ targeted: 1, reachable: 1, noAccount: 0, fullyEnrolled: 1,
      partiallyEnrolled: 0, notEnrolled: 0, reachableNotEnrolled: 0, started: 1, allComplete: 1 })
    expect(coverage.tracks).toEqual([{ curriculumId: 'c1', curriculumName: 'Default', isDefault: true,
      targeted: 1, reachable: 1, noAccount: 0, enrolled: 1, started: 1, complete: 1 }])
  })

  it('excludes office from bulk invites even without a portal account', async () => {
    seedCoverage(false)
    const result = await getBulkInviteCandidates('all_unprovisioned')
    expect(result.candidates.map(e => e.employeeId)).toEqual(['guard'])
    expect(result.counts.all_unprovisioned).toBe(1)
  })

  // The failure caught: a lost invites read listed people who already hold a live invite, ready to be invited again.
  it('gives no candidate list when the live invites do not load', async () => {
    seedCoverage(false)
    const seeded = from.getMockImplementation()!
    const lost = { data: null, error: { message: 'boom' } }
    const query = {
      select: () => query, in: () => query, order: () => query,
      range: async () => lost,
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(lost).then(resolve),
    }
    from.mockImplementation((table: string) => (table === 'training_invites' ? query : seeded(table)))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(getBulkInviteCandidates('all_unprovisioned')).rejects.toThrow()
    expect(await fetchBulkInviteCandidates('all_unprovisioned'))
      .toEqual({ ok: false, error: 'Could not load the people to invite. Please try again.' })
    vi.restoreAllMocks()
  })
})
