import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  runTrainingStuckSweep,
  classifyStuckEnrollments,
  planEnrollmentBackfill,
  capHits,
  type BackfillSubject,
} from './stuck-sweep'


// Runner seams (fetch, settings, notifiers); the not-delivered tests below drive the real run*Sweep loop through these.
const h = vi.hoisted(() => ({
  supRes: { emailSent: false, inAppExpected: true, inAppWritten: true } as { emailSent: boolean; inAppExpected: boolean; inAppWritten: boolean },
  supCalls: [] as { restrictChannels?: string[] }[],
  fetched: [] as unknown[][],
  stamps: [] as { table: string; payload: unknown }[],
  adminCalls: 0,
  adminInputs: [] as { restrictChannels?: string[] }[],
  adminRes: { emailSent: false, inAppExpected: false } as { emailSent: boolean; inAppExpected: boolean; inAppRowId?: string | null },
  adminThrow: false,
  guardRows: [] as unknown[],
  empError: null as null | { code: string },
  /** Array literal the stored row currently holds; null = it still equals whatever snapshot the run read. */
  storedLiteral: null as string | null,
  filters: [] as string[],
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = {}
      b.select = () => b
      b.eq = () => b
      b.maybeSingle = async () => (table === 'employees' && h.empError
        ? { data: null, error: h.empError }
        : { data: { full_name: 'Guard A', user_id: 'u-guard', linked_user_ids: [], email: null }, error: null })
      b.insert = async (row: unknown) => { h.guardRows.push(row); return { error: null } }
      b.update = (payload: unknown) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const q: any = {}
        q.eq = () => q
        q.filter = (_col: string, _op: string, v: string) => { q.lit = v; h.filters.push(v); return q }
        // A conditional write only lands while the stored array still equals the filter literal.
        q.select = async () => {
          const applied = q.lit === undefined || h.storedLiteral === null || q.lit === h.storedLiteral
          if (applied) h.stamps.push({ table, payload })
          return { data: applied ? [{ id: 'row' }] : [], error: null }
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        q.then = (res: any) => { h.stamps.push({ table, payload }); res({ error: null }) }
        return q
      }
      return b
    },
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => h.fetched.shift() ?? [] }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: async (input: { restrictChannels?: string[] }) => { h.supCalls.push(input); return h.supRes } }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: async (input: { restrictChannels?: string[] }) => { h.adminCalls++; h.adminInputs.push(input); if (h.adminThrow) throw new Error('admin lookup failed'); return h.adminRes } }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: async () => ({ ok: true }) }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true, channels: ['in_app'] }) }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => ({ mode: 'legacy' }) }))
vi.mock('@/lib/training/settings', () => ({
  getTrainingDashboardSettings: async () => ({ stuckThresholdDays: 7, softDeadlineDays: 14, gateMode: 'soft', recertSweepMaxPerRun: 500, stuckSweepMaxPerRun: 200, refresherDueSoonDays: 14, retroEnforcementMode: 'soft', retroGraceDays: 14, retroScheduledHardAt: null }),
}))
vi.mock('@/lib/training/targeting-bulk', () => ({ loadTargetingUniverse: async () => ({ employees: [], targeted: [], enrolled: [] }) }))

