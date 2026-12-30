import { describe, it, expect, vi, beforeEach } from 'vitest'
import { loadRecertAnalytics, loadRecertKpis, loadRefresherDueRows, countRecertsDue } from './recert-admin'
import { EMPLOYEE_INACTIVE_STATUSES, EMPLOYEE_TRAINING_ONLY_STATUSES } from '@/lib/employee-statuses'

const { rpc, dueSoonDays, stubFrom } = vi.hoisted(() => ({
  rpc: vi.fn(),
  dueSoonDays: vi.fn(async () => 14),
  // The two reads the row loader makes itself: the enforced curricula (a list) and the due-soon window (one setting row).
  stubFrom: (over: Record<string, object> = {}) => (table: string) => {
    const reply = { data: table === 'app_settings' ? null : [], error: null, status: 200, ...over[table] }
    const query = {
      select: () => query, eq: () => query, maybeSingle: async () => reply,
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(reply).then(resolve),
    }
    return query
  },
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc, from: stubFrom() }) }))
vi.mock('@/lib/training/retro-admin', () => ({
  getRetroEnforcementImpact: async () => ({ lockedGuards: [] }),
}))
vi.mock('@/lib/training/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/training/settings')>()),
  getRefresherDueSoonDays: dueSoonDays,
}))
vi.mock('@/lib/training/cadence-context', () => ({
  hasCadenceOverrides: async () => false,
  loadCadenceContext: async () => ({ cadenceFor: () => ({ value: 6, unit: 'months', source: 'module' }) }),
  buildCadenceContext: () => ({ cadenceFor: () => ({ value: 6, unit: 'months', source: 'module' }) }),
}))
const mockRows = () => [
    { id: 'guard', status: 'on_duty', completed: '2026-06-01T00:00:00Z' },
    { id: 'office', status: 'office_staff', completed: '2026-01-01T00:00:00Z' },
  ].map((r) => ({
    id: r.id, employee_id: r.id, module_id: 'module', curriculum_id: 'curriculum',
    cycle: 1, completed_at: r.completed,
    training_curricula: { name: 'Safety' },
    training_modules: { title: 'Safety module', refresher_interval_value: 6, refresher_interval_unit: 'months' },
    employees: { position: r.status === 'office_staff' ? 'Administrator' : 'Security Guard', full_name: r.id, status: r.status, detachment_id: null, detachments: null },
  }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => mockRows(), fetchAllRowsConcurrent: async () => mockRows() }))

const now = new Date('2026-07-10T00:00:00Z')

describe('loadRecertAnalytics audience', () => {
  it('defaults to guards, including snapshot callers that omit audience', async () => {
    const result = await loadRecertAnalytics({ now })
    expect(result.kpis).toMatchObject({ totalGuards: 1, compliant: 1, overdue: 0, rate: 100 })
  })

  it('threads office through the real refresher loader and includes null-detachment staff', async () => {
    const result = await loadRecertAnalytics({ now, audience: 'office' })
    expect(result.kpis).toMatchObject({ totalGuards: 1, compliant: 0, overdue: 1, rate: 0 })
    expect(result.byModule[0].totalGuards).toBe(1)
    expect(result.byPosition[0]).toMatchObject({ key: 'Administrator', totalGuards: 1 })
  })

  it('still applies curriculum filters within the office cohort', async () => {
    expect((await loadRecertAnalytics({ now, audience: 'office', curriculumId: 'other' })).kpis.totalGuards).toBe(0)
  })
})

describe('loadRecertKpis (one RPC call)', () => {
  const row = { total_guards: 3, compliant: 1, due_soon: 1, overdue: 1, modules_tracked: 7 }
  beforeEach(() => {
    rpc.mockReset()
    rpc.mockResolvedValue({ data: [row], error: null, status: 200 })
    dueSoonDays.mockClear()
  })

  // Catches the card sending the wrong audience / status lists / instant / window, which would silently change the headline numbers.
  it.each([
    [{ now, audience: 'guards' as const }, false],
    [{ now, audience: 'office' as const }, true],
    [{ now }, false],
  ])('sends the audience, the TS status constants, the instant and the due-soon window: %j', async (args, office) => {
    dueSoonDays.mockResolvedValueOnce(21)
    await loadRecertKpis(args)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('training_recert_kpis', {
      p_now: now.toISOString(),
      p_due_soon_days: 21,
      p_office: office,
      p_inactive_statuses: [...EMPLOYEE_INACTIVE_STATUSES],
      p_training_only_statuses: [...EMPLOYEE_TRAINING_ONLY_STATUSES],
    })
  })

  // Catches a column mix-up in the row mapping, or the rate drifting from the Analytics tab's definition (one decimal, 0 when empty).
  it('maps the row and computes the rate with the shared definition', async () => {
    expect(await loadRecertKpis({ now })).toEqual({ totalGuards: 3, compliant: 1, dueSoon: 1, overdue: 1, rate: 33.3, modulesTracked: 7 })
    rpc.mockResolvedValue({ data: [{ total_guards: 0, compliant: 0, due_soon: 0, overdue: 0, modules_tracked: 0 }], error: null, status: 200 })
    expect(await loadRecertKpis({ now })).toMatchObject({ totalGuards: 0, rate: 0, modulesTracked: 0 })
  })

  // Catches a failed read rendering as "0 guards": it must throw (the health card turns that into "unavailable") and leave a trace.
  it.each([
    ['an rpc error', { data: null, error: { code: '42883' }, status: 404 }],
    ['an unreachable server', { data: null, error: null, status: 0 }],
    ['no row', { data: [], error: null, status: 200 }],
    ['a non-integer field', { data: [{ ...row, overdue: null }], error: null, status: 200 }],
  ])('throws on %s and logs a constant message', async (_label, result) => {
    rpc.mockResolvedValue(result)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(loadRecertKpis({ now })).rejects.toThrow(/Recert KPI read/)
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0][0])).toMatch(/^\[recert-kpis\] rpc /)
    log.mockRestore()
  })
})

it('keeps Expiring Files counts scoped to the selected audience and employee', async () => {
  const office = await countRecertsDue({ audience: 'office' })
  expect(office.overdue + office.dueSoon).toBe(1)
  const other = await countRecertsDue({ audience: 'office', employeeId: 'guard' })
  expect(other.overdue + other.dueSoon).toBe(0)
})

// Catches the Refreshers list saying "not enforced" for everybody, or listing Due soon rows against the wrong window.
describe('loadRefresherDueRows reads it cannot do without', () => {
  it.each([
    ['the enforced curricula', 'training_curricula'],
    ['the due-soon window', 'app_settings'],
  ])('rejects when %s do not load', async (_label, table) => {
    for (const reply of [{ data: null, error: { code: '42501' }, status: 401 }, { data: null, error: null, status: 0 }]) {
      const client = { from: stubFrom({ [table]: reply }) } as never
      await expect(loadRefresherDueRows({ client, now })).rejects.toThrow(/did not load/)
    }
  })
})
