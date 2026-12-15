import { describe, expect, it, vi } from 'vitest'

// getOfflineIdentity resolves "which employee is this login". A second (linked_user_ids) login of the same
// guard/SA must resolve the same employee as the primary login, or it seeds no SA store scope / identity.
type Emp = { id: string; user_id: string; linked_user_ids: string[]; employee_type: string; detachment_id: string | null; shift: string | null; guard_code: string | null; full_name: string }
const { state, scopeSpy } = vi.hoisted(() => ({
  state: { login: 'u1', employees: [] as Emp[], empError: null as unknown, roles: ['sa'] as string[],
    link: { employeeId: null as string | null, readFailed: false }, assignError: null as unknown, assignRows: [] as unknown[], profileError: null as unknown },
  scopeSpy: vi.fn(async () => ({ clients: ['McDonalds'], stores: [{ id: 's1', name: 'Store 1', clientName: 'McDonalds' }] })),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      let expr = ''
      let types: string[] | null = null
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        or: (e: string) => { expr = e; return chain },
        in: (_c: string, v: string[]) => { types = v; return chain },
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () => {
          if (table === 'profiles') return state.profileError ? { data: null, error: state.profileError } : { data: { status: 'active', roles: state.roles }, error: null }
          throw new Error('employees must be read as a list (maybeSingle errors on >1 row)')
        },
        then: (res: (v: unknown) => unknown) => {
          if (table === 'detachment_supervisors') return Promise.resolve({ data: state.assignError ? null : state.assignRows, error: state.assignError }).then(res)
          if (state.empError) return Promise.resolve({ data: null, error: state.empError }).then(res)
          const uid = /user_id\.eq\.([^,]+)/.exec(expr)?.[1] ?? ''
          const rows = state.employees
            .filter((e) => (e.user_id === uid || e.linked_user_ids.includes(uid)) && (!types || types.includes(e.employee_type)))
            .sort((a, b) => a.employee_type.localeCompare(b.employee_type))
          return Promise.resolve({ data: rows.map((r) => ({ ...r, detachments: null })), error: null }).then(res)
        },
      }
      return chain
    },
  }),
}))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: state.login }), findEmployeeIdForUser: async () => null, findEmployeeIdForUserRead: async () => state.link }))
vi.mock('@/lib/dashboard/role-home/fetchers/guard/where-to-report', () => ({ getGuardWhereToReport: vi.fn(async () => null) }))
vi.mock('@/lib/dashboard/role-home/fetchers/guard/streak', () => ({ getGuardDutyStreak: vi.fn(async () => null) }))
vi.mock('@/lib/dashboard/role-home/fetchers/sa/scope', () => ({ getSaScopeForEmployee: scopeSpy, clientBucket: (c: string) => c }))
vi.mock('@/lib/soundoff/prescribed-matrix-cache', () => ({ getPrescribedHoursMatrix: async () => [] }))

import { getOfflineIdentity } from '../offline-identity'

const SA: Emp = { id: 'e1', user_id: 'u1', linked_user_ids: ['u1-linked'], employee_type: 'sa', detachment_id: null, shift: null, guard_code: null, full_name: 'Dela Cruz, Juan' }

describe('getOfflineIdentity — employee resolution is alias-aware', () => {
  it('the primary login and the linked login get the same employee and the same SA store scope', async () => {
    state.employees = [SA]; state.empError = null
    state.login = 'u1'
    const primary = await getOfflineIdentity()
    state.login = 'u1-linked'
    const linked = await getOfflineIdentity()
    expect(primary?.employeeId).toBe('e1')
    expect(linked?.employeeId).toBe('e1')
    expect(linked?.employeeType).toBe('sa')
    expect(linked?.saScope).toEqual(primary?.saScope)
    expect(linked?.saScope?.stores).toHaveLength(1)
    // identity stays that of the login, not the employee's primary uid
    expect(linked?.userId).toBe('u1-linked')
  })

  it('a linked supervisor-type employee (Detachment Commander) seeds an employee identity', async () => {
    state.employees = [{ ...SA, id: 'sup1', employee_type: 'supervisor' }]; state.empError = null; state.login = 'u1'
    expect((await getOfflineIdentity())?.employeeId).toBe('sup1')
  })

  it('uid is primary on E1 and an alias on E2: E1 is the identity; an alias on two employees seeds none', async () => {
    const e2: Emp = { ...SA, id: 'e2', user_id: 'u2', linked_user_ids: ['u1'] }
    state.employees = [e2, SA]; state.empError = null; state.login = 'u1'
    expect((await getOfflineIdentity())?.employeeId).toBe('e1')
    const a: Emp = { ...SA, id: 'ea', user_id: 'ua', linked_user_ids: ['shared'] }
    const b: Emp = { ...SA, id: 'eb', user_id: 'ub', linked_user_ids: ['shared'], employee_type: 'guard' }
    state.employees = [a, b]; state.login = 'shared'
    scopeSpy.mockClear()
    const id = await getOfflineIdentity()
    expect(id?.employeeId).toBeNull()
    expect(scopeSpy).not.toHaveBeenCalled()
  })

  it('a login with no employee row seeds no employee and no SA scope (nothing granted)', async () => {
    state.employees = [SA]; state.empError = null; state.login = 'u-stranger'
    scopeSpy.mockClear()
    const id = await getOfflineIdentity()
    expect(id?.employeeId).toBeNull()
    expect(id?.saScope).toBeNull()
    expect(scopeSpy).not.toHaveBeenCalled()
  })

  it('an unreadable employee lookup is logged and seeds no employee', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    state.employees = [SA]; state.empError = { message: 'boom' }; state.login = 'u1'
    const id = await getOfflineIdentity()
    expect(id?.employeeId).toBeNull()
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('employee lookup failed'), expect.anything())
    spy.mockRestore()
  })
})

