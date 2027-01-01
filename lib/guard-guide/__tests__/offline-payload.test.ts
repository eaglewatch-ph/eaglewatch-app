// The offline payload builder over query stubs, with the REAL getAdminAccess / getMyProfileRead / employeeForUser.
// Failures caught: an authorization read that got no answer turning into a deny (wipes a good saved copy) or into a
// narrower/emptier payload (replaces a complete one); supervisor sections reaching a guard; a request input choosing the audience;
// the audience and the profile coming from different employee rows.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))

type Res = Record<string, unknown>
const db = vi.hoisted(() => ({
  claims: { sub: 'u1' } as { sub: string } | null,
  profile: {} as Res,
  restrictions: {} as Res,
  position: {} as Res,
  emp: {} as Res,
  where: {} as Res,
  site: {} as Res,
  sups: {} as Res,
  queries: 0,
}))
const loadGuardProfile = vi.hoisted(() => vi.fn())
const loadEmployeePii = vi.hoisted(() => vi.fn())
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii }))

// The server's client, faked apart from the login's: the only one that answers the site phone.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table !== 'detachments') throw new Error(`unexpected server read of ${table}`)
      return { select: () => ({ eq: () => ({ maybeSingle: async () => db.site }) }) }
    },
  }),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getClaims: async () => ({ data: db.claims ? { claims: db.claims } : null, error: null }) },
    from: (table: string) => {
      db.queries += 1
      if (table === 'profiles') return { select: () => ({ eq: () => ({ maybeSingle: async () => db.profile }) }) }
      if (table === 'admin_section_restrictions') return { select: async () => db.restrictions }
      if (table === 'detachment_supervisors') return { select: () => ({ eq: () => ({ in: async () => db.sups }) }) }
      // employees: the one employee read selects 'user_id, id, position' (and may be ordered); the profile reads are by id
      return {
        select: (cols: string) => {
          // The login has no grant on the contact column.
          if (cols.includes('contact_number')) return { eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'permission denied' }, status: 403 }) }) }
          if (!cols.includes('position')) return { eq: () => ({ maybeSingle: async () => (cols.includes('shift') ? db.where : db.emp) }) }
          let ordered = false
          const chain: Record<string, unknown> = {
            or: () => chain,
            order: () => { ordered = true; return chain },
            then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
              const r = db.position as { data?: { id: string }[] }
              const out = ordered && Array.isArray(r.data) ? { ...r, data: [...r.data].sort((a, b) => (a.id < b.id ? -1 : 1)) } : r
              return Promise.resolve(out).then(res, rej)
            },
          }
          return chain
        },
      }
    },
  }),
}))
vi.mock('../profile', async (orig) => ({ ...(await orig<typeof import('../profile')>()), loadGuardProfile }))

const profileRow = (roles: string[], extra: Res = {}) => ({
  data: { id: 'u1', full_name: 'Test User', email: 'u1@example.test', roles, admin_classifications: [], manager_classifications: [], status: 'active', ...extra },
  error: null,
  status: 200,
})
const positionRow = (position: string) => ({ data: [{ user_id: 'u1', id: 'e1', position }], error: null, status: 200 })
const NO_RESPONSE = { data: null, error: null, status: 0 }
const ERR = { data: null, error: { message: 'x', code: '57014' }, status: 500 }

async function build() {
  const { buildGuideOfflinePayload } = await import('../offline-payload')
  return buildGuideOfflinePayload()
}

