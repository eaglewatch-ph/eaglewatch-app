// GET /api/nav/count — the in-place refresh read of <LiveCountBadge>. Gate first (JSON 403, never a redirect),
// then key validation (400), then the STRICT readers: a database error is a 500, never `{ count: 0 }`.
// The supabase clients are mocked at the bottom layer so the real strict readers run.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getAdminAccess = vi.hoisted(() => vi.fn())
// Everything but getAdminAccess is real: the per-section refusals below are the gate under test.
vi.mock('@/lib/admin-rbac/access', async () => ({
  ...(await vi.importActual<typeof import('@/lib/admin-rbac/access')>('@/lib/admin-rbac/access')),
  getAdminAccess,
}))

type Result = { count?: number | null; data?: unknown; error?: unknown }
const db = vi.hoisted(() => ({
  // what the head-count queries on the cookie client resolve to
  headCount: { count: 4, error: null } as { count: number | null; error: unknown },
  navCounts: { data: { pending_movements: 3, pending_requests: 1, open_deviations: 2 }, error: null } as { data: unknown; error: unknown },
  // what the service-role pending_users_count() RPC resolves to
  pendingUsers: { data: 7, error: null } as { data: unknown; error: unknown },
  throwOnClient: false,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    if (db.throwOnClient) throw new Error('client unavailable')
    const q: Record<string, unknown> = {}
    // chainable, awaitable query builder: select/in/is/eq/not all return itself; awaiting resolves to headCount
    for (const m of ['select', 'in', 'is', 'eq', 'not']) q[m] = () => q
    q.then = (resolve: (v: unknown) => unknown) => resolve(db.headCount)
    return {
      from: () => q,
      rpc: () => ({ single: async () => db.navCounts }),
    }
  },
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({ rpc: async () => db.pendingUsers }),
}))

// The 7th-day loader reads with the CALLER's session (RLS-scoped); its own tests cover the query, so here it is a stub.
const sevenDay = vi.hoisted(() => ({ load: vi.fn() }))
vi.mock('@/lib/seven-day/load', () => ({ loadSevenDayPendingCount: sevenDay.load }))

import { GET } from '../count/route'

const req = (query: string) => new Request(`https://app.example.test/api/nav/count${query}`)
// The ONE access snapshot the route gates on (getAdminAccess already gives a non-active profile roles [] / isAdmin false).
const SUPER = { userId: 'u1', roles: ['super_admin'], isActive: true, isAdmin: true, isSuperAdmin: true, isDepartmentManager: false, classifications: [], restrictions: new Set() }
const NON_ACTIVE = { userId: 'u1', roles: [], isActive: false, isAdmin: false, isSuperAdmin: false, isDepartmentManager: false, classifications: [], restrictions: new Set() }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  getAdminAccess.mockResolvedValue(SUPER)
  db.headCount = { count: 4, error: null }
  db.navCounts = { data: { pending_movements: 3, pending_requests: 1, open_deviations: 2 }, error: null }
  db.pendingUsers = { data: 7, error: null }
  db.throwOnClient = false
  sevenDay.load.mockResolvedValue({ ok: true, data: 5 })
})

