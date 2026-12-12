// requireSaOrAdmin carries the head SA's stores + detachments (Task 6) and resolves the SA
// employee alias-aware (linked_user_ids). requireSaOrAdmin is React cache()'d, so each case
// resets modules and imports fresh.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const createClient = vi.hoisted(() => vi.fn())
const getHeadClientIds = vi.hoisted(() => vi.fn())
const loadHeadStores = vi.hoisted(() => vi.fn())
const loadHeadDetachmentIds = vi.hoisted(() => vi.fn())

vi.mock('server-only', () => ({}))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/sa-scope/head', () => ({ getHeadClientIds, loadHeadStores, loadHeadDetachmentIds }))

type Emp = { id: string; user_id: string | null; linked_user_ids: string[] }
type World = {
  employees: Emp[]
  assignments: Array<{ sa_id: string; stores: Record<string, unknown> }>
  supervisors: Array<{ employee_id: string; detachment_id: string; position: string }>
}
let world: World
let orFilters: string[]
let roles: string[]

// Evaluates aliasMatchOr's PostgREST string ("user_id.eq.U,linked_user_ids.cs.{U}") against the fixture.
function matchesAlias(e: Emp, filter: string): boolean {
  const uid = /user_id\.eq\.([^,]+)/.exec(filter)?.[1]
  return !!uid && (e.user_id === uid || e.linked_user_ids.includes(uid))
}

function client() {
  return {
    auth: { getClaims: async () => ({ data: { claims: { sub: 'u1', email: 'sa@x.ph' } } }) },
    from: (table: string) => {
      const f: { or?: string; eq: Record<string, unknown> } = { eq: {} }
      const c: Record<string, unknown> = {}
      c.select = () => c
      c.order = () => c
      c.or = (s: string) => { f.or = s; orFilters.push(s); return c }
      c.eq = (k: string, v: unknown) => { f.eq[k] = v; return c }
      const rows = (): unknown[] => {
        if (table === 'profiles') return [{ id: 'u1', full_name: 'SA', email: 'sa@x.ph', roles, status: 'active', admin_classifications: [], manager_classifications: [] }]
        if (table === 'employees') {
          return world.employees.filter((e) => {
            if (f.or && !matchesAlias(e, f.or)) return false
            // a bare .eq('user_id', X) is the pre-fix lookup: primary login only
            if ('user_id' in f.eq && e.user_id !== f.eq.user_id) return false
            return true
          })
        }
        if (table === 'sa_store_assignments') return world.assignments.filter((a) => a.sa_id === f.eq.sa_id)
        if (table === 'detachment_supervisors')
          return world.supervisors.filter((s) => s.employee_id === f.eq.employee_id && s.position === f.eq.position)
        return []
      }
      c.maybeSingle = async () => ({ data: rows()[0] ?? null, error: null })
      c.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(res)
      return c
    },
  }
}

const ownStoreRow = {
  id: 'own-s', name: 'Own Store', detachment_id: 'own-d',
  clients: { id: 'mcd', name: "McDonald's" }, detachments: null,
}
const PS_STORE = { id: 'ps-s-nodet', name: 'PS Mall', clientId: 'ps', clientName: 'Planet Sports', detachmentId: null }

async function load() {
  vi.resetModules()
  return import('@/lib/auth')
}

beforeEach(() => {
  orFilters = []
  roles = ['sa']
  createClient.mockReset().mockImplementation(async () => client())
  getHeadClientIds.mockReset().mockResolvedValue([])
  loadHeadStores.mockReset().mockResolvedValue([])
  loadHeadDetachmentIds.mockReset().mockResolvedValue([])
  world = {
    employees: [{ id: 'e1', user_id: 'u1', linked_user_ids: [] }],
    assignments: [{ sa_id: 'e1', stores: ownStoreRow }],
    supervisors: [{ employee_id: 'e1', detachment_id: 'own-d2', position: 'Security Assistant' }],
  }
})

