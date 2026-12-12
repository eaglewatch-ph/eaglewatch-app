// The offline seeder's two reads moved from Server Actions to GET route
// handlers (see ../identity/route.ts). Each must pass its reader's value
// through unchanged and uncached, and answer a short 500 when it throws.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getOfflineIdentity = vi.hoisted(() => vi.fn())
const getPickerSeedScope = vi.hoisted(() => vi.fn())
vi.mock('@/lib/offline/offline-identity', () => ({ getOfflineIdentity }))
vi.mock('@/lib/offline/picker-seed-scope', () => ({ getPickerSeedScope }))
const buildGuideOfflinePayload = vi.hoisted(() => vi.fn())
vi.mock('@/lib/guard-guide/offline-payload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/guard-guide/offline-payload')>()),
  buildGuideOfflinePayload,
}))

import { GET as identity, dynamic as identityDynamic } from '../identity/route'
import { GET as scope, dynamic as scopeDynamic } from '../picker-seed-scope/route'
import { GET as guideGet, dynamic as guideDynamic } from '../guard-guide/route'
import { guideEtag } from '@/lib/guard-guide/offline-payload'

const IDENTITY = { userId: 'u1', roles: ['guard'], employee: null }
const SCOPE = { accessibleDetachmentIds: ['d1'], canSeedEmployees: true }

beforeEach(() => {
  vi.clearAllMocks()
  getOfflineIdentity.mockResolvedValue(IDENTITY)
  getPickerSeedScope.mockResolvedValue(SCOPE)
})

describe.each([
  ['identity', identity, identityDynamic, () => getOfflineIdentity, IDENTITY],
  ['picker-seed-scope', scope, scopeDynamic, () => getPickerSeedScope, SCOPE],
] as const)('GET /api/offline/%s', (_name, GET, dyn, reader, value) => {
  it('is dynamic and passes the reader value through, uncached', async () => {
    expect(dyn).toBe('force-dynamic')
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(value)
    expect(reader()).toHaveBeenCalledTimes(1)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
  it('answers 500 with a short message (no stack) when the reader throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    reader().mockRejectedValue(new Error('boom at /secret/path'))
    const res = await GET()
    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).not.toContain('secret')
    spy.mockRestore()
  })
})

describe('GET /api/offline/identity', () => {
  it('passes a signed-out null through as JSON null', async () => {
    getOfflineIdentity.mockResolvedValue(null)
    const res = await identity()
    expect(res.status).toBe(200)
    expect(await res.json()).toBeNull()
  })
})

// GET /api/offline/guard-guide (#2428). Failures caught: the copy never renewing (no 304), a shared cache storing per-user
// data (no-store / Vary), a request input choosing the audience, a 401 from the route (only middleware may confirm a lost session).
describe('GET /api/offline/guard-guide', () => {
  const PAYLOAD = { schema: 1, userId: 'u1', audience: 'guard', guideVersion: 'v', viewer: { roles: ['guard'], supervisorPosition: false }, sections: [], directory: [], profile: {} }
  const etag = guideEtag(JSON.stringify(PAYLOAD))
  const req = (headers: Record<string, string> = {}, query = '') =>
    new Request(`http://localhost/api/offline/guard-guide${query}`, { headers })
  const noStore = (res: Response) => {
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('vary')).toBe('Cookie')
  }

  beforeEach(() => {
    buildGuideOfflinePayload.mockResolvedValue({ kind: 'allowed', payload: PAYLOAD })
  })

  it('answers 200 with the payload, an ETag, private no-store and Vary Cookie', async () => {
    expect(guideDynamic).toBe('force-dynamic')
    const res = await guideGet(req())
    expect(res.status).toBe(200)
    expect(res.headers.get('etag')).toBe(etag)
    noStore(res)
    expect(await res.json()).toEqual(PAYLOAD)
  })

  it.each([[etag], [`W/${etag}`], [`"other", ${etag}`]])('a matching If-None-Match (%s) is a 304 with an empty body and the same headers', async (inm) => {
    const res = await guideGet(req({ 'if-none-match': inm }))
    expect(res.status).toBe(304)
    expect(await res.text()).toBe('')
    expect(res.headers.get('etag')).toBe(etag)
    noStore(res)
  })

  it('a stale ETag gets the full 200', async () => {
    expect((await guideGet(req({ 'if-none-match': '"stale"' }))).status).toBe(200)
  })

  it('denied is 403, unauthenticated and unknown are 503 (never 401), all with the constant body and no-store', async () => {
    for (const [kind, status] of [['denied', 403], ['unauthenticated', 503], ['unknown', 503]] as const) {
      buildGuideOfflinePayload.mockResolvedValue({ kind })
      const res = await guideGet(req())
      expect(res.status).toBe(status)
      expect(await res.json()).toEqual({ error: 'unavailable' })
      noStore(res)
    }
  })

  it('a throwing builder is a 503 with no message text', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    buildGuideOfflinePayload.mockImplementation(async () => {
      throw new Error('boom at /secret/path')
    })
    const res = await guideGet(req())
    expect(res.status).toBe(503)
    expect(JSON.stringify(await res.json())).not.toContain('secret')
    expect(JSON.stringify(spy.mock.calls)).not.toContain('secret')
    spy.mockRestore()
  })

  it('a ?audience=supervisor query changes nothing: same body and ETag', async () => {
    const plain = await guideGet(req())
    const asked = await guideGet(req({}, '?audience=supervisor'))
    expect(await asked.text()).toBe(await plain.text())
    expect(asked.headers.get('etag')).toBe(plain.headers.get('etag'))
    expect(buildGuideOfflinePayload).toHaveBeenCalledWith()
  })
})
