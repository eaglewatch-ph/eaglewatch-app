import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readdirSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// WHICH gate each export route uses — asserted per route, and asserted to be
// exhaustive over the routes that exist on disk.
//
// The gap this closes. lib/export-auth.ts holds the admin-tier gate —
// `requireAdminExportAccess()` (isAdminRole — the requireAdmin() page rule) on the
// employee roster export and the two remediation exports — and until 2026-10-06 another,
// `requireExportAccess()` (admin + supervisor + sa), shared by up to eight
// routes and since deleted with them. Nothing anywhere asserted which route used
// which, so the mapping was one careless edit away from failing in either
// direction with no test going red:
//
//   * narrowing a gate a role legitimately uses — which would silently strip
//     a department manager of the remediation export their own page links; or
//   * pointing the employees route at a broader gate — re-opening birth dates,
//     contact numbers and the home addresses of all 11,318 employees to every
//     supervisor and SA session.
//
// That gap is not hypothetical. The admin gate on the Sheets `employees`
// branch (the Google Sheets export, deleted 2026-10-06 — no page linked it)
// SHIPPED UNTESTED: its sibling test's `vi.mock` named only
// `requireExportAccess`, so the route's own import of `requireAdminExportAccess`
// was `undefined` and no assertion ever reached the branch.
//
// 🚨 "EIGHT ROUTES" WAS ALREADY WRONG when this file was written. The comment
// on `requireExportAccess` and the note in every review of it both said eight;
// `app/api/export/` holds TWELVE. The other four (ci-stats, critical-incident,
// uir, uir-stats) never used export-auth at all — they gate on
// `requireSaOrAdmin` / `requireSaSupervisorOrAdmin`, some with a classification
// check on top. Nobody was wrong on purpose; a hand-counted inventory just
// decays every time a route lands. They are pinned here too, and the last test
// makes the count self-maintaining.
//
// SECTION VIEW (owner decision 2026-11-12): the export-admin routes also pass the page's section key to
// the gate (asserted per route below) and the uir export narrows admins like its pages.
//
// The sibling file stays: employees-route-gate proves the gate runs BEFORE the
// RLS-bypassing client is constructed, and lib/__tests__/export-auth.test.ts proves which ROLES each helper admits.
// This file proves the wiring between them.

const { requireAdminExportAccess } = vi.hoisted(() => ({
  requireAdminExportAccess: vi.fn(),
}))
const { requireSaOrAdmin, requireSaSupervisorOrAdmin } = vi.hoisted(() => ({
  requireSaOrAdmin: vi.fn(),
  requireSaSupervisorOrAdmin: vi.fn(),
}))
const { createClient, createAdminClient, getAdminAccess, canViewSection } = vi.hoisted(() => ({
  createClient: vi.fn(),
  createAdminClient: vi.fn(),
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(() => true),
}))

vi.mock('@/lib/export-auth', () => ({ requireAdminExportAccess }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin, requireSaSupervisorOrAdmin }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess, canViewSection }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient, hasAdminClient: () => true }))

/**
 * A PostgREST query builder that answers every chained filter with itself and
 * resolves to an empty result set. The routes differ wildly in how they build
 * their queries (`fetchAllRows`, `Promise.all` of two builders, a bare
 * `.order()`), so one stub serving all of them is what lets a route that gets
 * PAST its gate return a real success response instead of a crash — which
 * would otherwise be indistinguishable from the refusal these tests look for.
 */
function queryStub(): any {
  const result = { data: [], error: null }
  const proxy: any = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === 'symbol') return undefined
      if (prop === 'then') return (res: any, rej: any) => Promise.resolve(result).then(res, rej)
      return () => proxy
    },
  })
  return proxy
}
const clientStub = () => ({ from: () => queryStub(), rpc: () => queryStub() })

type Family = 'export-admin' | 'sa-or-admin' | 'sa-supervisor-or-admin'

interface RouteSpec {
  family: Family
  load: () => Promise<any>
  /** export-admin routes: the section whose VIEW the page needs, passed to the gate (owner decision 2026-11-12). */
  section?: string
}

/**
 * Static importers rather than a computed `import(\`../${dir}/route\`)`: these
 * resolve at build time, so a RENAMED route fails loudly here. The
 * exhaustiveness test at the bottom is what keeps the list honest when a route
 * is ADDED.
 */