beforeEach(() => {
  vi.stubEnv('GUARD_GUIDE_ENABLED', 'true')
  db.claims = { sub: 'u1' }
  db.profile = profileRow(['guard'])
  db.restrictions = { data: [], error: null, status: 200 }
  db.position = positionRow('Security Guard')
  db.emp = { data: { full_name: 'Test Guard One', last_name: 'One', detachments: { name: 'Sample Site' } }, error: null, status: 200 }
  db.where = {
    data: { shift: 'DS', detachment_id: 'd1', detachments: { id: 'd1', name: 'Sample Site', address_1: null, address_2: null, city: null, latitude: null, longitude: null } },
    error: null,
    status: 200,
  }
  db.site = { data: { contact_number: '0280000000' }, error: null, status: 200 }
  db.sups = {
    data: [{ position: 'Detachment Commander', employees: { id: 's1', full_name: 'SO Sample', status: 'active', is_placeholder: false } }],
    error: null,
    status: 200,
  }
  loadEmployeePii.mockReset().mockImplementation(async (ids: string[]) =>
    new Map(ids.map((id) => [id, id === 's1' ? { contact_number: '09001234569' } : { contact_number: '09001234568', gender: 'female' }])),
  )
  db.queries = 0
  loadGuardProfile.mockReset().mockResolvedValue({ fullName: 'Test Guard One' })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('buildGuideOfflinePayload: allowed', () => {
  it('a guard gets the guard audience, no supervisor section, and viewer.supervisorPosition false', async () => {
    const r = await build()
    expect(r.kind).toBe('allowed')
    if (r.kind !== 'allowed') return
    expect(r.payload).toMatchObject({ schema: 1, userId: 'u1', audience: 'guard', viewer: { roles: ['guard'], supervisorPosition: false } })
    expect(r.payload.sections.length).toBeGreaterThan(0)
    expect(r.payload.sections.some((s) => s.id.startsWith('sup-') || s.audience === 'supervisor')).toBe(false)
    expect(r.payload.profile).toEqual({ fullName: 'Test Guard One' })
  })

  it('a guard-role SIC (supervisor position) gets the supervisor audience', async () => {
    db.position = positionRow('Supervisor Reliever')
    const r = await build()
    expect(r.kind === 'allowed' && r.payload.audience).toBe('supervisor')
    expect(r.kind === 'allowed' && r.payload.viewer.supervisorPosition).toBe(true)
  })

  it.each([
    ['supervisor', profileRow(['guard', 'supervisor'])],
    ['SA', profileRow(['sa'])],
    ['an admin who may view the section', profileRow(['admin'], { admin_classifications: ['operations'] })],
  ])('%s gets the supervisor audience', async (_label, profile) => {
    db.profile = profile
    const r = await build()
    expect(r.kind === 'allowed' && r.payload.audience).toBe('supervisor')
  })

  it('the directory holds exactly the contacts the returned sections use (a guard never carries a contact only supervisor sections use)', async () => {
    const guard = await build()
    db.profile = profileRow(['guard', 'supervisor'])
    const sup = await build()
    if (guard.kind !== 'allowed' || sup.kind !== 'allowed') throw new Error('expected allowed')
    const usedIds = (p: typeof guard.payload) =>
      new Set(
        p.sections.flatMap((x) =>
          x.blocks.flatMap((blk) => (blk.type === 'contacts' ? [...blk.ids] : blk.type === 'template' ? blk.template.sendTo.map(String) : [])),
        ),
      )
    const guardIds = guard.payload.directory.map((c) => c.id)
    expect(new Set(guardIds)).toEqual(new Set([...usedIds(guard.payload)].filter((id) => id !== 'supervisor' && id !== 'sic')))
    // the supervisor payload's directory is built the same way from ITS sections (never the whole bundled directory)
    expect(new Set(sup.payload.directory.map((c) => c.id))).toEqual(new Set([...usedIds(sup.payload)].filter((id) => id !== 'supervisor' && id !== 'sic')))
  })

  it('a phone-only change in a contact changes the ETag so the copy renews (a re-read without a change does not)', async () => {
    vi.resetModules()
    const first = await (await import('../offline-payload')).buildGuideOfflinePayload()
    const again = await (await import('../offline-payload')).buildGuideOfflinePayload()
    if (first.kind !== 'allowed' || again.kind !== 'allowed') throw new Error('expected allowed')
    const dept = first.payload.directory.find((c) => c.group === 'department')!
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES', JSON.stringify({ [dept.id]: [{ display: '0900 111 2222', e164: '+639001112222' }] }))
    const mod = await import('../offline-payload')
    const changed = await mod.buildGuideOfflinePayload()
    if (changed.kind !== 'allowed') throw new Error('expected allowed')
    expect(changed.payload.directory.find((c) => c.id === dept.id)?.phones[0].e164).toBe('+639001112222')
    const etag = (p: unknown) => mod.guideEtag(JSON.stringify(p))
    expect(etag(again.payload)).toBe(etag(first.payload))
    expect(etag(changed.payload)).not.toBe(etag(first.payload))
  })
})

describe('buildGuideOfflinePayload: denied', () => {
  it.each([
    ['guard', profileRow(['guard'])],
    ['supervisor', profileRow(['guard', 'supervisor'])],
    ['SA', profileRow(['sa'])],
    ['admin', profileRow(['admin'], { admin_classifications: ['operations'] })],
  ])('the switch off denies a %s and makes no query at all (CC1: nothing saved, admin tier included)', async (_label, profile) => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', 'false')
    db.profile = profile
    expect((await build()).kind).toBe('denied')
    expect(db.queries).toBe(0)
  })

  it('an admin restricted from reports-guard is denied', async () => {
    db.profile = profileRow(['admin'], { admin_classifications: ['operations'] })
    db.restrictions = { data: [{ classification: 'operations', section_key: 'reports-guard', restricted_action: 'read' }], error: null, status: 200 }
    expect((await build()).kind).toBe('denied')
  })

  it('an inactive profile and a role with no guide access are denied', async () => {
    db.profile = profileRow(['guard'], { status: 'inactive' })
    expect((await build()).kind).toBe('denied')
    db.profile = profileRow(['client'])
    expect((await build()).kind).toBe('denied')
  })

  it('a genuinely missing profile row (406, no error) is denied, not unknown', async () => {
    db.profile = { data: null, error: null, status: 406 }
    expect((await build()).kind).toBe('denied')
  })
})

describe('buildGuideOfflinePayload: unauthenticated and unknown', () => {
  it('no signed-in user is unauthenticated', async () => {
    db.claims = null
    expect((await build()).kind).toBe('unauthenticated')
  })

  it.each([
    ['profile read error', () => { db.profile = ERR }],
    ['profile read with no response (status 0)', () => { db.profile = NO_RESPONSE }],
    ['restrictions read error (classified admin)', () => { db.profile = profileRow(['admin'], { admin_classifications: ['operations'] }); db.restrictions = ERR }],
    ['restrictions read with no response (classified admin)', () => { db.profile = profileRow(['admin'], { admin_classifications: ['operations'] }); db.restrictions = NO_RESPONSE }],
    ['position read error (guard-role viewer)', () => { db.position = ERR }],
    ['position read with no response (guard-role viewer)', () => { db.position = NO_RESPONSE }],
    ['employee read error (supervisor-role viewer: the same read feeds the profile)', () => { db.profile = profileRow(['guard', 'supervisor']); db.position = ERR }],
    ['employee read with no response (supervisor-role viewer)', () => { db.profile = profileRow(['guard', 'supervisor']); db.position = NO_RESPONSE }],
  ])('%s is unknown, never allowed or denied (a deny would wipe the saved copy)', async (_label, arrange) => {
    arrange()
    expect((await build()).kind).toBe('unknown')
  })

  it('a throw anywhere is unknown', async () => {
    loadGuardProfile.mockRejectedValue(new Error('boom'))
    expect((await build()).kind).toBe('unknown')
  })
})

describe('buildGuideOfflinePayload: one employee row', () => {
  it('two primary rows for one login: the audience and the profile come from the SAME row, the lowest id (never a supervisor audience on a guard row\'s profile)', async () => {
    db.position = {
      data: [{ user_id: 'u1', id: 'e2', position: 'Supervisor Reliever' }, { user_id: 'u1', id: 'e1', position: 'Security Guard' }],
      error: null,
      status: 200,
    }
    const r = await build()
    expect(r.kind === 'allowed' && r.payload.audience).toBe('guard')
    expect(r.kind === 'allowed' && r.payload.viewer.supervisorPosition).toBe(false)
    expect(loadGuardProfile).toHaveBeenCalledWith(expect.anything(), 'e1', { strict: true })
  })
})

// The REAL loadGuardProfile and getGuardWhereToReport over the query stubs (only the service-role PII reader is a stub).
describe('buildGuideOfflinePayload: a failed profile sub-read keeps the saved copy', () => {
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('../profile')>('../profile')
    loadGuardProfile.mockImplementation((...a: Parameters<typeof actual.loadGuardProfile>) => actual.loadGuardProfile(...a))
  })

  it('a complete profile is allowed, with the supervisor contact', async () => {
    const r = await build()
    expect(r.kind === 'allowed' && r.payload.profile.supervisor).toEqual({ name: 'SO Sample', e164: '+639001234569' })
  })

  it('a genuinely absent supervisor phone (a successful empty answer) is still allowed', async () => {
    loadEmployeePii.mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, id === 's1' ? {} : { contact_number: '09001234568', gender: 'female' }])))
    const r = await build()
    expect(r.kind).toBe('allowed')
    expect(r.kind === 'allowed' && r.payload.profile.supervisor).toBeUndefined()
  })

  it.each([
    ['the supervisor phone lookup rejects', () => loadEmployeePii.mockImplementation(async (ids: string[]) => { if (ids[0] === 's1') throw new Error('down'); return new Map([[ids[0], {}]]) })],
    ['the viewer\'s own contact lookup rejects', () => loadEmployeePii.mockImplementation(async (ids: string[]) => { if (ids[0] !== 's1') throw new Error('down'); return new Map([[ids[0], {}]]) })],
    ['the where-to-report employee read errors', () => { db.where = ERR }],
    ['the where-to-report supervisors read errors', () => { db.sups = ERR }],
    ['the profile employee read errors', () => { db.emp = ERR }],
  ])('%s: unknown (never a thinner 200 that drops the saved contact)', async (_label, arrange) => {
    arrange()
    expect((await build()).kind).toBe('unknown')
  })
})
