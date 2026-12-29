import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const GUARD = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const SUPER = '33333333-3333-4333-8333-333333333333'

const state = {
  userId: null as string | null,
  claims: {} as Record<string, unknown>,
  profile: null as null | { roles: string[]; status: string },
  profileError: null as null | { message: string },
  signError: null as null | { status: number; statusCode: string; message: string },
  /** One entry per insert call; a missing entry = the insert succeeds. */
  insertAnswers: [] as { commit: boolean; error: { code: string; message: string } }[],
  rows: [] as Record<string, unknown>[],
  signed: [] as string[],
  serviceCalls: 0,
}
const cache = new Map<string, unknown>()

// The one behaviour of unstable_cache the route relies on: a resolved value is kept per key, a thrown one is not.
vi.mock('next/cache', () => ({
  unstable_cache: (fn: () => Promise<unknown>, key: string[]) => async () => {
    const id = key.join('|')
    if (!cache.has(id)) cache.set(id, await fn())
    return cache.get(id)
  },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getClaims: async () => ({ data: state.userId ? { claims: { sub: state.userId, ...state.claims } } : null, error: null }) },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({
      data: state.profileError || !state.profile ? null : { id: state.userId, ...state.profile }, error: state.profileError, status: 200,
    }) }) }) }),
  }),
}))
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => {
    state.serviceCalls++
    return {
      storage: { from: (bucket: string) => ({ createSignedUrl: async (key: string) => {
        if (state.signError) return { data: null, error: state.signError }
        state.signed.push(`${bucket}/${key}`)
        return { data: { signedUrl: `https://signed.example.test/${bucket}/${key}?n=${state.signed.length}` }, error: null }
      } }) },
      from: (table: string) => ({ insert: async (row: Record<string, unknown>) => {
        expect(table).toBe('media_access_log')
        const answer = state.insertAnswers.shift()
        const duplicate = state.rows.some((r) => r.request_id === row.request_id)
        if (duplicate) return { error: answer?.error ?? { code: '23505', message: 'duplicate key' } }
        if (!answer || answer.commit) state.rows.push(row)
        return { error: answer?.error ?? null }
      } }),
    }
  },
}))

import { GET } from '../route'

const open = (path: string, headers?: Record<string, string>) => GET(new NextRequest(`http://localhost${path}`, { headers }))
const own = `/media/photos/uir/${GUARD}/own.jpg`
const signIn = (userId: string, roles: string[], status = 'active') => {
  state.userId = userId
  state.profile = { roles, status }
}

beforeEach(() => {
  Object.assign(state, { userId: null, claims: {}, profile: null, profileError: null, signError: null, insertAnswers: [], rows: [], signed: [] })
  cache.clear()
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:54321')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-service-key')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('GET /media/<bucket>/<key>: who may open', () => {
  // Failure caught: a guard reads another person's file (or one in a folder with no owner), or loses their own.
  it('a guard opens their own file and nothing else, and the redirect is never storable', async () => {
    signIn(GUARD, ['guard'])
    const res = await open(own)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(`https://signed.example.test/photos/uir/${GUARD}/own.jpg?n=1`)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('vary')).toBe('Cookie')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(state.rows).toEqual([expect.objectContaining({ user_id: GUARD, impersonator_id: null, bucket: 'photos', object_name: `uir/${GUARD}/own.jpg` })])
    for (const path of [`/media/photos/uir/${OTHER}/theirs.jpg`, `/media/photos/soundoffs/${GUARD}/x.jpg`, `/media/photos/unlisted/${GUARD}/x.jpg`]) {
      const denied = await open(path)
      expect([path, denied.status, denied.headers.get('location')]).toEqual([path, 403, null])
    }
    expect(state.signed).toHaveLength(1)
    expect(state.rows).toHaveLength(1)
  })

  // Failure caught: staff lose access to photos they review.
  it.each(['admin', 'super_admin', 'department_manager', 'supervisor', 'sa'])('%s opens any file, listed folder or not', async (role) => {
    signIn(SUPER, [role])
    expect((await open(`/media/photos/uir/${GUARD}/x.jpg`)).status).toBe(302)
    expect((await open('/media/videos/unlisted/x.mp4')).status).toBe(302)
  })

  // Failure caught: a deactivated, pending or unprovisioned account, or a role that no longer counts as staff, opens files.
  it.each([
    ['a deactivated admin', { roles: ['admin'], status: 'inactive' }],
    ['a pending account', { roles: [], status: 'pending' }],
    ['a deactivated guard opening their own', { roles: ['guard'], status: 'inactive' }],
    ['no profile row', null],
    ['a retired role on someone else’s file', { roles: ['discipline_officer'], status: 'active' }],
  ])('%s is refused', async (label, profile) => {
    state.userId = GUARD
    state.profile = profile
    const path = label.startsWith('a retired') ? `/media/photos/uir/${OTHER}/x.jpg` : own
    expect((await open(path)).status).toBe(403)
    expect(state.signed).toEqual([])
  })

  it('signed out is 401 and a failed account read is 503, neither with a link', async () => {
    expect((await open(own)).status).toBe(401)
    state.userId = GUARD
    state.profileError = { message: 'timeout' }
    const res = await open(own)
    expect(res.status).toBe(503)
    expect(res.headers.get('location')).toBeNull()
    expect(state.signed).toEqual([])
  })
})

