import { describe, it, expect, vi, beforeEach } from 'vitest'

const m = vi.hoisted(() => ({
  profile: { roles: ['supervisor'] } as { roles: string[] } | null,
  scope: { error: null, user: { id: 'u1' }, isAdmin: false } as { error: string | null; user: { id: string } | null; isAdmin: boolean },
  allowed: ['d1', 'd2'] as string[] | null,
  tables: {} as Record<string, unknown[]>,
  calls: [] as Array<{ table: string; method: string; args: unknown[] }>,
}))

vi.mock('@/lib/auth', () => ({ getMyActiveRoles: async () => m.profile?.roles ?? [] }))
vi.mock('@/lib/dtr-scope', () => ({
  requireSAScope: async () => ({ ...m.scope, supabase: makeClient() }),
  getAccessibleDetachmentIds: vi.fn(async () => m.allowed),
}))

function makeClient() {
  return {
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const method of ['select', 'ilike', 'or', 'in', 'not', 'neq', 'order', 'limit', 'eq']) {
        q[method] = (...args: unknown[]) => { m.calls.push({ table, method, args }); return q }
      }
      q.then = (res: (v: unknown) => unknown) => res({ data: m.tables[table] ?? [], error: null })
      return q
    },
  }
}

import { getAccessibleDetachmentIds } from '@/lib/dtr-scope'
import { portalScopeHref } from '@/components/nav/portal-nav-config'
import { searchPortalEntities } from '../portal-search'
import { MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'
import { personHref, siteHref, saSiteHref } from '../portal-hrefs'

const calls = (table: string, method: string) => m.calls.filter((c) => c.table === table && c.method === method)

beforeEach(() => {
  m.profile = { roles: ['supervisor'] }
  m.scope = { error: null, user: { id: 'u1' }, isAdmin: false }
  m.allowed = ['d1', 'd2']
  m.calls = []
  m.tables = {
    employees: [{ id: 'e1', full_name: 'Dela Cruz, Juan', position: 'SG', guard_code: '1234', detachments: { name: 'Ayala Store' } }],
    detachments: [{ id: 'd1', name: 'Ayala Store', city: 'Makati', status: 'operational', clients: { name: MCDO_CLIENT_NAME } }],
    clients: [],
  }
  vi.mocked(getAccessibleDetachmentIds).mockClear()
})

describe('searchPortalEntities — gate', () => {
  it('an unauthenticated / guard caller (requireSAScope errors) gets nothing and no query runs', async () => {
    m.scope = { error: 'Not authorised', user: null, isAdmin: false }
    const r = await searchPortalEntities('juan')
    expect(r.people).toEqual([])
    expect(r.sites).toEqual([])
    expect(m.calls).toEqual([])
    expect(getAccessibleDetachmentIds).not.toHaveBeenCalled()
  })

  it('an admin gets nothing (the admin palette has its own search) and no query runs', async () => {
    m.scope = { error: null, user: { id: 'u1' }, isAdmin: true }
    const r = await searchPortalEntities('juan')
    expect(r).toMatchObject({ people: [], sites: [] })
    expect(m.calls).toEqual([])
  })

  it('an empty allowed list short-circuits with no query', async () => {
    m.allowed = []
    const r = await searchPortalEntities('juan')
    expect(r).toMatchObject({ people: [], sites: [] })
    expect(m.calls).toEqual([])
  })

  it('a null allowed list (unscoped) is treated as nothing, never as everything', async () => {
    m.allowed = null
    const r = await searchPortalEntities('juan')
    expect(r).toMatchObject({ people: [], sites: [] })
    expect(m.calls).toEqual([])
  })

  it('a query under two characters runs nothing', async () => {
    const r = await searchPortalEntities(' j ')
    expect(r).toMatchObject({ people: [], sites: [] })
    expect(m.calls).toEqual([])
  })

  it('resolves the scope for the session user as a non-admin', async () => {
    await searchPortalEntities('juan')
    expect(getAccessibleDetachmentIds).toHaveBeenCalledWith(expect.anything(), 'u1', false)
  })
})

describe('searchPortalEntities — scoping', () => {
  it('every employees query and every detachments query is filtered to the allowed ids', async () => {
    await searchPortalEntities('juan')
    const empIn = calls('employees', 'in')
    expect(empIn.length).toBeGreaterThan(0)
    for (const c of empIn) expect(c.args).toEqual(['detachment_id', ['d1', 'd2']])
    const detIn = calls('detachments', 'in').filter((c) => c.args[0] === 'id')
    expect(detIn.length).toBeGreaterThan(0)
    for (const c of detIn) expect(c.args).toEqual(['id', ['d1', 'd2']])
  })

  it('the client-name route is intersected with the allowed ids too', async () => {
    m.tables.clients = [{ id: 'c1' }]
    await searchPortalEntities('mcdo')
    const withClient = calls('detachments', 'in').filter((c) => c.args[0] === 'client_id')
    expect(withClient).toHaveLength(1)
    expect(withClient[0].args[1]).toEqual(['c1'])
    expect(calls('detachments', 'in').filter((c) => c.args[0] === 'id')).toHaveLength(2)
  })

  it('caps the scope list defensively', async () => {
    m.allowed = Array.from({ length: 250 }, (_, i) => `d${i}`)
    await searchPortalEntities('juan')
    expect((calls('employees', 'in')[0].args[1] as string[]).length).toBe(100)
  })

  it('hides training-only and inactive employees, and terminated sites', async () => {
    await searchPortalEntities('juan')
    const notArgs = calls('employees', 'not').map((c) => c.args[2] as string)
    expect(notArgs.some((a) => a.includes('office_staff'))).toBe(true)
    expect(notArgs.some((a) => a.includes('dismissed'))).toBe(true)
    expect(calls('detachments', 'neq')[0].args).toEqual(['status', 'terminated'])
  })

  it('tokenizes and folds accents on the name path', async () => {
    await searchPortalEntities('Peña Halimbawa')
    expect(calls('employees', 'ilike').map((c) => c.args)).toEqual(
      expect.arrayContaining([['full_name_unaccent', '%Pena%'], ['full_name_unaccent', '%Halimbawa%']]),
    )
  })
})

describe('searchPortalEntities — shape and hrefs', () => {
  it('supervisor: guard page + roster scoped to the site, hits carry label and meta', async () => {
    const r = await searchPortalEntities('juan')
    expect(r.portal).toBe('supervisor')
    expect(r.people).toEqual([
      { id: 'e1', label: 'Dela Cruz, Juan', meta: '1234 · Ayala Store', href: '/dashboard/supervisors-portal/guards/e1' },
    ])
    expect(r.sites).toEqual([
      { id: 'd1', label: 'Ayala Store', meta: `${MCDO_CLIENT_NAME} · Makati`, href: '/dashboard/supervisors-portal/roster?det=d1' },
    ])
  })

  it('sa: UIR guard history for people; site href comes from saSiteHref', async () => {
    m.profile = { roles: ['sa'] }
    const r = await searchPortalEntities('juan')
    expect(r.portal).toBe('sa')
    expect(r.people[0].href).toBe('/dashboard/reports/securityassistant/uir/guards/e1/history')
    expect(r.sites[0].href).toBe(saSiteHref({ name: 'Ayala Store', clientName: MCDO_CLIENT_NAME }))
    expect(r.sites[0].href).toBe('/dashboard/reports/securityassistant/mcdonalds/stores?q=Ayala+Store')
  })

  it('SA wins: a real SA (guard + supervisor + sa, as computeRolesForEmployeeType gives) gets SA site and person hrefs', async () => {
    m.profile = { roles: ['guard', 'supervisor', 'sa'] }
    const r = await searchPortalEntities('juan')
    expect(r.portal).toBe('sa')
    expect(r.people[0].href).toBe('/dashboard/reports/securityassistant/uir/guards/e1/history')
    expect(r.sites[0].href).toBe('/dashboard/reports/securityassistant/mcdonalds/stores?q=Ayala+Store')
  })

  it('a plain guard + supervisor profile (no sa) gets the roster / supervisors-portal hrefs', async () => {
    m.profile = { roles: ['guard', 'supervisor'] }
    const r = await searchPortalEntities('juan')
    expect(r.portal).toBe('supervisor')
    expect(r.people[0].href).toBe('/dashboard/supervisors-portal/guards/e1')
    expect(r.sites[0].href).toBe('/dashboard/supervisors-portal/roster?det=d1')
  })

  it('dedupes a person matched by both name and code, and honours the limit', async () => {
    m.tables.employees = Array.from({ length: 4 }, (_, i) => ({ id: `e${i}`, full_name: `P${i}`, guard_code: null, detachments: null }))
    // the mock hands the same rows to the name and code paths, so a missing dedupe repeats ids
    const r = await searchPortalEntities('pp', { limit: 6 })
    expect(r.people.map((p) => p.id)).toEqual(['e0', 'e1', 'e2', 'e3'])
    expect((await searchPortalEntities('pp', { limit: 2 })).people).toHaveLength(2)
  })
})

describe('portal hrefs', () => {
  it('the supervisor site href equals portalScopeHref (so the replica cannot drift)', () => {
    expect(siteHref('supervisor', { id: 'd9', name: 'X', clientName: null })).toBe(
      portalScopeHref('/dashboard/supervisors-portal/roster', {}, { det: 'd9' }),
    )
  })
  it('SA site landing per client: McDonalds -> Stores list pre-filtered, Planet Sports -> its sound-off, others -> SA sound-off', () => {
    expect(saSiteHref({ name: 'McDo Ayala & Co #5', clientName: MCDO_CLIENT_NAME })).toBe(
      '/dashboard/reports/securityassistant/mcdonalds/stores?q=McDo+Ayala+%26+Co+%235',
    )
    expect(saSiteHref({ name: 'PS Glorietta', clientName: 'Planet Sports' })).toBe(
      '/dashboard/reports/securityassistant/planet-sports/soundoff',
    )
    expect(saSiteHref({ name: 'Some Bank', clientName: 'Metrobank' })).toBe('/dashboard/reports/securityassistant/soundoff')
    expect(saSiteHref({ name: 'Orphan', clientName: null })).toBe('/dashboard/reports/securityassistant/soundoff')
  })
  it('the client is decided by clients.name, not by the site\'s own name', () => {
    expect(saSiteHref({ name: 'McDonalds Fake', clientName: 'Other' })).toBe('/dashboard/reports/securityassistant/soundoff')
    expect(saSiteHref({ name: 'Planet Sports Fake', clientName: null })).toBe('/dashboard/reports/securityassistant/soundoff')
  })
  it('person hrefs per portal', () => {
    expect(personHref('supervisor', 'x')).toBe('/dashboard/supervisors-portal/guards/x')
    expect(personHref('sa', 'x')).toBe('/dashboard/reports/securityassistant/uir/guards/x/history')
  })
})
