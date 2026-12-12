// Route handlers for the two slow AI-grammar reads (3a Codex C1). The guard
// must refuse BEFORE any gate / rate limit / model call (the review route can
// spend money), and a same-origin call must pass the exact view through.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getGrammarReview = vi.hoisted(() => vi.fn())
const getGrammarPendingCounts = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ai-grammar/review-entry', () => ({ getGrammarReview }))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({ getGrammarPendingCounts }))

import { POST as review, maxDuration as reviewMax, dynamic as reviewDynamic } from '../review/route'
import { POST as counts } from '../pending-counts/route'

const HOST = 'app.example.test'
const ID = '11111111-1111-4111-8111-111111111111'
type Init = { headers?: Record<string, string | null>; body?: string }
function req(url: string, { headers = {}, body = '{}' }: Init = {}) {
  const h = new Headers({ 'content-type': 'application/json', host: HOST, origin: `https://${HOST}` })
  for (const [k, v] of Object.entries(headers)) { if (v === null) h.delete(k); else h.set(k, v) }
  return new Request(`https://${HOST}${url}`, { method: 'POST', headers: h, body })
}
const reviewReq = (init: Init = {}) => req('/api/ai-grammar/review', { body: JSON.stringify({ kind: 'ci', id: ID }), ...init })
const countsReq = (init: Init = {}) => req('/api/ai-grammar/pending-counts', { body: JSON.stringify({ kind: 'ci', ids: [ID] }), ...init })
const READY = { status: 'ready', rev: 3, items: [], checkedFields: 1, uncheckedFields: 0 }

beforeEach(() => {
  vi.clearAllMocks()
  getGrammarReview.mockResolvedValue(READY)
  getGrammarPendingCounts.mockResolvedValue({ ok: true, data: { [ID]: 2 } })
})

describe.each([
  ['review', review, reviewReq, () => getGrammarReview],
  ['pending-counts', counts, countsReq, () => getGrammarPendingCounts],
] as const)('POST /api/ai-grammar/%s — request guard', (_name, POST, make, fn) => {
  it('refuses a missing Origin with 403 and never reaches the gate', async () => {
    const res = await POST(make({ headers: { origin: null } }))
    expect(res.status).toBe(403)
    expect(fn()).not.toHaveBeenCalled()
  })
  it('refuses a foreign Origin with 403 and never reaches the gate', async () => {
    const res = await POST(make({ headers: { origin: 'https://evil.example.test' } }))
    expect(res.status).toBe(403)
    expect(fn()).not.toHaveBeenCalled()
  })
  it('refuses an unparseable Origin (e.g. "null") with 403', async () => {
    const res = await POST(make({ headers: { origin: 'null' } }))
    expect(res.status).toBe(403)
    expect(fn()).not.toHaveBeenCalled()
  })
  it('refuses a non-JSON content type with 403 (a cross-site form post cannot send JSON)', async () => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const res = await POST(make({ headers: { 'content-type': type } }))
      expect(res.status).toBe(403)
    }
    expect(fn()).not.toHaveBeenCalled()
  })
  it('compares against x-forwarded-host (first value) when the platform sets it, like Next does for actions', async () => {
    const proxied = { host: 'internal.local', 'x-forwarded-host': `${HOST}, other.proxy.test` }
    expect((await POST(make({ headers: proxied }))).status).toBe(200)
    expect((await POST(make({ headers: { host: HOST, 'x-forwarded-host': 'other.test' } }))).status).toBe(403)
  })
  it('answers 400 to malformed JSON or a non-object body, before the gate', async () => {
    for (const body of ['{not json', '[]', 'null', '"x"', '']) {
      expect((await POST(make({ body }))).status).toBe(400)
    }
    expect(fn()).not.toHaveBeenCalled()
  })
})

describe('POST /api/ai-grammar/review', () => {
  it('a same-origin call passes the exact view through, with the action called once', async () => {
    const res = await review(reviewReq())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(READY)
    expect(getGrammarReview).toHaveBeenCalledTimes(1)
    expect(getGrammarReview).toHaveBeenCalledWith('ci', ID)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
  it('passes a hidden view (signed out / no permission) through as JSON, never a redirect', async () => {
    getGrammarReview.mockResolvedValue({ status: 'hidden' })
    const res = await review(reviewReq())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'hidden' })
  })
  it('answers 400 to wrong shapes, before the gate', async () => {
    for (const body of [{ kind: 'ci' }, { id: ID }, { kind: 1, id: ID }, { kind: 'ci', id: ['x'] }, { kind: 'ci', id: 'x'.repeat(65) }]) {
      expect((await review(reviewReq({ body: JSON.stringify(body) }))).status).toBe(400)
    }
    expect(getGrammarReview).not.toHaveBeenCalled()
  })
  const redirectErr = (url: string) => Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;replace;${url};307;` })
  const SIGNED_OUT_REPLY = { status: 'error', message: 'Your session has expired. Reload the page to sign in again.', signedOut: true }
  it('a thrown redirect to /login (a helper found no session) answers the signedOut error view, never hidden', async () => {
    getGrammarReview.mockRejectedValueOnce(redirectErr('/login'))
    const res = await review(reviewReq())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(SIGNED_OUT_REPLY)
  })
  it('a redirect to /login with a query string is the same', async () => {
    getGrammarReview.mockRejectedValueOnce(redirectErr('/login?next=x'))
    expect(await (await review(reviewReq())).json()).toEqual(SIGNED_OUT_REPLY)
  })
  it('a redirect to /dashboard (a real permission denial), notFound() and the http-error fallback stay hidden', async () => {
    for (const e of [
      redirectErr('/dashboard'),
      Object.assign(new Error('NEXT_NOT_FOUND'), { digest: 'NEXT_NOT_FOUND' }),
      Object.assign(new Error('NEXT_HTTP_ERROR_FALLBACK;404'), { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' }),
    ]) {
      getGrammarReview.mockRejectedValueOnce(e)
      expect(await (await review(reviewReq())).json()).toEqual({ status: 'hidden' })
    }
  })
  it('any other throw is the generic error view (JSON)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    getGrammarReview.mockRejectedValueOnce(new Error('boom'))
    expect(await (await review(reviewReq())).json()).toMatchObject({ status: 'error' })
  })
  it('keeps the page ceiling (60 s) and is never cached', () => {
    expect(reviewMax).toBe(60)
    expect(reviewDynamic).toBe('force-dynamic')
  })
})

describe('POST /api/ai-grammar/pending-counts', () => {
  it('a same-origin call passes the exact reply through', async () => {
    const res = await counts(countsReq())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, data: { [ID]: 2 } })
    expect(getGrammarPendingCounts).toHaveBeenCalledWith('ci', [ID])
  })
  it('passes an {error} reply through unchanged', async () => {
    getGrammarPendingCounts.mockResolvedValue({ error: 'Unknown report.' })
    expect(await (await counts(countsReq())).json()).toEqual({ error: 'Unknown report.' })
  })
  it('answers 400 to wrong shapes, before the gate', async () => {
    for (const body of [{ kind: 'ci' }, { kind: 'ci', ids: 'x' }, { kind: 'ci', ids: [1] }, { kind: 2, ids: [] }, { kind: 'ci', ids: Array(300).fill(ID) }]) {
      expect((await counts(countsReq({ body: JSON.stringify(body) }))).status).toBe(400)
    }
    expect(getGrammarPendingCounts).not.toHaveBeenCalled()
  })
})