describe('GET /media/<bucket>/<key>: what is read from the address', () => {
  // Failure caught: an encoded or decorated address is authorised as one object and signed as another.
  it.each([
    `${own}?x=1`,
    `/media/photos/uir/${GUARD}/%2e%2e%2fx.jpg`,
    `/media/photos/uir/${GUARD}%2Fown.jpg`,
    `/media/photos/uir/${GUARD}/own.jpg%23x`,
    `/media/photos/uir/${GUARD}/a%3Fb.jpg`,
    `/media/photos/uir/${GUARD}/a;b.jpg`,
    `/media/photos/uir/${GUARD}/a%20b.jpg`,
    '/media/photos/one-segment.jpg',
    `/media/movement-documents/uir/${GUARD}/x.jpg`,
  ])('404 before any service call for %s', async (path) => {
    signIn(SUPER, ['admin'])
    const before = state.serviceCalls
    const res = await open(path)
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(state.serviceCalls).toBe(before)
    expect(state.signed).toEqual([])
    expect(state.rows).toEqual([])
  })

  it('the collapsed path of a dot-segment address is what is checked, recorded and signed', async () => {
    const climbing = `/media/photos/uir/${GUARD}/../${OTHER}/theirs.jpg`
    signIn(GUARD, ['guard'])
    expect((await open(climbing)).status).toBe(403)
    signIn(SUPER, ['sa'])
    expect((await open(climbing)).status).toBe(302)
    expect(state.signed).toEqual([`photos/uir/${OTHER}/theirs.jpg`])
    expect(state.rows.map((r) => r.object_name)).toEqual([`uir/${OTHER}/theirs.jpg`])
  })
})

describe('GET /media/<bucket>/<key>: the signed link', () => {
  it('is reused within a clock hour and new in the next, with access checked every time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2030-01-01T10:05:00Z'))
    signIn(GUARD, ['guard'])
    const first = (await open(own)).headers.get('location')
    vi.setSystemTime(new Date('2030-01-01T10:59:00Z'))
    expect((await open(own)).headers.get('location')).toBe(first)
    signIn(OTHER, ['guard'])
    expect((await open(own)).status).toBe(403)
    signIn(GUARD, ['guard'])
    vi.setSystemTime(new Date('2030-01-01T11:00:00Z'))
    expect((await open(own)).headers.get('location')).not.toBe(first)
    expect(state.rows).toHaveLength(3)
  })

  // Failure caught: a storage blip is remembered and the photo stays broken for the rest of the hour.
  it('answers 404 for a missing object and 503 for another failure, and keeps neither', async () => {
    signIn(GUARD, ['guard'])
    state.signError = { status: 400, statusCode: '404', message: 'Object not found' }
    expect((await open(own)).status).toBe(404)
    state.signError = { status: 500, statusCode: '500', message: 'storage down' }
    expect((await open(own)).status).toBe(503)
    expect(state.rows).toEqual([])
    state.signError = null
    expect((await open(own)).status).toBe(302)
  })
})

describe('GET /media/<bucket>/<key>: the access record', () => {
  const failed = { commit: false, error: { code: '08006', message: 'connection failure' } }

  // Failure caught: a file is handed out with no record of who opened it.
  it('two failed writes are a 503 with no link', async () => {
    signIn(GUARD, ['guard'])
    state.insertAnswers = [failed, failed]
    const res = await open(own)
    expect(res.status).toBe(503)
    expect(res.headers.get('location')).toBeNull()
    expect(state.rows).toEqual([])
  })

  it('one failed write is retried', async () => {
    signIn(GUARD, ['guard'])
    state.insertAnswers = [failed]
    expect((await open(own)).status).toBe(302)
    expect(state.rows).toHaveLength(1)
  })

  // Failure caught: a write whose answer was lost is recorded twice, or refused forever as a duplicate.
  it('a write that landed but lost its answer is one row and the file opens', async () => {
    signIn(GUARD, ['guard'])
    state.insertAnswers = [{ commit: true, error: { code: '', message: 'fetch failed' } }]
    expect((await open(own)).status).toBe(302)
    expect(state.rows).toHaveLength(1)
  })

  // Failure caught: a view-as open is recorded as the viewed person alone, or a browser-set cookie names someone else.
  it('records the impersonator from the verified session, never from a cookie', async () => {
    signIn(GUARD, ['guard'])
    state.claims = { ew_impersonator: SUPER }
    await open(own)
    state.claims = {}
    await open(own, { cookie: `eaglewatch_imp_backup=${OTHER}; ew_impersonator=${OTHER}` })
    expect(state.rows.map((r) => r.impersonator_id)).toEqual([SUPER, null])
  })
})