describe('GET /api/nav/count', () => {
  it('answers 403 JSON (not a redirect) to a signed-out caller', async () => {
    getAdminAccess.mockResolvedValue(null)
    const res = await GET(req('?key=outGuards'))
    expect(res.status).toBe(403)
    expect(res.headers.get('content-type')).toMatch(/json/)
    expect(await res.json()).toEqual({ error: 'Forbidden.' })
  })

  it('answers 403 JSON to a signed-in non-admin, for every key', async () => {
    getAdminAccess.mockResolvedValue({ ...NON_ACTIVE, roles: ['guard'], isActive: true })
    for (const key of ['pendingMovements', 'outGuards', 'openNcTags', 'newWebsiteLeads', 'pendingUsers']) {
      const res = await GET(req(`?key=${key}`))
      expect(res.status).toBe(403)
    }
  })

  it("answers 403 JSON to an admin whose profile is no longer active (the snapshot reads as non-admin), for every key", async () => {
    getAdminAccess.mockResolvedValue(NON_ACTIVE)
    for (const key of ["pendingMovements", "outGuards", "openNcTags", "newWebsiteLeads", "pendingUsers"]) {
      const res = await GET(req(`?key=${key}`))
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: "Forbidden." })
    }
  })

  // A restricted admin: classified Deployment, with the given sections denied (key = classification:section:action).
  const deniedSections = (...sections: string[]) => ({
    userId: 'u1', roles: ['admin'], isActive: true, isSuperAdmin: false, isDepartmentManager: false, isAdmin: true, classifications: ['deployment'],
    restrictions: new Set(sections.map((s) => `deployment:${s}:all`)),
  })

  it('answers 403 for the Deployment-backed keys to an admin denied the Deployment section, but still serves other keys', async () => {
    getAdminAccess.mockResolvedValue(deniedSections('deployment'))
    for (const key of ['pendingMovements', 'outGuards', 'outGuardsNeedAction']) {
      const res = await GET(req(`?key=${key}`))
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'Forbidden.' })
    }
    expect((await GET(req('?key=openNcTags'))).status).toBe(200)
  })

  // #2637: the same section rule for every other live key, from the sidebar's own link visibility.
  it('answers 403 for each non-Deployment live key to an admin denied the section its nav link is under, 200 when allowed', async () => {
    const cases: Array<[string, string]> = [['openNcTags', 'human-resources'], ['newWebsiteLeads', 'website-leads']]
    for (const [key, section] of cases) {
      getAdminAccess.mockResolvedValue(deniedSections(section))
      const denied = await GET(req(`?key=${key}`))
      expect(denied.status).toBe(403)
      expect(await denied.json()).toEqual({ error: 'Forbidden.' })
      getAdminAccess.mockResolvedValue(deniedSections('deployment'))
      expect((await GET(req(`?key=${key}`))).status).toBe(200)
    }
  })

  it('authorizes on ONE access snapshot per request: the roles, the admin gate and the section gate come from the same read', async () => {
    expect((await GET(req('?key=pendingUsers'))).status).toBe(200)
    expect(getAdminAccess).toHaveBeenCalledTimes(1)
  })

  it('answers 400 for a missing, unknown or inherited key', async () => {
    for (const q of ['', '?key=', '?key=nope', '?key=constructor', '?key=toString']) {
      const res = await GET(req(q))
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'Bad request.' })
    }
  })

  it('returns the count for an admin, with Cache-Control: no-store', async () => {
    const res = await GET(req('?key=outGuards'))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ count: 4 })
  })

  it('reads each key from its own source', async () => {
    expect(await (await GET(req('?key=pendingUsers'))).json()).toEqual({ count: 7 })
    expect(await (await GET(req('?key=pendingMovements'))).json()).toEqual({ count: 3 })
    expect(await (await GET(req('?key=openNcTags'))).json()).toEqual({ count: 4 })
    expect(await (await GET(req('?key=newWebsiteLeads'))).json()).toEqual({ count: 8 }) // inquiries + applications
  })

  it('treats a real zero as a 200 {count: 0}', async () => {
    db.headCount = { count: 0, error: null }
    const res = await GET(req('?key=outGuards'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ count: 0 })
  })

  describe('a database error is a 500, never a 0', () => {
    it('outGuards: the head-count query errors', async () => {
      db.headCount = { count: null, error: { message: 'boom', code: '57014' } }
      const res = await GET(req('?key=outGuards'))
      expect(res.status).toBe(500)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(await res.json()).toEqual({ error: 'Count unavailable.' })
    })

    it('outGuards: the client itself throws', async () => {
      db.throwOnClient = true
      expect((await GET(req('?key=outGuards'))).status).toBe(500)
    })

    it('pendingUsers: the pending_users_count RPC errors', async () => {
      db.pendingUsers = { data: null, error: { message: 'permission denied', code: '42501' } }
      const res = await GET(req('?key=pendingUsers'))
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: 'Count unavailable.' })
    })

    it('pendingUsers: a non-number answer is not read as 0', async () => {
      db.pendingUsers = { data: null, error: null }
      expect((await GET(req('?key=pendingUsers'))).status).toBe(500)
    })

    it('the other keys fail the same way', async () => {
      db.headCount = { count: null, error: { message: 'boom' } }
      db.navCounts = { data: null, error: { message: 'boom' } }
      for (const key of ['pendingMovements', 'openNcTags', 'newWebsiteLeads']) {
        expect((await GET(req(`?key=${key}`))).status).toBe(500)
      }
    })

    it('logs with a constant message and the key under an allow-listed field', async () => {
      db.headCount = { count: null, error: { message: 'boom' } }
      await GET(req('?key=outGuards'))
      expect(console.error).toHaveBeenCalledWith('[nav-count] route read failed', expect.objectContaining({ kind: 'outGuards' }))
    })
  })

  it('keeps the tolerant SSR readers tolerant (same queries, no strict option)', async () => {
    const { countOutGuards } = await import('@/lib/nav/extra-counts')
    db.headCount = { count: null, error: { message: 'boom' } }
    expect(await countOutGuards()).toBe(0)
    await expect(countOutGuards({ strict: true })).rejects.toBeTruthy()
  })

  describe('key=sevenDayPending (the 7th-Day Duty tab badge, also read by SAs)', () => {
    const SA = { ...NON_ACTIVE, roles: ['sa'], isActive: true }

    // Catches: the badge staying dead for SAs because the route is admin-only, or serving a count from a service-role read.
    it('gives an active non-admin the count from the session loader (both clients, or the ?client= one)', async () => {
      getAdminAccess.mockResolvedValue(SA)
      const res = await GET(req('?key=sevenDayPending'))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ count: 5 })
      expect(sevenDay.load).toHaveBeenLastCalledWith(null)
      await GET(req('?key=sevenDayPending&client=planet-sports'))
      expect(sevenDay.load).toHaveBeenLastCalledWith('planet-sports')
    })

    // Catches: a deactivated or signed-out profile reading a count (the exception must not widen past an ACTIVE profile).
    it('answers 403 JSON to a signed-out or inactive caller, without reading anything', async () => {
      for (const access of [null, NON_ACTIVE]) {
        getAdminAccess.mockResolvedValue(access)
        const res = await GET(req('?key=sevenDayPending'))
        expect(res.status).toBe(403)
        expect(await res.json()).toEqual({ error: 'Forbidden.' })
      }
      expect(sevenDay.load).not.toHaveBeenCalled()
    })

    // Catches: an arbitrary ?client= value reaching the RPC.
    it('answers 400 for an unknown ?client=', async () => {
      getAdminAccess.mockResolvedValue(SA)
      const res = await GET(req('?key=sevenDayPending&client=other'))
      expect(res.status).toBe(400)
      expect(sevenDay.load).not.toHaveBeenCalled()
    })

    // Catches: a failed count read showing as "nothing to do" (a confident 0) and hiding the badge.
    it('answers 500, never a 0, when the loader fails', async () => {
      getAdminAccess.mockResolvedValue(SA)
      sevenDay.load.mockResolvedValue({ error: "Couldn't load the 7th-day duty count — reload and try again." })
      const res = await GET(req('?key=sevenDayPending'))
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: 'Count unavailable.' })
    })

    it('still answers an admin, and a real 0 is a 200 {count: 0}', async () => {
      sevenDay.load.mockResolvedValue({ ok: true, data: 0 })
      const res = await GET(req('?key=sevenDayPending'))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ count: 0 })
    })
  })
})