describe('requireSaOrAdmin — alias-aware SA lookup', () => {
  it('resolves employeeId for an SA signed in through a linked login (user_id null)', async () => {
    world.employees = [{ id: 'e1', user_id: null, linked_user_ids: ['u1'] }]
    const { requireSaOrAdmin } = await load()
    const a = await requireSaOrAdmin()
    expect(a.employeeId).toBe('e1')
    expect(a.storeIds).toEqual(['own-s'])
    expect(orFilters[0]).toContain('linked_user_ids.cs.{u1}')
  })
  it('no employee row: empty scope, headClientIds [] and empty own sets', async () => {
    world.employees = []
    const { requireSaOrAdmin } = await load()
    const a = await requireSaOrAdmin()
    expect(a).toMatchObject({
      employeeId: null, storeIds: [], detachmentIds: [], stores: [],
      headClientIds: [], ownStoreIds: [], ownDetachmentIds: [],
    })
  })
})

describe('requireSaOrAdmin — head scope', () => {
  it('non-head SA: scope exactly as before, headClientIds [] and own == full', async () => {
    const { requireSaOrAdmin } = await load()
    const a = await requireSaOrAdmin()
    expect(a.headClientIds).toEqual([])
    expect(a.storeIds).toEqual(['own-s'])
    expect([...a.detachmentIds].sort()).toEqual(['own-d', 'own-d2'])
    expect(a.ownStoreIds).toEqual(['own-s'])
    expect([...a.ownDetachmentIds].sort()).toEqual(['own-d', 'own-d2'])
    expect(loadHeadStores).not.toHaveBeenCalled()
    expect(loadHeadDetachmentIds).not.toHaveBeenCalled()
  })

  it('head of ps with zero own assignments: sees a NULL-detachment PS store + a PS detachment, UIR access true', async () => {
    world.assignments = []
    world.supervisors = []
    getHeadClientIds.mockResolvedValue(['ps'])
    loadHeadStores.mockResolvedValue([PS_STORE])
    loadHeadDetachmentIds.mockResolvedValue(['ps-d1'])
    const { requireSaOrAdmin, assertSaUirAccess } = await load()
    const a = await requireSaOrAdmin()
    expect(a.headClientIds).toEqual(['ps'])
    expect(a.storeIds).toContain('ps-s-nodet')
    expect(a.detachmentIds).toContain('ps-d1')
    expect(a.stores.map((s) => s.id)).toEqual(['ps-s-nodet'])
    expect(a.ownStoreIds).toEqual([])
    expect(a.ownDetachmentIds).toEqual([])
    expect(assertSaUirAccess(a, 'ps-s-nodet', null)).toBe(true)
    expect(assertSaUirAccess(a, null, 'ps-d1')).toBe(true)
    expect(assertSaUirAccess(a, 'other-store', 'other-det')).toBe(false)
  })

  it('head union keeps own ids in own* and does not double-count a shared store', async () => {
    getHeadClientIds.mockResolvedValue(['mcd'])
    loadHeadStores.mockResolvedValue([
      { id: 'own-s', name: 'Own Store', clientId: 'mcd', clientName: "McDonald's", detachmentId: 'own-d' },
      { id: 'peer-s', name: 'Aaa Peer', clientId: 'mcd', clientName: "McDonald's", detachmentId: 'peer-d' },
    ])
    loadHeadDetachmentIds.mockResolvedValue(['own-d', 'peer-d'])
    const { requireSaOrAdmin } = await load()
    const a = await requireSaOrAdmin()
    expect(a.storeIds.sort()).toEqual(['own-s', 'peer-s'])
    expect(a.stores.map((s) => s.name)).toEqual(['Aaa Peer', 'Own Store'])
    expect([...a.detachmentIds].sort()).toEqual(['own-d', 'own-d2', 'peer-d'])
    expect(a.ownStoreIds).toEqual(['own-s'])
    expect([...a.ownDetachmentIds].sort()).toEqual(['own-d', 'own-d2'])
  })

  it('getHeadClientIds → [] (error path) leaves own scope only', async () => {
    getHeadClientIds.mockResolvedValue([])
    const { requireSaOrAdmin } = await load()
    const a = await requireSaOrAdmin()
    expect(a.headClientIds).toEqual([])
    expect(a.storeIds).toEqual(['own-s'])
    expect(loadHeadStores).not.toHaveBeenCalled()
  })

  it('admin: headClientIds / own sets are [] and the head readers are never called', async () => {
    roles = ['admin', 'super_admin']
    const { requireSaOrAdmin } = await load()
    const a = await requireSaOrAdmin()
    expect(a).toMatchObject({ isAdmin: true, headClientIds: [], ownStoreIds: [], ownDetachmentIds: [] })
    expect(getHeadClientIds).not.toHaveBeenCalled()
  })
})
