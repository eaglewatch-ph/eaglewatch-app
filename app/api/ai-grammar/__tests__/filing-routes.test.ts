import { describe, it, expect, vi, beforeEach } from 'vitest'

const checkFilingGrammar = vi.hoisted(() => vi.fn())
const getFilingStepKinds = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ai-grammar/filing', () => ({ checkFilingGrammar }))
vi.mock('@/lib/ai-grammar/filing-kinds', () => ({ getFilingStepKinds }))

import { POST as filing, maxDuration, dynamic } from '../filing/route'
import { POST as kinds } from '../filing-kinds/route'

const HOST = 'app.example.test'
type Init = { headers?: Record<string, string | null>; body?: string }
function req(url: string, { headers = {}, body = '{}' }: Init = {}) {
  const h = new Headers({ 'content-type': 'application/json', host: HOST, origin: `https://${HOST}` })
  for (const [k, v] of Object.entries(headers)) { if (v === null) h.delete(k); else h.set(k, v) }
  return new Request(`https://${HOST}${url}`, { method: 'POST', headers: h, body })
}
const INPUT = { kind: 'ci', surface: 'ci-submit', filingToken: '11111111-1111-4111-8111-111111111111', context: {}, segments: [{ field: 'what_text', text: 'guard seen sleep' }] }
const filingReq = (init: Init = {}) => req('/api/ai-grammar/filing', { body: JSON.stringify(INPUT), ...init })
const kindsReq = (init: Init = {}) => req('/api/ai-grammar/filing-kinds', init)

beforeEach(() => {
  vi.clearAllMocks()
  checkFilingGrammar.mockResolvedValue({ status: 'ready', items: [] })
  getFilingStepKinds.mockResolvedValue(['ci'])
})

describe.each([
  ['filing', filing, filingReq, () => checkFilingGrammar],
  ['filing-kinds', kinds, kindsReq, () => getFilingStepKinds],
] as const)('POST /api/ai-grammar/%s — request guard', (_n, POST, make, fn) => {
  it('refuses a missing / foreign / unparseable Origin with 403 before anything runs', async () => {
    for (const origin of [null, 'https://evil.example.test', 'null']) {
      expect((await POST(make({ headers: { origin } }))).status).toBe(403)
    }
    expect(fn()).not.toHaveBeenCalled()
  })
  it('refuses a non-JSON content type (a cross-site form post cannot send JSON)', async () => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      expect((await POST(make({ headers: { 'content-type': type } }))).status).toBe(403)
    }
    expect(fn()).not.toHaveBeenCalled()
  })
})

describe('POST /api/ai-grammar/filing', () => {
  it('passes a same-origin request body to checkFilingGrammar unchanged and returns its result, never cached', async () => {
    const res = await filing(filingReq())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'ready', items: [] })
    expect(checkFilingGrammar).toHaveBeenCalledTimes(1)
    expect(checkFilingGrammar).toHaveBeenCalledWith(INPUT)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
  it('answers 400 to malformed JSON or a non-object body, before the check (which would spend a rate-limit slot)', async () => {
    for (const body of ['{not json', '[]', 'null', '"x"', '']) expect((await filing(filingReq({ body }))).status).toBe(400)
    expect(checkFilingGrammar).not.toHaveBeenCalled()
  })
  it('answers 413 to an oversized body before reading it', async () => {
    const res = await filing(filingReq({ headers: { 'content-length': '3000000' } }))
    expect(res.status).toBe(413)
    expect(checkFilingGrammar).not.toHaveBeenCalled()
  })
  it('a thrown redirect becomes a hidden status and any other throw an error status — JSON both, never a redirect page', async () => {
    checkFilingGrammar.mockRejectedValueOnce(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    expect(await (await filing(filingReq())).json()).toEqual({ status: 'hidden' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    checkFilingGrammar.mockRejectedValueOnce(new Error('boom'))
    expect(await (await filing(filingReq())).json()).toEqual({ status: 'error' })
  })
  it('keeps the 60 s page ceiling and is never cached', () => {
    expect(maxDuration).toBe(60)
    expect(dynamic).toBe('force-dynamic')
  })
})

describe('POST /api/ai-grammar/filing-kinds', () => {
  it('returns the caller\'s kinds and NEVER calls the check', async () => {
    const res = await kinds(kindsReq())
    expect(await res.json()).toEqual({ kinds: ['ci'] })
    expect(checkFilingGrammar).not.toHaveBeenCalled()
  })
  it('a thrown redirect or any throw answers an EMPTY list (no step), never an error page', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    getFilingStepKinds.mockRejectedValueOnce(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    expect(await (await kinds(kindsReq())).json()).toEqual({ kinds: [] })
    getFilingStepKinds.mockRejectedValueOnce(new Error('boom'))
    expect(await (await kinds(kindsReq())).json()).toEqual({ kinds: [] })
  })
})
