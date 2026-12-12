// Edit history (#2746): who a service-role employees write is attributed to rides on the `x-ew-actor` header of createAdminClientAs().
import { describe, it, expect, vi, beforeEach } from 'vitest'

const createClient = vi.fn((..._args: unknown[]) => ({}))
vi.mock('@supabase/supabase-js', () => ({ createClient: (...a: unknown[]) => createClient(...a) }))

import { createAdminClient, createAdminClientAs } from '../admin'

const ACTOR = 'b4d5b4d5-0000-4000-8000-0000000000a1'

beforeEach(() => {
  createClient.mockClear()
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key'
})

describe('createAdminClientAs', () => {
  // A regression here silently records every human-initiated service-role edit as a bare "service role" entry.
  it('sends the x-ew-actor header with the signed-in user id', () => {
    createAdminClientAs(ACTOR)
    const opts = createClient.mock.calls[0][2] as { global?: { headers?: Record<string, string> } }
    expect(opts.global?.headers?.['x-ew-actor']).toBe(ACTOR)
  })

  // Copies persistSession:false / autoRefreshToken:false (F-8): a per-request client must not start a refresh timer or keep a session.
  it('keeps the admin client auth options (no persisted session, no refresh timer)', () => {
    createAdminClientAs(ACTOR)
    const opts = createClient.mock.calls[0][2] as { auth?: Record<string, boolean> }
    expect(opts.auth).toEqual({ persistSession: false, autoRefreshToken: false })
  })

  // A stale actor leaking into an unattended write (cron, training sync) would attribute it to a person who did not make it.
  it('leaves the cached createAdminClient() header-free, even after an actor client was built', () => {
    createAdminClientAs(ACTOR)
    createAdminClient()
    const plainCall = createClient.mock.calls.find((c) => !(c[2] as { global?: unknown }).global)
    expect(plainCall).toBeDefined()
    expect((plainCall![2] as { global?: unknown }).global).toBeUndefined()
  })

  // A non-uuid id is a caller bug (never from input); the trigger would drop it silently, so fail loudly here instead.
  it('refuses an actor id that is not a uuid', () => {
    expect(() => createAdminClientAs('')).toThrow()
    expect(() => createAdminClientAs("x'; drop table employees; --")).toThrow()
  })

  it('returns a new client every call (never cached, so one request\'s actor cannot be reused by another)', () => {
    createAdminClientAs(ACTOR)
    createAdminClientAs('b4d5b4d5-0000-4000-8000-0000000000a2')
    expect(createClient).toHaveBeenCalledTimes(2)
  })
})

// An impersonated edit through a service-role path must keep the super admin: the verified session claim rides on x-ew-impersonator.
describe('createAdminClientAs under an impersonated session', () => {
  const ADMIN = 'b4d5b4d5-0000-4000-8000-0000000000b1'

  async function sentHeaders(
    claims: Record<string, unknown> | null,
    opts2: { claimsResult?: () => Promise<unknown>; requestScope?: boolean } = {},
  ): Promise<Headers> {
    vi.resetModules()
    const seen: Headers[] = []
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => { seen.push(new Headers(init?.headers)); return new Response('{}') }))
    const getClaims = opts2.claimsResult ?? (async () => ({ data: claims ? { claims } : null }))
    vi.doMock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getClaims } }) }))
    // cookies() resolves only inside a request; outside one (cron, after()) Next 16 throws SYNCHRONOUSLY, before any promise exists.
    vi.doMock('next/headers', () => ({ cookies: () => { if (opts2.requestScope === false) throw new Error('outside a request scope'); return Promise.resolve({}) } }))
    vi.doMock('@supabase/supabase-js', () => ({ createClient: (...a: unknown[]) => createClient(...a) }))
    createClient.mockClear()
    const { createAdminClientAs: fresh } = await import('../admin')
    fresh(ACTOR)
    const opts = createClient.mock.calls[0][2] as { global: { fetch: typeof fetch } }
    await opts.global.fetch('http://x/rest/v1/employees', { headers: { 'x-ew-actor': ACTOR } })
    return seen[0]
  }

  it('forwards the verified ew_impersonator claim as x-ew-impersonator', async () => {
    const h = await sentHeaders({ sub: ACTOR, ew_impersonator: ADMIN })
    expect(h.get('x-ew-impersonator')).toBe(ADMIN)
    expect(h.get('x-ew-actor')).toBe(ACTOR)
  })

  it('sends no impersonator for a plain session, a claim of another user, or a non-uuid claim', async () => {
    expect((await sentHeaders({ sub: ACTOR })).has('x-ew-impersonator')).toBe(false)
    expect((await sentHeaders({ sub: 'b4d5b4d5-0000-4000-8000-0000000000c9', ew_impersonator: ADMIN })).has('x-ew-impersonator')).toBe(false)
    expect((await sentHeaders({ sub: ACTOR, ew_impersonator: 'nope' })).has('x-ew-impersonator')).toBe(false)
    expect((await sentHeaders(null)).has('x-ew-impersonator')).toBe(false)
  })

  // A failed claims lookup inside a request must not let the write commit under the signed-in user alone: the browser controls the backup
  // cookie, and the forged one-hour view-as token can expire between the gate and the write, so an impersonator could be lost.
  it('fails the write when the claims lookup errors or throws inside a request, whatever cookies are present', async () => {
    await expect(sentHeaders(null, { claimsResult: async () => ({ data: null, error: { message: 'auth down' } }) })).rejects.toThrow()
    await expect(sentHeaders(null, { claimsResult: async () => { throw new Error('network') } })).rejects.toThrow()
  })

  it('still sends the write (no impersonator) when the lookup fails with no request scope (cron / background)', async () => {
    const h = await sentHeaders(null, { requestScope: false, claimsResult: async () => { throw new Error('outside a request scope') } })
    expect(h.has('x-ew-impersonator')).toBe(false)
    expect(h.get('x-ew-actor')).toBe(ACTOR)
  })
})