const ROUTES: Record<string, RouteSpec> = {
  'ci-stats':               { family: 'sa-supervisor-or-admin', load: () => import('../ci-stats/route') },
  'critical-incident':      { family: 'sa-or-admin', load: () => import('../critical-incident/route') },
  'detachment-remediation': { family: 'export-admin', section: 'clients', load: () => import('../detachment-remediation/route') },
  'employees':              { family: 'export-admin', section: 'human-resources', load: () => import('../employees/route') },
  'stores-remediation':     { family: 'export-admin', section: 'clients', load: () => import('../stores-remediation/route') },
  'uir':                    { family: 'sa-or-admin', load: () => import('../uir/route') },
  'uir-stats':              { family: 'sa-or-admin', load: () => import('../uir-stats/route') },
}

const GATE: Record<Family, ReturnType<typeof vi.fn>> = {
  'export-admin': requireAdminExportAccess,
  'sa-or-admin': requireSaOrAdmin,
  'sa-supervisor-or-admin': requireSaSupervisorOrAdmin,
}
const GATE_NAME: Record<Family, string> = {
  'export-admin': 'requireAdminExportAccess',
  'sa-or-admin': 'requireSaOrAdmin',
  'sa-supervisor-or-admin': 'requireSaSupervisorOrAdmin',
}

// The SA-gated routes read `request.nextUrl.searchParams`; the export-auth
// routes take no request at all.
const reqFor = (dir: string, qs = '') => ({ nextUrl: new URL(`http://localhost/api/export/${dir}${qs}`) }) as never
const FORBIDDEN = () => new Response('Forbidden', { status: 403 })
const SA_ACCESS = { userId: 'u1', roles: ['admin'], isAdmin: true, isSa: false, isSupervisor: false, employeeId: null, stores: [] }

beforeEach(() => {
  vi.clearAllMocks()
  canViewSection.mockReturnValue(true)
  createClient.mockResolvedValue(clientStub())
  createAdminClient.mockReturnValue(clientStub())
  getAdminAccess.mockResolvedValue({ isAdmin: true, isActive: true, roles: ['admin'] })
  requireSaOrAdmin.mockResolvedValue(SA_ACCESS)
  requireSaSupervisorOrAdmin.mockResolvedValue(SA_ACCESS)
})

