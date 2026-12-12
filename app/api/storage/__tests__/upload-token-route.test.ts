// The upload-token fallback is a route handler (not a Server Action) so a hung request can be aborted and never
// blocks Next's single action queue. Signed out -> 401 and NO token; signed in -> that user's own token.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { getUser, getSession } = vi.hoisted(() => ({ getUser: vi.fn(), getSession: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser, getSession } }),
}))

import { POST, dynamic } from '../upload-token/route'

const HOST = 'app.example.test'
function req(headers: Record<string, string | null> = {}) {
  const h = new Headers({ 'content-type': 'application/json', host: HOST, origin: `https://${HOST}` })
  for (const [k, v] of Object.entries(headers)) { if (v === null) h.delete(k); else h.set(k, v) }
  return new Request(`https://${HOST}/api/storage/upload-token`, { method: 'POST', headers: h, body: '{}' })
}

beforeEach(() => {
  vi.clearAllMocks()
  getUser.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null })
  getSession.mockResolvedValue({ data: { session: { access_token: 'tok-u1' } } })
})

describe('POST /api/storage/upload-token', () => {
  it('is dynamic', () => {
    expect(dynamic).toBe('force-dynamic')
  })
  it('returns the signed-in caller\'s own token and verified userId, uncached', async () => {
    const res = await POST(req())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, token: 'tok-u1', userId: 'u1' })
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
  it('signed out -> 401 and no token (session never read)', async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: null })
    const res = await POST(req())
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ ok: false })
    expect(getSession).not.toHaveBeenCalled()
  })
  it('an invalid JWT (getUser error) -> 401 and no token', async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: new Error('bad jwt') })
    const res = await POST(req())
    expect(res.status).toBe(401)
    expect(JSON.stringify(await res.json())).not.toContain('tok-')
  })
  it('a verified user with no session token -> 401', async () => {
    getSession.mockResolvedValue({ data: { session: null } })
    expect((await POST(req())).status).toBe(401)
  })
  it('refuses a foreign Origin or non-JSON type with 403 before touching auth', async () => {
    expect((await POST(req({ origin: 'https://evil.example.test' }))).status).toBe(403)
    expect((await POST(req({ 'content-type': 'text/plain' }))).status).toBe(403)
    expect(getUser).not.toHaveBeenCalled()
  })
  it('answers 500 with no detail when the auth client throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    getUser.mockRejectedValue(new Error('boom at /secret'))
    const res = await POST(req())
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ ok: false })
    spy.mockRestore()
  })
})
