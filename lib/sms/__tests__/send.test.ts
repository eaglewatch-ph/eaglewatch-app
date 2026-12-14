import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const settings: Record<string, string> = {}
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        in: () => Promise.resolve({
          data: Object.entries(settings).map(([key, value]) => ({ key, value })), error: null,
        }),
      }),
    }),
  }),
}))

import { sendSms, smsFailureDelivery } from '@/lib/sms/send'

beforeEach(() => { for (const k of Object.keys(settings)) delete settings[k] })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('sendSms gating', () => {
  it('no-ops when sms_enabled is not true', async () => {
    settings.sms_enabled = ''
    settings.sms_api_key = 'k'
    const r = await sendSms({ to: '09171234567', body: 'hi' })
    expect(r.ok).toBe(false)
  })
  it('no-ops when api key is missing', async () => {
    settings.sms_enabled = 'true'
    settings.sms_api_key = ''
    const r = await sendSms({ to: '09171234567', body: 'hi' })
    expect(r.ok).toBe(false)
  })
})

// Failure caught (#148): a thrown fetch (reply lost after the provider accepted the text) was folded into the same
// `{ok:false}` as a definite refusal, so the lead dispatch gave back its claim and a later run texted the lead twice.
describe('sendSms delivery classification', () => {
  const live = () => { settings.sms_enabled = 'true'; settings.sms_api_key = 'k' }
  const fetchError = (code?: string) => Object.assign(new TypeError('fetch failed'), code ? { cause: { code } } : {})
  const send = () => sendSms({ to: '09171234567', body: 'hi' })

  it('a connection-setup failure (ECONNREFUSED) is not_sent', async () => {
    live(); vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(fetchError('ECONNREFUSED')))
    expect(await send()).toMatchObject({ ok: false, delivery: 'not_sent' })
  })
  it('a failure after the request may have been sent (socket reset) is unknown', async () => {
    live(); vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(fetchError('UND_ERR_SOCKET')))
    expect(await send()).toMatchObject({ ok: false, delivery: 'unknown' })
  })
  it('a provider 400 is not_sent and a 503 is unknown', async () => {
    live(); vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('bad', { status: 400 })))
    expect(await send()).toMatchObject({ ok: false, delivery: 'not_sent' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('down', { status: 503 })))
    expect(await send()).toMatchObject({ ok: false, delivery: 'unknown' })
  })
  // Failure caught (#148 review): a 3xx was filed as a definite refusal, and a 400 whose body stream broke fell to the
  // catch and was filed as unknown (claim kept forever for a lead the provider refused).
  it('a 302 is unknown, and a 400 whose body cannot be read is still not_sent', async () => {
    live(); vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 302 })))
    expect(await send()).toMatchObject({ ok: false, delivery: 'unknown' })
    const broken = { ok: false, status: 400, text: () => Promise.reject(new Error('socket closed')) }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(broken))
    expect(await send()).toMatchObject({ ok: false, delivery: 'not_sent' })
  })
  it('disabled and unconfigured are not_sent', async () => {
    expect(await send()).toMatchObject({ ok: false, delivery: 'not_sent' })
    settings.sms_enabled = 'true'
    expect(await send()).toMatchObject({ ok: false, delivery: 'not_sent' })
  })
  it('smsFailureDelivery: no cause, abort and non-errors are unknown', () => {
    expect(smsFailureDelivery(new Error('x'))).toBe('unknown')
    expect(smsFailureDelivery(new DOMException('aborted', 'AbortError'))).toBe('unknown')
    expect(smsFailureDelivery('boom')).toBe('unknown')
    expect(smsFailureDelivery(fetchError('ENOTFOUND'))).toBe('not_sent')
  })
})
