import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { guardFetch, installStagingFetchGuard } from '../fetch-guard'
import type { StagingEnv } from '../flag'
import { clientFor, resetClientCache } from '@/lib/ai-grammar/keys'

const STAGING_ENV = {
  APP_ENV: 'staging',
  VERCEL_TARGET_ENV: 'staging',
  STAGING_SUPABASE_REF: 'staging-ref-example',
  NEXT_PUBLIC_SUPABASE_URL: 'https://staging-ref-example.supabase.co',
  NEXT_PUBLIC_APP_URL: 'https://staging.example.test',
  APP_URL: 'https://staging.example.test',
} as StagingEnv

const ok = () => new Response('ok', { status: 200 })
const redirect = (status: number, location: string) => new Response(null, { status, headers: { location } })
const innerMock = () => vi.fn<typeof fetch>(async () => ok())

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(() => { vi.restoreAllMocks() })

describe('guardFetch', () => {
  it('RF1: a denied host gets a 451 and the inner fetch is never called', async () => {
    // Catches: a future SMS/email provider (api.sms-provider.example) being reachable from staging.
    const inner = innerMock()
    const res = await guardFetch(inner, STAGING_ENV)('https://api.sms-provider.example/send', { method: 'POST', body: '{}' })
    expect(res.status).toBe(451)
    expect(res.headers.get('x-staging-blocked')).toBe('1')
    expect(inner).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledWith('[staging] outbound blocked', { host: 'api.sms-provider.example' })
  })

  it('accepts string, URL and Request inputs and judges the method of a Request', async () => {
    const inner = innerMock()
    const f = guardFetch(inner, STAGING_ENV)
    expect((await f('https://api.resend.com/emails')).status).toBe(451)
    expect((await f(new URL('https://api.resend.com/emails'))).status).toBe(451)
    expect((await f(new Request('https://api.resend.com/emails', { method: 'POST', body: 'x' }))).status).toBe(451)
    expect((await f(new Request('https://staging.example.test/x'))).status).toBe(200)
    // a POST Request to the live storage host is a write, even though the path is public
    const live = 'https://rpsofnajoxtapqclvfyp.supabase.co/storage/v1/object/public/photos/a.png'
    expect((await f(new Request(live, { method: 'POST', body: 'x' }))).status).toBe(451)
    expect((await f(live)).status).toBe(200)
    expect(inner).toHaveBeenCalledTimes(2)
  })

  it('an allowed host reaches the inner fetch exactly once, with redirects handled by the guard', async () => {
    const inner = innerMock()
    const res = await guardFetch(inner, STAGING_ENV)('https://staging-ref-example.supabase.co/rest/v1/x', { headers: { apikey: 'synthetic' } })
    expect(res.status).toBe(200)
    expect(inner).toHaveBeenCalledTimes(1)
    expect(inner.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
  })

  it('off staging it is a pure passthrough', async () => {
    const inner = innerMock()
    const res = await guardFetch(inner, {})('https://api.resend.com/emails', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(inner).toHaveBeenCalledTimes(1)
    expect(inner.mock.calls[0][1]).toEqual({ method: 'POST' })
  })

  it('RF2: an allowed host that redirects to a denied host is blocked at the hop', async () => {
    // Catches: an allowed host (open redirect, or a changed Supabase response) bouncing the request to Resend.
    const inner = vi.fn<typeof fetch>(async () => redirect(302, 'https://api.resend.com/x'))
    const res = await guardFetch(inner, STAGING_ENV)('https://staging.example.test/go')
    expect(res.status).toBe(451)
    expect(inner).toHaveBeenCalledTimes(1)
  })

  it('a redirect from one allowed origin to another is blocked and the second origin is never called (no credential forwarding)', async () => {
    // Catches: Authorization / apikey headers being forwarded to a second origin on a redirect.
    const inner = vi.fn<typeof fetch>(async (input) =>
      String(input).startsWith('https://staging.example.test') ? redirect(307, 'https://staging-ref-example.supabase.co/rest/v1/x') : ok())
    const res = await guardFetch(inner, STAGING_ENV)('https://staging.example.test/go', {
      headers: { Authorization: 'Bearer synthetic', apikey: 'synthetic' },
    })
    expect(res.status).toBe(451)
    expect(inner).toHaveBeenCalledTimes(1)
    expect(String(inner.mock.calls[0][0])).toBe('https://staging.example.test/go')
  })

  it('a same-origin 303 after a POST is followed as a GET without a body', async () => {
    const inner = vi.fn<typeof fetch>(async (_input, init) => (init?.method === 'POST' ? redirect(303, '/done') : ok()))
    const res = await guardFetch(inner, STAGING_ENV)('https://staging.example.test/submit', {
      method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json', 'x-keep': '1' },
    })
    expect(res.status).toBe(200)
    expect(inner).toHaveBeenCalledTimes(2)
    const [url, init] = inner.mock.calls[1]
    expect(String(url)).toBe('https://staging.example.test/done')
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
    const h = new Headers(init?.headers)
    expect(h.get('content-type')).toBeNull()
    expect(h.get('x-keep')).toBe('1')
  })

  it('a same-origin 307 keeps its method and body', async () => {
    const inner = vi.fn<typeof fetch>(async (input) => (String(input).endsWith('/a') ? redirect(307, '/b') : ok()))
    await guardFetch(inner, STAGING_ENV)('https://staging.example.test/a', { method: 'POST', body: 'payload' })
    const [url, init] = inner.mock.calls[1]
    expect(String(url)).toBe('https://staging.example.test/b')
    expect(init?.method).toBe('POST')
    expect(init?.body).toBe('payload')
  })

  it('every hop is re-judged with its own method: a same-origin redirect on the live storage host to another path is blocked', async () => {
    // Catches: a live public-object GET being bounced to a private/REST path on the live host.
    const base = 'https://rpsofnajoxtapqclvfyp.supabase.co'
    const inner = vi.fn<typeof fetch>(async () => redirect(302, '/rest/v1/profiles'))
    const res = await guardFetch(inner, STAGING_ENV)(`${base}/storage/v1/object/public/photos/a.png`)
    expect(res.status).toBe(451)
    expect(inner).toHaveBeenCalledTimes(1)
  })

  it('gives up after 5 same-origin hops', async () => {
    const inner = vi.fn<typeof fetch>(async () => redirect(302, '/loop'))
    const res = await guardFetch(inner, STAGING_ENV)('https://staging.example.test/loop')
    expect(res.status).toBe(451)
    expect(inner).toHaveBeenCalledTimes(6)
  })

  it('honours a caller-chosen redirect mode', async () => {
    const inner = vi.fn<typeof fetch>(async () => redirect(302, 'https://api.resend.com/x'))
    const res = await guardFetch(inner, STAGING_ENV)('https://staging.example.test/go', { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(inner.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
  })
})

describe('installStagingFetchGuard', () => {
  const original = globalThis.fetch
  afterEach(() => { globalThis.fetch = original })

  it('is a no-op off staging', () => {
    const mock = innerMock()
    globalThis.fetch = mock
    installStagingFetchGuard({})
    expect(globalThis.fetch).toBe(mock)
  })

  it('wraps global fetch once, however often it is installed', async () => {
    const mock = innerMock()
    globalThis.fetch = mock
    installStagingFetchGuard(STAGING_ENV)
    const once = globalThis.fetch
    installStagingFetchGuard(STAGING_ENV)
    expect(globalThis.fetch).toBe(once)
    expect(once).not.toBe(mock)
    await globalThis.fetch('https://staging.example.test/x')
    expect(mock).toHaveBeenCalledTimes(1)
  })

  it('an Anthropic client built BEFORE the guard was installed still goes through it', async () => {
    // Catches: the SDK binding fetch at construction (lib/ai-grammar/keys.ts), so staging could call the paid API.
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-synthetic')
    resetClientCache()
    const client = clientFor('ci')
    const mock = innerMock()
    globalThis.fetch = mock
    installStagingFetchGuard(STAGING_ENV)
    await expect(client.messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'x' }] })).rejects.toThrow()
    expect(mock).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledWith('[staging] outbound blocked', { host: 'api.anthropic.com' })
    vi.unstubAllEnvs()
    resetClientCache()
  })
})