describe('getOfflineIdentity — arrivalAvailable mirrors the online Confirm Arrival entry', () => {
  // The sidebar shows "Confirm Arrival" (lib/nav/admin-nav.ts, Guard group) when ARRIVAL_SOUNDOFF_ENABLED
  // is on AND the viewer is a guard or admin (lib/nav/visibility isGroupVisible + requiresArrival).
  const GUARD: Emp = { ...SA, id: 'g1', user_id: 'ug', linked_user_ids: [], employee_type: 'guard' }
  const cases: Array<[string, string | undefined, string[], boolean]> = [
    ['switch on + guard', 'true', ['guard'], true],
    ['switch on + admin', 'true', ['admin'], true],
    ['switch on + super_admin', 'true', ['super_admin'], true],
    ['switch on + sa', 'true', ['sa'], false],
    ['switch on + supervisor', 'true', ['supervisor'], false],
    ['switch on + no roles', 'true', [], false],
    ['switch off + guard', 'false', ['guard'], false],
    ['switch unset + guard', undefined, ['guard'], false],
    ['switch off + admin', undefined, ['admin'], false],
  ]
  it.each(cases)('%s', async (_n, env, roles, expected) => {
    if (env === undefined) vi.stubEnv('ARRIVAL_SOUNDOFF_ENABLED', '')
    else vi.stubEnv('ARRIVAL_SOUNDOFF_ENABLED', env)
    state.employees = [GUARD]; state.empError = null; state.login = 'ug'; state.roles = roles
    try {
      expect((await getOfflineIdentity())?.arrivalAvailable).toBe(expected)
    } finally {
      vi.unstubAllEnvs(); state.roles = ['sa']
    }
  })
})

// #2196: the supervisor's assigned detachments are cached for cold-open offline entry. A FAILED read must not be cached as [] (the
// hub would then offer nothing); getOfflineIdentity answers null so the seeder keeps the prior cache. A genuine no-link stays [].
describe('getOfflineIdentity — supervisor assignedDetachments', () => {
  const setup = (over: Partial<typeof state>) => { Object.assign(state, { login: 'u1', employees: [], empError: null, roles: ['supervisor'], link: { employeeId: 'e9', readFailed: false }, assignError: null, assignRows: [], profileError: null }, over) }
  // The roles are confirmed but the scope is not: the identity still comes back (so the seeder knows the roles), with assignedDetachments
  // null = "scope unknown" (for a non-admin supervisor), never [].
  it('a failed employee-link read leaves the scope unknown (null), not []', async () => {
    setup({ link: { employeeId: null, readFailed: true } })
    expect(await getOfflineIdentity()).toMatchObject({ roles: ['supervisor'], assignedDetachments: null })
  })
  it('a failed detachment_supervisors read leaves the scope unknown (null), not []', async () => {
    setup({ assignError: { message: 'db down' } })
    expect(await getOfflineIdentity()).toMatchObject({ roles: ['supervisor'], assignedDetachments: null })
  })
  it('a failed profiles read answers null: the roles are unknown, so nothing is seeded', async () => {
    setup({ profileError: { message: 'db down' } })
    expect(await getOfflineIdentity()).toBeNull()
  })
  it('a supervisor with no employee link genuinely has []', async () => {
    setup({ link: { employeeId: null, readFailed: false } })
    expect(await getOfflineIdentity()).toMatchObject({ assignedDetachments: [] })
  })
  it('a healthy read caches the assigned detachments', async () => {
    setup({ assignRows: [{ detachment_id: 'd1', detachments: { id: 'd1', name: 'Alpha' } }] })
    expect(await getOfflineIdentity()).toMatchObject({ assignedDetachments: [{ id: 'd1', name: 'Alpha' }] })
  })
})
