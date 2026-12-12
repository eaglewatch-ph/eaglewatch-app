import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fetchFormDefinition, submitResponse, TargetNotAllowedError } from '../forms-client'
import type { Answer, FormDefinition, FormTargetConfig } from '../types'

const startup = JSON.parse(readFileSync(join(__dirname, 'fixtures/form-startup.synthetic.json'), 'utf8'))
const testCfg: FormTargetConfig = { target: 'test', formId: 'SYNTHETIC-FORM-ID-0001', formUrl: 'https://forms.office.com/x?id=SYNTHETIC-FORM-ID-0001' }
const mcdoCfg: FormTargetConfig = { ...testCfg, target: 'mcdo' }
const SECRET_TEXT = 'SYNTHETIC-ANSWER-TEXT-do-not-log'
const answers: Answer[] = [{ questionId: 'rSYN0001', answer1: SECRET_TEXT }]
const times = { startedAtIso: '2026-11-12T09:00:00.000Z', submittedAtIso: '2026-11-12T09:01:00.000Z' }

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const fakeFetch = (res: Response | (() => Response | Promise<Response>)) =>
  vi.fn(async (..._args: Parameters<typeof fetch>) => (typeof res === 'function' ? res() : res))
const netErr = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code }) })

const mkDef = async (): Promise<FormDefinition> => {
  const r = await fetchFormDefinition(testCfg, fakeFetch(json(startup)))
  if (!r.ok) throw new Error('fixture should parse')
  return r.def
}