const NOW = new Date('2026-06-20T00:00:00Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86400_000).toISOString()
const S = { stuckThresholdDays: 7, softDeadlineDays: 14, gateMode: 'soft' as const, recertSweepMaxPerRun: 500, stuckSweepMaxPerRun: 200, refresherDueSoonDays: 14, retroEnforcementMode: 'soft' as const, retroGraceDays: 14, retroScheduledHardAt: null }

describe('classifyStuckEnrollments', () => {
  it('flags incomplete + inactive past threshold, not already notified', () => {
    const rows = [{ id: 'e1', employee_id: 'g1', curriculum_id: 'c1', detachment_id: 'd1', enrollment_status: 'in_progress', required_complete: false, assigned_at: daysAgo(10), last_activity_at: daysAgo(9), stuck_notified_days: [] }]
    expect(classifyStuckEnrollments(rows as any, S, NOW)).toEqual([
      { enrollmentId: 'e1', employeeId: 'g1', curriculumId: 'c1', detachmentId: 'd1', tier: 7, neverStarted: false, daysStuck: 9 },
    ])
  })

  it('marks a never-opened enrollment neverStarted, dated from assignment', () => {
    // The shape the supervisor-track rollout produces: enrolled by the sweep's
    // own backfill, never touched. The guard-personal copy needs to INTRODUCE the
    // track in this case rather than say "you stalled".
    const rows = [{ id: 'e1', employee_id: 'g1', curriculum_id: 'c1', detachment_id: 'd1', enrollment_status: 'in_progress', required_complete: false, assigned_at: daysAgo(12), last_activity_at: null, stuck_notified_days: [] }]
    expect(classifyStuckEnrollments(rows as any, S, NOW)).toEqual([
      { enrollmentId: 'e1', employeeId: 'g1', curriculumId: 'c1', detachmentId: 'd1', tier: 7, neverStarted: true, daysStuck: 12 },
    ])
  })
  it('skips already-notified tier', () => {
    const rows = [{ id: 'e1', employee_id: 'g1', detachment_id: 'd1', enrollment_status: 'in_progress', required_complete: false, assigned_at: daysAgo(10), last_activity_at: daysAgo(9), stuck_notified_days: [7] }]
    expect(classifyStuckEnrollments(rows as any, S, NOW)).toEqual([])
  })
  it('skips complete + recently active', () => {
    const rows = [
      { id: 'e1', employee_id: 'g1', detachment_id: 'd1', enrollment_status: 'complete', required_complete: true, assigned_at: daysAgo(30), last_activity_at: daysAgo(20), stuck_notified_days: [] },
      { id: 'e2', employee_id: 'g2', detachment_id: 'd1', enrollment_status: 'in_progress', required_complete: false, assigned_at: daysAgo(3), last_activity_at: daysAgo(1), stuck_notified_days: [] },
    ]
    expect(classifyStuckEnrollments(rows as any, S, NOW)).toEqual([])
  })
  it('skips rows with no detachment (cannot route to a supervisor)', () => {
    const rows = [{ id: 'e1', employee_id: 'g1', detachment_id: null, enrollment_status: 'in_progress', required_complete: false, assigned_at: daysAgo(10), last_activity_at: daysAgo(9), stuck_notified_days: [] }]
    expect(classifyStuckEnrollments(rows as any, S, NOW)).toEqual([])
  })
})

const sub =(o: Partial<BackfillSubject> & { employeeId: string }): BackfillSubject => ({
  status: 'on_duty', userIds: ['u1'], ...o,
})

describe('planEnrollmentBackfill', () => {
  it('plans one row per targeted curriculum the employee is not yet enrolled in', () => {
    const plan = planEnrollmentBackfill({
      subjects: [sub({ employeeId: 'e1' })],
      targeted: new Map([['e1', ['onboarding', 'sup']]]),
      enrolled: new Map([['e1', new Set(['onboarding'])]]),
    })
    expect(plan).toEqual([{ employeeId: 'e1', curriculumId: 'sup' }])
  })

  it('skips employees with no linked auth user — a nudge cannot reach them', () => {
    const plan = planEnrollmentBackfill({
      subjects: [sub({ employeeId: 'e1', userIds: [] })],
      targeted: new Map([['e1', ['sup']]]),
      enrolled: new Map(),
    })
    expect(plan).toEqual([])
  })

  it('skips terminal-status employees even when they still hold a roster position', () => {
    const plan = planEnrollmentBackfill({
      subjects: [sub({ employeeId: 'e1', status: 'resigned' })],
      targeted: new Map([['e1', ['sup']]]),
      enrolled: new Map(),
    })
    expect(plan).toEqual([])
  })

  it('plans nothing when everything targeted is already enrolled', () => {
    const plan = planEnrollmentBackfill({
      subjects: [sub({ employeeId: 'e1' })],
      targeted: new Map([['e1', ['onboarding']]]),
      enrolled: new Map([['e1', new Set(['onboarding'])]]),
    })
    expect(plan).toEqual([])
  })

  it('is deterministic — sorted by employee then curriculum', () => {
    const plan = planEnrollmentBackfill({
      subjects: [sub({ employeeId: 'b' }), sub({ employeeId: 'a' })],
      targeted: new Map([['b', ['z', 'y']], ['a', ['x']]]),
      enrolled: new Map(),
    })
    expect(plan).toEqual([
      { employeeId: 'a', curriculumId: 'x' },
      { employeeId: 'b', curriculumId: 'y' },
      { employeeId: 'b', curriculumId: 'z' },
    ])
  })
})

describe('capHits', () => {
  it('returns everything and defers nothing when under the cap', () => {
    expect(capHits([1, 2, 3] as any, 10)).toEqual({ run: [1, 2, 3], deferred: 0 })
  })
  it('truncates and reports how many were held back', () => {
    expect(capHits([1, 2, 3, 4] as any, 2)).toEqual({ run: [1, 2], deferred: 2 })
  })
  it('treats a non-positive cap as no cap rather than silently firing nothing', () => {
    expect(capHits([1, 2] as any, 0)).toEqual({ run: [1, 2], deferred: 0 })
  })
})

// R1-F1: notifySupervisors RESOLVES (does not throw) with inAppExpected && !inAppWritten when the supervisor lookup fails; stamping then would lose the notice.
describe('runTrainingStuckSweep: supervisor notice not delivered', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.stamps = []
    h.supCalls = []
    h.adminCalls = 0
    h.adminInputs = []
    h.adminRes = { emailSent: false, inAppExpected: false }
    h.adminThrow = false
    h.guardRows = []
    h.empError = null
    h.storedLiteral = null
    h.filters = []
    h.fetched = [
      [{ employee_id: 'g1', curriculum_id: 'c1', detachment_id: 'd1', enrollment_status: 'in_progress', required_complete: false, assigned_at: daysAgo(10), last_activity_at: daysAgo(9) }],
      [{ id: 'e1', employee_id: 'g1', curriculum_id: 'c1', stuck_notified_days: [] }],
    ]
  })
  it('delivered: the tier is stamped (control)', async () => {
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 1, errors: 0 })
    expect(h.stamps).toEqual([{ table: 'training_enrollments', payload: { stuck_notified_days: [7] } }])
  })
  // #2520: a supervisor read that keeps failing used to throw before notifyAdmins and the guard's personal notice, so neither ever went out.
  it('not delivered: the tier is NOT stamped (the next run retries) but the admin and guard legs still went out, recorded by the others marker', async () => {
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 0, errors: 1, personalNotified: 1 })
    expect(h.adminCalls).toBe(1)
    expect(h.guardRows).toHaveLength(1)
    expect(h.stamps).toEqual([{ table: 'training_enrollments', payload: { stuck_notified_days: [-10007] } }])
  })
  it('next run with the others marker: the supervisor leg retries alone, admin and guard are NOT repeated, and nothing new is written', async () => {
    h.fetched[1] = [{ id: 'e1', employee_id: 'g1', curriculum_id: 'c1', stuck_notified_days: [-10007] }]
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 0, errors: 1, personalNotified: 0 })
    expect(h.supCalls).toHaveLength(1)
    expect(h.adminCalls).toBe(0)
    expect(h.guardRows).toEqual([])
    expect(h.stamps).toEqual([])
  })
  it('delivered on the retry: the tier is stamped and both pending markers are gone, still without repeating admin/guard', async () => {
    h.fetched[1] = [{ id: 'e1', employee_id: 'g1', curriculum_id: 'c1', stuck_notified_days: [-7, -10007] }]
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 1, errors: 0 })
    expect(h.adminCalls).toBe(0)
    expect(h.stamps).toEqual([{ table: 'training_enrollments', payload: { stuck_notified_days: [7] } }])
  })
  // A failed employee read looks like "a guard with no login or email"; with the supervisor leg also failing, the others marker would be written and the
  // guard (whose contact is readable next run) would never be nudged.
  it('employee read error + supervisor not delivered: the hit fails with nothing sent, no marker and no stamp', async () => {
    h.empError = { code: 'XX000' }
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 0, errors: 1 })
    expect(h.supCalls).toEqual([])
    expect(h.guardRows).toEqual([])
    expect(h.stamps).toEqual([])
  })
  // An overlapping run stamped the tier after this run read its snapshot; the failed run's late marker write (built from the OLD snapshot) must not erase it.
  it('the marker write is conditional on the snapshot: a row another run already stamped is left untouched', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.storedLiteral = '{7}'
    h.supRes = { emailSent: true, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 0, errors: 1 })
    expect(h.filters).toEqual(['{}'])
    expect(h.stamps).toEqual([])
  })
  it('asks notifySupervisors for a strict lookup so a registry mixed audience cannot shrink and be stamped (#2521)', async () => {
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    await runTrainingStuckSweep(NOW)
    expect(h.supCalls[0]).toMatchObject({ strictLookup: true })
  })
  // #2522: notifySupervisors still emails after a failed inbox insert. Stamping the tier would drop the inbox copy for a supervisor with email off;
  // not stamping at all would re-email every run. So the row records "emailed, inbox missing" as -tier and stays due.
  it('inbox insert failed but the email was accepted: the tier is NOT stamped, -tier marks the email as sent, and the hit is an error', async () => {
    h.supRes = { emailSent: true, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 0, errors: 1 })
    expect(h.stamps).toEqual([{ table: 'training_enrollments', payload: { stuck_notified_days: [-7, -10007] } }])
  })
  it('a row already marked -tier retries the inbox copy only, then stamps the tier and drops the marker', async () => {
    h.fetched[1] = [{ id: 'e1', employee_id: 'g1', curriculum_id: 'c1', stuck_notified_days: [-7] }]
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 1, errors: 0 })
    expect(h.supCalls.map((c) => c.restrictChannels)).toEqual([['in_app']])
    expect(h.stamps).toEqual([{ table: 'training_enrollments', payload: { stuck_notified_days: [7] } }])
  })
  it('a row already marked -tier and others-notified whose inbox insert fails again writes nothing (no stale marker overwrite) and does not re-email', async () => {
    h.fetched[1] = [{ id: 'e1', employee_id: 'g1', curriculum_id: 'c1', stuck_notified_days: [-7, -10007] }]
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 0, errors: 1 })
    expect(h.supCalls.map((c) => c.restrictChannels)).toEqual([['in_app']])
    expect(h.stamps).toEqual([])
  })
  it('first attempt sends both channels (no restriction)', async () => {
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    await runTrainingStuckSweep(NOW)
    expect(h.supCalls.map((c) => c.restrictChannels)).toEqual([undefined])
  })
  // #3046: notifyAdmins RESOLVES { inAppExpected: true, inAppRowId: null } when the admin inbox insert fails (the registry path may still have emailed);
  // stamping the tier then left admins without the notice for good.
  it('admin inbox insert failed (email accepted) with the supervisor delivered: the tier is NOT stamped, the markers record supervisor, admin email and guard notice, and the hit is an error', async () => {
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    h.adminRes = { emailSent: true, inAppExpected: true, inAppRowId: null }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 0, errors: 1, personalNotified: 1 })
    expect(h.stamps).toEqual([{ table: 'training_enrollments', payload: { stuck_notified_days: [-30007, -25007, -20007] } }])
  })
  it('next run with those markers: supervisors are NOT re-notified, admins get an in_app-only retry (no second email), the guard is NOT repeated, then the tier is stamped and every marker dropped', async () => {
    h.fetched[1] = [{ id: 'e1', employee_id: 'g1', curriculum_id: 'c1', stuck_notified_days: [-30007, -25007, -20007] }]
    h.adminRes = { emailSent: false, inAppExpected: true, inAppRowId: 'n1' }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 1, errors: 0, personalNotified: 0 })
    expect(h.supCalls).toEqual([])
    expect(h.adminInputs.map((c) => c.restrictChannels)).toEqual([['in_app']])
    expect(h.guardRows).toEqual([])
    expect(h.stamps).toEqual([{ table: 'training_enrollments', payload: { stuck_notified_days: [7] } }])
  })
  it('the admin inbox insert fails again on the retry: nothing is rewritten and the hit stays due', async () => {
    h.fetched[1] = [{ id: 'e1', employee_id: 'g1', curriculum_id: 'c1', stuck_notified_days: [-30007, -25007, -20007] }]
    h.adminRes = { emailSent: false, inAppExpected: true, inAppRowId: null }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 0, errors: 1 })
    expect(h.stamps).toEqual([])
  })
  // A throwing admin broadcast must not hold back the guard's own notice, and must not make the next run repeat it.
  it('notifyAdmins throws with the supervisor delivered: the guard notice still goes out once and the next run retries the admin leg in full, without repeating guard or supervisors', async () => {
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    h.adminThrow = true
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 0, errors: 1, personalNotified: 1 })
    expect(h.stamps).toEqual([{ table: 'training_enrollments', payload: { stuck_notified_days: [-30007, -20007] } }])

    h.fetched = [
      [{ employee_id: 'g1', curriculum_id: 'c1', detachment_id: 'd1', enrollment_status: 'in_progress', required_complete: false, assigned_at: daysAgo(10), last_activity_at: daysAgo(9) }],
      [{ id: 'e1', employee_id: 'g1', curriculum_id: 'c1', stuck_notified_days: [-30007, -20007] }],
    ]
    h.stamps = []
    h.supCalls = []
    h.adminInputs = []
    h.adminThrow = false
    h.adminRes = { emailSent: true, inAppExpected: true, inAppRowId: 'n1' }
    expect(await runTrainingStuckSweep(NOW)).toMatchObject({ fired: 1, errors: 0, personalNotified: 0 })
    expect(h.supCalls).toEqual([])
    expect(h.adminInputs.map((c) => c.restrictChannels)).toEqual([undefined])
    expect(h.guardRows).toHaveLength(1)
    expect(h.stamps).toEqual([{ table: 'training_enrollments', payload: { stuck_notified_days: [7] } }])
  })
})
