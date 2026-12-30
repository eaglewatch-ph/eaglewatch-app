import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Env handling follows lib/notifications/email-pause-enforcement.test.ts (vi.stubEnv / vi.unstubAllEnvs).
const fetchMock = vi.fn()
const logMock = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/lib/notifications/email-pause', () => ({ isEmailGloballyPaused: async () => false }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: logMock }))
vi.mock('@/lib/notifications/resend-limiter', () => ({ fetchResendWithRetry: (...a: unknown[]) => fetchMock(...a) }))
vi.mock('@/lib/critical-incidents/incident-email-template', () => ({
  buildIncidentEmailHtml: () => '<p/>', buildIncidentEmailSubject: () => 'subj',
}))

import { sendIncidentEmail } from './email'
import { CI_EMAIL_SEND_INDETERMINATE } from '@/lib/critical-incidents/status-transition'

const payload = { recipientEmails: ['a@x.ph'], riskCategory: 'low', incidentDate: '2026-10-05', locationName: 'X' } as unknown as Parameters<typeof sendIncidentEmail>[0]
beforeEach(() => { fetchMock.mockReset(); logMock.mockClear() })
afterEach(() => { vi.unstubAllEnvs() })

describe('sendIncidentEmail delivery gate', () => {
  it('flag off → explicit unsent result, no provider call', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false'); vi.stubEnv('RESEND_API_KEY', 'k')
    expect(await sendIncidentEmail(payload)).toEqual({ ok: false, error: 'Email notifications disabled by feature flag' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('no key → explicit unsent result, never ok:true', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true'); vi.stubEnv('RESEND_API_KEY', '')
    expect(await sendIncidentEmail(payload)).toEqual({ ok: false, error: 'Email provider not configured (RESEND_API_KEY missing)' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(logMock).not.toHaveBeenCalled()
  })
  it('flag on + key → sends', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true'); vi.stubEnv('RESEND_API_KEY', 'k')
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: 'm1' }) })
    expect(await sendIncidentEmail(payload)).toEqual({ ok: true, providerMessageId: 'm1' })
  })
  it('R1-B2: a provider TIMEOUT on a claimed send is indeterminate (it may have been accepted); any other thrown error is a plain failure', async () => {
    // Catches: a timeout after the provider accepted the mail being reported as a failure (the review rolled back, the client emailed twice).
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true'); vi.stubEnv('RESEND_API_KEY', 'k')
    const claimed = { ...payload, notAfter: Date.now() + 60_000 }
    fetchMock.mockRejectedValue(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))
    expect(await sendIncidentEmail(claimed)).toEqual({ ok: false, error: CI_EMAIL_SEND_INDETERMINATE, indeterminate: true })
    fetchMock.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'))
    expect(await sendIncidentEmail(claimed)).toEqual({ ok: false, error: 'getaddrinfo ENOTFOUND' })
  })
  it('R2-B1: a socket reset/close after the request went out (undici "fetch failed") is indeterminate; a refused connection or DNS miss stays a plain failure', async () => {
    // Catches: the provider accepting the mail, the connection dropping before the reply, and the review being rolled back and re-sent as a duplicate.
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true'); vi.stubEnv('RESEND_API_KEY', 'k')
    const claimed = { ...payload, notAfter: Date.now() + 60_000 }
    const fetchFailed = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) })
    for (const code of ['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']) {
      fetchMock.mockRejectedValue(fetchFailed(code))
      expect(await sendIncidentEmail(claimed)).toEqual({ ok: false, error: CI_EMAIL_SEND_INDETERMINATE, indeterminate: true })
    }
    for (const code of ['ENOTFOUND', 'ECONNREFUSED']) {
      fetchMock.mockRejectedValue(fetchFailed(code))
      expect(await sendIncidentEmail(claimed)).toEqual({ ok: false, error: 'fetch failed' })
    }
  })
  it('R2-B3: a non-2xx answer whose error body stalls (read times out) is still the definite Resend <status> failure, not indeterminate', async () => {
    // Catches: a rejected send (HTTP 422) reported as "maybe sent", so a review that was never emailed stays Reviewed & Emailed.
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true'); vi.stubEnv('RESEND_API_KEY', 'k')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    fetchMock.mockResolvedValue({ ok: false, status: 422, text: async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) } })
    expect(await sendIncidentEmail({ ...payload, notAfter: Date.now() + 60_000 })).toEqual({ ok: false, error: 'Resend 422: request rejected' })
    err.mockRestore()
  })
  it('#3015: a claimed send answered 502/503/504 is indeterminate (the upstream may have queued it), whether the error body reads or stalls', async () => {
    // Catches: a gateway timeout on an email the provider had already accepted being reported as a definite failure, so the review rolls back to Resolved and re-sending uses a fresh idempotency key (duplicate client email).
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true'); vi.stubEnv('RESEND_API_KEY', 'k')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const claimed = { ...payload, notAfter: Date.now() + 60_000 }
    for (const status of [502, 503, 504]) {
      fetchMock.mockResolvedValue({ ok: false, status, text: async () => 'upstream timed out' })
      expect(await sendIncidentEmail(claimed)).toEqual({ ok: false, error: CI_EMAIL_SEND_INDETERMINATE, indeterminate: true })
    }
    fetchMock.mockResolvedValue({ ok: false, status: 504, text: async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) } })
    expect(await sendIncidentEmail(claimed)).toEqual({ ok: false, error: CI_EMAIL_SEND_INDETERMINATE, indeterminate: true })
    expect(logMock).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', error: CI_EMAIL_SEND_INDETERMINATE }))
    err.mockRestore()
  })
  it('#3015: a claimed 422/400/401 and an unclaimed 504 stay definite failures', async () => {
    // Catches: the indeterminate widening swallowing real provider rejections (review stays Reviewed & Emailed with nothing sent) or unclaimed sends, which have no claim to keep.
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true'); vi.stubEnv('RESEND_API_KEY', 'k')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const status of [400, 401, 422]) {
      fetchMock.mockResolvedValue({ ok: false, status, text: async () => 'rejected' })
      expect(await sendIncidentEmail({ ...payload, notAfter: Date.now() + 60_000 })).toEqual({ ok: false, error: `Resend ${status}: rejected` })
    }
    fetchMock.mockResolvedValue({ ok: false, status: 504, text: async () => 'upstream timed out' })
    expect(await sendIncidentEmail(payload)).toEqual({ ok: false, error: 'Resend 504: upstream timed out' })
    err.mockRestore()
  })
  it('passes idempotencyKey as the Idempotency-Key header (and omits the header without one)', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true'); vi.stubEnv('RESEND_API_KEY', 'k')
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: 'm1' }) })
    await sendIncidentEmail({ ...payload, idempotencyKey: 'ci-review/i1/2026-10-06T01:00:00.000Z' })
    expect(fetchMock.mock.calls[0][1].headers['Idempotency-Key']).toBe('ci-review/i1/2026-10-06T01:00:00.000Z')
    await sendIncidentEmail(payload)
    expect(fetchMock.mock.calls[1][1].headers).not.toHaveProperty('Idempotency-Key')
  })
})

describe('sendIncidentEmail attachments', () => {
  // Failure caught: the body shows `cid:` images but the request carries no files, so the reader sees broken pictures.
  it('posts the attachments with the message', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true'); vi.stubEnv('RESEND_API_KEY', 'k')
    fetchMock.mockResolvedValue(new Response('{"id":"m1"}', { status: 200 }))
    const attachments = [{ filename: 'incident-photo-1.jpg', content: 'AAAA', content_type: 'image/jpeg', content_id: 'incident-photo-1' }]
    await sendIncidentEmail({ ...payload, attachments })
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).attachments).toEqual(attachments)
  })
})

