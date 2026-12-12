// The role gates in lib/auth.ts must read roles through activeRoles(): a deactivated / pending / rejected profile
// keeps its stored roles, and middleware skips its status check while the 60s profile cookie is warm, so a gate that
// reads profile.roles directly still admits a deactivated admin. Each gate is React cache()'d, so every case resets
// modules and imports fresh.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const createClient = vi.hoisted(() => vi.fn())
const redirect = vi.hoisted(() => vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`) }))

vi.mock('server-only', () => ({}))
vi.mock('next/navigation', () => ({ redirect }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/sa-scope/head', () => ({
  getHeadClientIds: vi.fn().mockResolvedValue([]),
  loadHeadStores: vi.fn().mockResolvedValue([]),
  loadHeadDetachmentIds: vi.fn().mockResolvedValue([]),
}))

let roles: string[]
let status: string
let failing: Set<string>
let signedOut: boolean
let employeeRows: unknown[]

function client() {
  return {
    auth: {
      getClaims: async () => ({ data: { claims: signedOut ? null : { sub: 'u1', email: 'x@x.ph' } } }),
      getUser: async () => ({ data: { user: { id: 'u1', email: 'x@x.ph' } } }),
    },
    from: (table: string) => {
      const c: Record<string, unknown> = {}
      const rows = (): unknown[] =>
        table === 'profiles'
          ? [{ id: 'u1', full_name: 'X', email: 'x@x.ph', roles, status, admin_classifications: [], manager_classifications: [] }]
          : table === 'employees' ? employeeRows : []
      const error = failing.has(table) ? { message: 'db down', code: 'XX000' } : null
      for (const m of ['select', 'order', 'or', 'eq', 'in', 'neq']) c[m] = () => c
      c.maybeSingle = async () => ({ data: error ? null : rows()[0] ?? null, error })
      c.single = async () => ({ data: error ? null : rows()[0] ?? null, error })
      c.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: error ? null : rows(), error }).then(res)
      return c
    },
  }
}

async function load() {
  vi.resetModules()
  return import('@/lib/auth')
}

beforeEach(() => {
  roles = ['admin']
  status = 'active'
  failing = new Set()
  signedOut = false
  employeeRows = []
  createClient.mockReset().mockImplementation(async () => client())
  redirect.mockClear()
})

describe('activeRoles', () => {
  it('returns the roles only for an active profile', async () => {
    const { activeRoles } = await load()
    expect(activeRoles({ roles: ['admin', 'sa'], status: 'active' })).toEqual(['admin', 'sa'])
    for (const s of ['inactive', 'pending', 'rejected', '']) {
      expect(activeRoles({ roles: ['admin'], status: s })).toEqual([])
    }
  })
  it('treats a missing profile or a missing status as no roles', async () => {
    const { activeRoles } = await load()
    expect(activeRoles(null)).toEqual([])
    expect(activeRoles(undefined)).toEqual([])
    expect(activeRoles({ roles: ['admin'] } as never)).toEqual([])
  })
})

describe('getMyActiveRoles', () => {
  it('is the active roles of the current profile', async () => {
    const { getMyActiveRoles } = await load()
    expect(await getMyActiveRoles()).toEqual(['admin'])
    status = 'inactive'
    expect(await (await load()).getMyActiveRoles()).toEqual([])
  })
})

const NON_ACTIVE = ['inactive', 'pending', 'rejected']
const ROLE_SETS: Array<[string, string[]]> = [
  ['admin', ['admin']],
  ['super_admin', ['admin', 'super_admin']],
  ['supervisor', ['supervisor']],
  ['sa', ['sa']],
]

describe.each(NON_ACTIVE)('a %s profile', (s) => {
  beforeEach(() => { status = s })

  it.each(ROLE_SETS)('%s: every role gate refuses', async (_label, r) => {
    roles = r
    const a = await load()
    await expect(a.requireAdmin()).rejects.toThrow('Forbidden')
    await expect(a.getAdminContext()).rejects.toThrow('Forbidden')
    await expect(a.requireSupervisorOrAdmin()).rejects.toThrow('Forbidden')
    await expect(a.requireSaOrAdmin()).rejects.toThrow('Forbidden')
    await expect(a.requireSaSupervisorOrAdmin()).rejects.toThrow('Forbidden')
    await expect(a.requireSupervisorOrAdminPage()).rejects.toThrow('REDIRECT:/dashboard')
    await expect(a.requireSaOrAdminPage()).rejects.toThrow('REDIRECT:/dashboard')
    await expect(a.requireUserEditPermission('someone-else')).rejects.toThrow('Forbidden')
  })
})

describe('an active profile still passes', () => {
  it('admin: all admin-tier gates', async () => {
    const a = await load()
    await expect(a.requireAdmin()).resolves.toBeUndefined()
    await expect(a.getAdminContext()).resolves.toMatchObject({ userId: 'u1', isSuperAdmin: false })
    await expect(a.requireSupervisorOrAdmin()).resolves.toMatchObject({ isAdmin: true })
    await expect(a.requireSaOrAdmin()).resolves.toMatchObject({ isAdmin: true })
    await expect(a.requireSaSupervisorOrAdmin()).resolves.toMatchObject({ isAdmin: true })
  })
  it('super_admin: requireUserEditPermission', async () => {
    roles = ['admin', 'super_admin']
    const a = await load()
    await expect(a.requireUserEditPermission('someone-else')).resolves.toBeUndefined()
  })
  it('supervisor: the supervisor gates, not the admin one', async () => {
    roles = ['supervisor']
    const a = await load()
    await expect(a.requireSupervisorOrAdmin()).resolves.toMatchObject({ isSupervisor: true, isAdmin: false })
    await expect(a.requireSaSupervisorOrAdmin()).resolves.toMatchObject({ isSupervisor: true })
    await expect(a.requireAdmin()).rejects.toThrow('Forbidden')
  })
  it('sa: the SA gates', async () => {
    roles = ['sa']
    const a = await load()
    await expect(a.requireSaOrAdmin()).resolves.toMatchObject({ isSa: true, isAdmin: false })
    await expect(a.requireSaSupervisorOrAdmin()).resolves.toMatchObject({ isSa: true })
  })
})

// Pages gate with requireSaOrAdminPage: a denied user is bounced, never thrown at (a throw renders the 500 crash screen:
// Sentry EWIAPP-1Q / EWIAPP-4, guards and supervisors opening a shared McDonald's SA-portal link).
describe('requireSaOrAdminPage', () => {
  it.each([['guard', ['guard']], ['supervisor', ['supervisor']]])('%s: redirected to /dashboard, not thrown at', async (_l, r) => {
    roles = r
    const a = await load()
    await expect(a.requireSaOrAdminPage()).rejects.toThrow('REDIRECT:/dashboard')
    await expect(a.requireSaOrAdmin()).rejects.toThrow('Forbidden: SA or admin role required')
  })
  it('signed out: /login', async () => {
    signedOut = true
    const a = await load()
    await expect(a.requireSaOrAdminPage()).rejects.toThrow('REDIRECT:/login')
  })
  it('admin and sa get the same access object requireSaOrAdmin returns', async () => {
    for (const r of [['admin'], ['sa']]) {
      roles = r
      const a = await load()
      expect(await a.requireSaOrAdminPage()).toEqual(await a.requireSaOrAdmin())
      expect(await a.requireSaOrAdminPage()).toMatchObject(r[0] === 'admin' ? { isAdmin: true } : { isSa: true, isAdmin: false })
    }
  })
})

// Same for the Critical Incident Statistics page (#2880): a guard-only account opening a shared stats link passed the
// section gate and then hit the throwing gate, the 500 crash screen.
describe('requireSaSupervisorOrAdminPage', () => {
  it('guard-only: redirected to /dashboard, not thrown at (the action gate still throws)', async () => {
    roles = ['guard']
    const a = await load()
    await expect(a.requireSaSupervisorOrAdminPage()).rejects.toThrow('REDIRECT:/dashboard')
    await expect(a.requireSaSupervisorOrAdmin()).rejects.toThrow('Forbidden: SA, supervisor, or admin role required')
  })
  it('signed out: /login', async () => {
    signedOut = true
    const a = await load()
    await expect(a.requireSaSupervisorOrAdminPage()).rejects.toThrow('REDIRECT:/login')
  })
  it('admin, supervisor and sa get the same access object requireSaSupervisorOrAdmin returns', async () => {
    for (const r of [['admin'], ['supervisor'], ['sa']]) {
      roles = r
      const a = await load()
      expect(await a.requireSaSupervisorOrAdminPage()).toEqual(await a.requireSaSupervisorOrAdmin())
      expect(await a.requireSaSupervisorOrAdminPage()).toMatchObject({ userId: 'u1', roles: expect.arrayContaining(r) })
    }
  })
})

// #2196: a failed employees / detachment_supervisors / detachments READ must not look like "supervises nothing": an offline
// augmentation replay denied on that is failed for good. The access carries readFailed so the writer can answer retryable.
describe('requireSupervisorOrAdmin — a failed scope read', () => {
  it.each([
    ['employees', ['supervisor']],
    ['detachment_supervisors', ['supervisor']],
    ['detachments', ['admin']],
  ])('a failed %s read is readFailed with an empty scope', async (table, r) => {
    roles = r
    employeeRows = [{ id: 'e1', user_id: 'u1' }]
    failing = new Set([table])
    const a = await load()
    await expect(a.requireSupervisorOrAdmin()).resolves.toMatchObject({ readFailed: true, detachmentIds: [] })
  })
  it('a supervisor with no employee row (reads OK) is a genuine empty scope, NOT readFailed', async () => {
    roles = ['supervisor']
    const a = await load()
    expect((await a.requireSupervisorOrAdmin()).readFailed).toBeFalsy()
  })
  it('a healthy supervisor read is NOT readFailed', async () => {
    roles = ['supervisor']
    employeeRows = [{ id: 'e1', user_id: 'u1' }]
    const a = await load()
    expect((await a.requireSupervisorOrAdmin()).readFailed).toBeFalsy()
  })
})