describe('every export route is wired to the gate it is supposed to use', () => {
  for (const [dir, spec] of Object.entries(ROUTES)) {
    const gate = GATE[spec.family]
    const others = Object.entries(GATE).filter(([f]) => f !== spec.family).map(([, g]) => g)
    const usesExportAuth = spec.family.startsWith('export-')

    it(`${dir} is gated on ${GATE_NAME[spec.family]}`, async () => {
      // The export-auth helpers RETURN a Response on denial; the SA helpers
      // THROW, and their routes catch and answer 403. Either way a refused
      // caller must get 403 and no other gate may be consulted.
      if (usesExportAuth) gate.mockResolvedValue(FORBIDDEN())
      else gate.mockRejectedValue(new Error('Forbidden: role required'))
      for (const g of others) g.mockResolvedValue(usesExportAuth ? null : SA_ACCESS)

      const { GET } = await spec.load()
      const res = await GET(reqFor(dir))

      expect(res.status).toBe(403)
      expect(gate).toHaveBeenCalledTimes(1)
      // Not merely "the right gate ran" — no OTHER gate may be what decides.
      for (const g of others) expect(g).not.toHaveBeenCalled()
    })

    it(`${dir} does not answer 403 once ${GATE_NAME[spec.family]} admits`, async () => {
      // Positive control. Without it the assertion above is equally satisfied
      // by a route that refuses everybody, or by one that 403s for a reason
      // that has nothing to do with its gate.
      requireAdminExportAccess.mockResolvedValue(null)

      const { GET } = await spec.load()
      // A route whose body needs data this stub cannot fake may still throw —
      // what must not happen is the refusal.
      const res = await GET(reqFor(dir)).catch((e: unknown) => e)

      expect(gate).toHaveBeenCalledTimes(1)
      expect(res instanceof Response && res.status === 403).toBe(false)
      if (usesExportAuth) expect((res as Response).status).toBe(200)
    })

    if (spec.section) {
      it(`${dir} asks the gate for the ${spec.section} section view, the same as its page`, async () => {
        requireAdminExportAccess.mockResolvedValue(null)
        const { GET } = await spec.load()
        await GET(reqFor(dir)).catch(() => undefined)
        expect(requireAdminExportAccess).toHaveBeenCalledWith(spec.section)
      })
    }
  }

  describe('ci-stats classification check (on top of requireSaSupervisorOrAdmin)', () => {
    // The role gate admits; the section VIEW check then narrows ADMINS by classification — with the
    // one owner-approved exception (2026-10-07) that an admin holding the `sa` role passes on reports-sa.
    it('an sa + admin whose classification cannot view reports-sa is allowed', async () => {
      canViewSection.mockReturnValue(false)
      getAdminAccess.mockResolvedValue({ isAdmin: true, isActive: true, roles: ['admin', 'sa'] })
      const { GET } = await ROUTES['ci-stats'].load()
      const res = await GET(reqFor('ci-stats')).catch((e: unknown) => e)
      expect(res instanceof Response && res.status === 403).toBe(false)
      expect(requireSaSupervisorOrAdmin).toHaveBeenCalledTimes(1)
    })

    it('a plain admin whose classification cannot view reports-sa gets 403', async () => {
      canViewSection.mockReturnValue(false)
      getAdminAccess.mockResolvedValue({ isAdmin: true, isActive: true, roles: ['admin'] })
      const { GET } = await ROUTES['ci-stats'].load()
      const res = await GET(reqFor('ci-stats'))
      expect(res.status).toBe(403)
    })

    it('a non-admin (supervisor / SA) is never narrowed by classification', async () => {
      canViewSection.mockReturnValue(false)
      getAdminAccess.mockResolvedValue({ isAdmin: false, isActive: true, roles: ['supervisor'] })
      const { GET } = await ROUTES['ci-stats'].load()
      const res = await GET(reqFor('ci-stats')).catch((e: unknown) => e)
      expect(res instanceof Response && res.status === 403).toBe(false)
    })
  })

  describe('uir classification check (on top of requireSaOrAdmin)', () => {
    // The export serves the UIR queue (reports-sa, always an explicit ?ids= selection) and the Approved list
    // (reports-admin, the filter branch with no ?ids=). An ids selection passes for an admin who can open either
    // page; the filter branch only for one who can open reports-admin; non-admins are never narrowed.
    const only = (...keys: string[]) => canViewSection.mockImplementation(((_a: unknown, k: string) => keys.includes(k)) as never)
    const run = async (qs = '') => {
      const { GET } = await ROUTES['uir'].load()
      return GET(reqFor('uir', qs)).catch((e: unknown) => e)
    }

    it('an admin barred from both reports-sa and reports-admin gets 403', async () => {
      only()
      getAdminAccess.mockResolvedValue({ isAdmin: true, isActive: true, roles: ['admin'] })
      const res = await run()
      expect(res instanceof Response && res.status).toBe(403)
    })

    it('an admin barred from both gets 403 on the ?ids= selection too', async () => {
      only()
      getAdminAccess.mockResolvedValue({ isAdmin: true, isActive: true, roles: ['admin'] })
      const res = await run('?ids=a,b')
      expect(res instanceof Response && res.status).toBe(403)
    })

    it.each([['reports-sa'], ['reports-admin']])('an admin who can view %s may export an ?ids= selection', async (key) => {
      only(key)
      getAdminAccess.mockResolvedValue({ isAdmin: true, isActive: true, roles: ['admin'] })
      const res = await run('?ids=a,b')
      expect(res instanceof Response && res.status === 403).toBe(false)
    })

    it('an admin who can view only reports-sa is refused the no-ids Approved list (it needs reports-admin)', async () => {
      only('reports-sa')
      getAdminAccess.mockResolvedValue({ isAdmin: true, isActive: true, roles: ['admin'] })
      for (const qs of ['', '?from=2026-01-01&to=2026-01-31', '?ids=', '?ids=,']) {
        const res = await run(qs)
        expect(res instanceof Response && res.status).toBe(403)
      }
    })

    it('an admin who can view reports-admin may export the no-ids Approved list', async () => {
      only('reports-admin')
      getAdminAccess.mockResolvedValue({ isAdmin: true, isActive: true, roles: ['admin'] })
      const res = await run()
      expect(res instanceof Response && res.status === 403).toBe(false)
    })

    it('a non-admin (SA / supervisor) is never narrowed by classification', async () => {
      only()
      getAdminAccess.mockResolvedValue({ isAdmin: false, isActive: true, roles: ['sa'] })
      const res = await run()
      expect(res instanceof Response && res.status === 403).toBe(false)
    })
  })

  it('covers every route under app/api/export — a new one fails until it is listed', async () => {
    // The ratchet, and the reason this file found four routes the hand-written
    // "eight routes" inventory had never counted. Without it, the mapping above
    // only describes the routes somebody remembered, and the thirteenth export
    // route ships with whichever gate it was copy-pasted with, unasserted.
    const exportDir = fileURLToPath(new URL('..', import.meta.url))
    const onDisk = readdirSync(exportDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== '__tests__')
      .filter((d) => existsSync(join(exportDir, d.name, 'route.ts')))
      .map((d) => d.name)
      .sort()

    expect(onDisk).toEqual(Object.keys(ROUTES).sort())
  })
})