let consoleSpies: Array<ReturnType<typeof vi.spyOn>>
beforeEach(() => {
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('fetchFormDefinition', () => {
  it('parses 22 questions, owner ids, flags and uses the startup handler URL', async () => {
    const f = fakeFetch(json(startup))
    const r = await fetchFormDefinition(testCfg, f)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(f).toHaveBeenCalledTimes(1)
    const [url, init] = f.mock.calls[0]
    expect(String(url)).toBe('https://forms.office.com/handlers/ResponsePageStartup.ashx?id=SYNTHETIC-FORM-ID-0001&mobile=false')
    expect(init).toMatchObject({ redirect: 'manual', cache: 'no-store' })
    expect(r.def).toMatchObject({
      formId: 'SYNTHETIC-FORM-ID-0001',
      ownerTenantId: '11111111-1111-1111-1111-111111111111',
      ownerId: '22222222-2222-2222-2222-222222222222',
      isAnonymous: true,
      requiresUniqueResponse: false,
      hasCaptcha: false,
      acceptingResponses: true,
      startDate: null,
      endDate: null,
    })
    expect(r.def.questions).toHaveLength(22)
    expect(r.def.questions.map((q) => q.order)).toEqual([...Array(22).keys()])
  })

  it('keeps choice text byte-exact (trailing space) and parses branch targets', async () => {
    const r = await fetchFormDefinition(testCfg, fakeFetch(json(startup)))
    if (!r.ok) throw new Error('parse')
    const byTitle = (t: string) => r.def.questions.find((q) => q.title === t)!
    const north = byTitle('NORTH RRO PROFIT CENTER')
    expect(north.choices).toEqual(['PC ALPHA ', 'PC BRAVO'])
    const rro = byTitle('Restaurant Regional Organization')
    expect(rro.choices).toEqual(['North RRO', 'South RRO', 'VisMin+ RRO'])
    expect(rro.branchInfo).toEqual([north.id, byTitle('SOUTH RRO PROFIT CENTER').id, byTitle('VISMIN+ RRO PROFIT CENTER').id])
    expect(byTitle('STATUS OF INCIDENT').branchInfo).toEqual([null, null, null])
    const text = byTitle('STORE NUMBER')
    expect(text.choices).toEqual([])
    expect(text.branchInfo).toEqual([])
    expect(text.required).toBe(true)
  })

  it('flags captcha and a non-Active status', async () => {
    const withCaptcha = structuredClone(startup)
    withCaptcha.data.form.captcha = { type: 'x' }
    const c = await fetchFormDefinition(testCfg, fakeFetch(json(withCaptcha)))
    expect(c.ok && c.def.hasCaptcha).toBe(true)
    const draft = structuredClone(startup)
    draft.data.form.status = 'Draft'
    const d = await fetchFormDefinition(testCfg, fakeFetch(json(draft)))
    expect(d.ok && d.def.acceptingResponses).toBe(false)
  })

  it('reads settings flags and start/end dates', async () => {
    const s = structuredClone(startup)
    s.data.form.settings = JSON.stringify({ IsAnonymous: false, RequiresUniqueResponse: true })
    s.data.form.startDate = '2026-01-01T00:00:00Z'
    s.data.form.endDate = '2026-12-31T00:00:00Z'
    const r = await fetchFormDefinition(testCfg, fakeFetch(json(s)))
    expect(r.ok && r.def).toMatchObject({ isAnonymous: false, requiresUniqueResponse: true, startDate: '2026-01-01T00:00:00Z', endDate: '2026-12-31T00:00:00Z' })
  })

  it('a 200 with data.error code 5000 means closed', async () => {
    const r = await fetchFormDefinition(testCfg, fakeFetch(json({ data: { error: { code: '5000', message: 'This form is closed.' } } })))
    expect(r).toEqual({ ok: false, reason: 'closed', httpStatus: 200 })
  })

  it('maps 404 to not_found, other statuses to http_error, junk to unparseable', async () => {
    expect(await fetchFormDefinition(testCfg, fakeFetch(new Response('nope', { status: 404 })))).toEqual({ ok: false, reason: 'not_found', httpStatus: 404 })
    expect(await fetchFormDefinition(testCfg, fakeFetch(new Response('boom', { status: 503 })))).toEqual({ ok: false, reason: 'http_error', httpStatus: 503 })
    expect(await fetchFormDefinition(testCfg, fakeFetch(new Response('<html></html>', { status: 200 })))).toEqual({ ok: false, reason: 'unparseable', httpStatus: 200 })
    expect(await fetchFormDefinition(testCfg, fakeFetch(json({ data: {} })))).toEqual({ ok: false, reason: 'unparseable', httpStatus: 200 })
    const badInfo = structuredClone(startup)
    badInfo.data.form.questions[1].questionInfo = '{not json'
    expect(await fetchFormDefinition(testCfg, fakeFetch(json(badInfo)))).toEqual({ ok: false, reason: 'unparseable', httpStatus: 200 })
  })

  it('a network error is http_error with a null status', async () => {
    const f = vi.fn(async () => {
      throw netErr('ENOTFOUND')
    })
    expect(await fetchFormDefinition(testCfg, f as unknown as typeof fetch)).toEqual({ ok: false, reason: 'http_error', httpStatus: null })
  })

  it('throws TargetNotAllowedError for an mcdo cfg off Production, with zero fetch calls', async () => {
    for (const env of ['preview', 'development', undefined]) {
      if (env === undefined) vi.stubEnv('VERCEL_ENV', '')
      else vi.stubEnv('VERCEL_ENV', env)
      const f = fakeFetch(json(startup))
      await expect(fetchFormDefinition(mcdoCfg, f)).rejects.toBeInstanceOf(TargetNotAllowedError)
      expect(f).not.toHaveBeenCalled()
    }
  })

  it('allows an mcdo cfg in Production', async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    const f = fakeFetch(json(startup))
    expect((await fetchFormDefinition(mcdoCfg, f)).ok).toBe(true)
    expect(f).toHaveBeenCalledTimes(1)
  })
})

describe('submitResponse', () => {
  it('POSTs the proven wire shape: URL, headers only content-type+accept, body with stringified answers', async () => {
    const def = await mkDef()
    const f = fakeFetch(json({ id: 7 }, 201))
    const out = await submitResponse(testCfg, def, answers, times, f)
    expect(out).toEqual({ kind: 'sent', responseId: '7' })
    const [url, init] = f.mock.calls[0]
    expect(String(url)).toBe(
      "https://forms.guest.usercontent.microsoft/formapi/api/11111111-1111-1111-1111-111111111111/users/22222222-2222-2222-2222-222222222222/forms('SYNTHETIC-FORM-ID-0001')/responses",
    )
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('manual')
    expect(init?.cache).toBe('no-store')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(init?.headers).toEqual({ 'content-type': 'application/json', accept: 'application/json' })
    const body = JSON.parse(String(init?.body))
    expect(Object.keys(body).sort()).toEqual(['answers', 'startDate', 'submitDate'])
    expect(body.startDate).toBe(times.startedAtIso)
    expect(body.submitDate).toBe(times.submittedAtIso)
    expect(typeof body.answers).toBe('string')
    expect(JSON.parse(body.answers)).toEqual(answers)
  })

  it('a 200 with a numeric id is also sent', async () => {
    expect(await submitResponse(testCfg, await mkDef(), answers, times, fakeFetch(json({ id: 12 }, 200)))).toEqual({ kind: 'sent', responseId: '12' })
  })

  it('2xx without a numeric id is uncertain/no_response_id', async () => {
    const def = await mkDef()
    for (const [status, body] of [[201, {}], [200, {}], [201, { id: 'abc' }], [201, { id: null }]] as const) {
      expect(await submitResponse(testCfg, def, answers, times, fakeFetch(json(body, status)))).toMatchObject({ kind: 'uncertain', reason: 'no_response_id' })
    }
  })

  it('a non-JSON 2xx is uncertain/unparseable_reply', async () => {
    const out = await submitResponse(testCfg, await mkDef(), answers, times, fakeFetch(new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } })))
    expect(out).toMatchObject({ kind: 'uncertain', reason: 'unparseable_reply' })
  })

  it('400 with a JSON error.code is rejected (proven to store nothing)', async () => {
    const def = await mkDef()
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(json({ error: { code: '620', message: 'Form schema mismatch' } }, 400)))).toEqual({ kind: 'rejected', httpStatus: 400 })
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(json({ error: { code: 1001 } }, 400)))).toEqual({ kind: 'rejected', httpStatus: 400 })
  })

  it('a 400 without a JSON error.code is NOT rejected: uncertain/unparseable_reply', async () => {
    const def = await mkDef()
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(new Response('bad', { status: 400 })))).toMatchObject({ kind: 'uncertain', reason: 'unparseable_reply', httpStatus: 400 })
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(json({ message: 'x' }, 400)))).toMatchObject({ kind: 'uncertain', reason: 'unparseable_reply' })
  })

  it('403 with error.code 5000 is form_closed; other 403/4xx are uncertain', async () => {
    const def = await mkDef()
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(json({ error: { code: '5000', message: 'This form is closed.' } }, 403)))).toEqual({ kind: 'form_closed' })
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(json({ error: { code: '1' } }, 403)))).toMatchObject({ kind: 'uncertain', reason: 'unparseable_reply', httpStatus: 403 })
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(new Response('', { status: 404 })))).toMatchObject({ kind: 'uncertain', reason: 'unparseable_reply', httpStatus: 404 })
  })

  it('429 is throttled with Retry-After seconds, an HTTP date, or null', async () => {
    const def = await mkDef()
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(new Response('', { status: 429, headers: { 'retry-after': '7200' } })))).toEqual({
      kind: 'throttled',
      httpStatus: 429,
      retryAfterSec: 7200,
    })
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(new Response('', { status: 429 })))).toEqual({ kind: 'throttled', httpStatus: 429, retryAfterSec: null })
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-12T10:00:00Z'))
    try {
      const r = await submitResponse(testCfg, def, answers, times, fakeFetch(new Response('', { status: 429, headers: { 'retry-after': 'Thu, 12 Nov 2026 10:05:00 GMT' } })))
      expect(r).toEqual({ kind: 'throttled', httpStatus: 429, retryAfterSec: 300 })
      const past = await submitResponse(testCfg, def, answers, times, fakeFetch(new Response('', { status: 429, headers: { 'retry-after': 'Thu, 12 Nov 2026 09:00:00 GMT' } })))
      expect(past).toMatchObject({ retryAfterSec: 0 })
      const junk = await submitResponse(testCfg, def, answers, times, fakeFetch(new Response('', { status: 429, headers: { 'retry-after': 'soon' } })))
      expect(junk).toMatchObject({ retryAfterSec: null })
    } finally {
      vi.useRealTimers()
    }
  })

  it('3xx is uncertain/redirect; 5xx is uncertain/server_error', async () => {
    const def = await mkDef()
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(new Response('', { status: 302, headers: { location: 'https://example.invalid/' } })))).toMatchObject({ kind: 'uncertain', reason: 'redirect' })
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(new Response('boom', { status: 500 })))).toMatchObject({ kind: 'uncertain', reason: 'server_error', httpStatus: 500 })
    expect(await submitResponse(testCfg, def, answers, times, fakeFetch(new Response('boom', { status: 503 })))).toMatchObject({ kind: 'uncertain', reason: 'server_error' })
  })

  it('maps network errors by cause code', async () => {
    const def = await mkDef()
    const run = (code: string) =>
      submitResponse(testCfg, def, answers, times, vi.fn(async () => {
        throw netErr(code)
      }) as unknown as typeof fetch)
    expect(await run('ENOTFOUND')).toEqual({ kind: 'network_presend', code: 'dns' })
    expect(await run('EAI_AGAIN')).toEqual({ kind: 'network_presend', code: 'dns' })
    expect(await run('ECONNREFUSED')).toEqual({ kind: 'network_presend', code: 'refused' })
    expect(await run('UND_ERR_CONNECT_TIMEOUT')).toEqual({ kind: 'network_presend', code: 'connect_timeout' })
    expect(await run('ECONNRESET')).toMatchObject({ kind: 'uncertain', reason: 'reset' })
    expect(await run('UND_ERR_SOCKET')).toMatchObject({ kind: 'uncertain', reason: 'reset' })
    expect(await run('SOMETHING_ELSE')).toMatchObject({ kind: 'uncertain', reason: 'reset' })
  })

  it('an abort error is uncertain/timeout', async () => {
    const f = vi.fn(async () => {
      throw new DOMException('aborted', 'AbortError')
    })
    expect(await submitResponse(testCfg, await mkDef(), answers, times, f as unknown as typeof fetch)).toMatchObject({ kind: 'uncertain', reason: 'timeout' })
  })

  it('the timeout aborts a hung request', async () => {
    const f = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        }),
    )
    const out = await submitResponse(testCfg, await mkDef(), answers, { ...times, timeoutMs: 20 }, f as unknown as typeof fetch)
    expect(out).toMatchObject({ kind: 'uncertain', reason: 'timeout' })
  })

  it('throws TargetNotAllowedError for an mcdo cfg off Production, with zero fetch calls', async () => {
    const def = await mkDef()
    vi.stubEnv('VERCEL_ENV', 'preview')
    const f = fakeFetch(json({ id: 1 }, 201))
    await expect(submitResponse(mcdoCfg, def, answers, times, f)).rejects.toBeInstanceOf(TargetNotAllowedError)
    expect(f).not.toHaveBeenCalled()
  })

  it('submits an mcdo cfg in Production', async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    const f = fakeFetch(json({ id: 3 }, 201))
    expect(await submitResponse(mcdoCfg, await mkDef(), answers, times, f)).toEqual({ kind: 'sent', responseId: '3' })
  })

  it('never writes answer text (or anything) to the console, on any outcome path', async () => {
    const def = await mkDef()
    const replies: Array<Response | Error> = [
      json({ id: 1 }, 201),
      json({ error: { code: '620' } }, 400),
      new Response('boom', { status: 500 }),
      new Response('', { status: 429 }),
      netErr('ECONNRESET'),
      new DOMException('aborted', 'AbortError'),
    ]
    for (const r of replies) {
      const f = vi.fn(async () => {
        if (r instanceof Error || r instanceof DOMException) throw r
        return r.clone()
      })
      await submitResponse(testCfg, def, answers, times, f as unknown as typeof fetch)
    }
    await fetchFormDefinition(testCfg, fakeFetch(json(startup)))
    for (const spy of consoleSpies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET_TEXT)
      expect(spy).not.toHaveBeenCalled()
    }
  })
})
