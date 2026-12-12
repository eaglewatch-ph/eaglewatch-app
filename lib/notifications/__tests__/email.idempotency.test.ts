import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('../email-log', () => ({ logEmailSend: vi.fn() }))
vi.mock('../email-pause', () => ({ isEmailGloballyPaused: async () => false }))
vi.mock('../registry', () => ({ getNotificationMeta: vi.fn(), getRegisteredSeverity: async () => null }))

import { sendEmail } from '../email'

const BASE = { to: 'a@b.ph', subject: 's', html: '<p/>' }

function lastCall(): { url: string; init: { headers: Record<string, string>; body: string } } {
  const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
  const [url, init] = calls[calls.length - 1]
  return { url, init }
}

describe('sendEmail envelope options', () => {
  beforeEach(() => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', 'k')
    vi.stubEnv('RESEND_FROM_EMAIL', 'env-from@eaglewatch.test')
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ id: 'msg1' }) })))
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it('idempotencyKey is sent as the Idempotency-Key header', async () => {
    await sendEmail({ ...BASE, idempotencyKey: 'deployment-stats-digest/2026-11-09/owner/u1' })
    expect(lastCall().init.headers['Idempotency-Key']).toBe('deployment-stats-digest/2026-11-09/owner/u1')
  })

  it('without a key there is no Idempotency-Key header', async () => {
    await sendEmail(BASE)
    expect(Object.keys(lastCall().init.headers).map((h) => h.toLowerCase())).not.toContain('idempotency-key')
  })

  it('from defaults to RESEND_FROM_EMAIL and an explicit from overrides it', async () => {
    await sendEmail(BASE)
    expect(JSON.parse(lastCall().init.body).from).toBe('env-from@eaglewatch.test')
    await sendEmail({ ...BASE, from: 'frozen@eaglewatch.test' })
    expect(JSON.parse(lastCall().init.body).from).toBe('frozen@eaglewatch.test')
  })

  it('from falls back to noreply@eaglewatch.app when neither is set', async () => {
    vi.stubEnv('RESEND_FROM_EMAIL', '')
    delete process.env.RESEND_FROM_EMAIL
    await sendEmail(BASE)
    expect(JSON.parse(lastCall().init.body).from).toBe('noreply@eaglewatch.app')
  })

  it('attachments (base64 content) pass through to the provider body; none = no key', async () => {
    const attachments = [{ filename: 'deployment-statistics-2026-10.pdf', content: 'JVBERi0xLjQ=' }]
    await sendEmail({ ...BASE, attachments })
    expect(JSON.parse(lastCall().init.body).attachments).toEqual(attachments)
    await sendEmail(BASE)
    expect(JSON.parse(lastCall().init.body)).not.toHaveProperty('attachments')
  })
})

// h14: the provider error body can echo the address and the subject carries names/areas, so neither reaches a log line.
describe('sendEmail logs carry no address or subject', () => {
  const ADDRESS = 'maria.synthetic@recipient.test'
  const SUBJECT = 'Alpha Gate (Harborview) missed round'
  const args = { to: ADDRESS, subject: SUBJECT, html: '<p/>', log: { source: 'admin', kind: 'x.kind' } }
  const everything = (spies: ReturnType<typeof vi.spyOn>[]) =>
    JSON.stringify(spies.flatMap((s) => s.mock.calls).map((c) => c.map((x: unknown) => (x instanceof Error ? x.message : x))))

  beforeEach(() => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', 'k')
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('a Resend error body that echoes the address: only the status is logged', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 422, text: async () => `invalid recipient ${ADDRESS}` })))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await sendEmail(args)
    expect(res.ok).toBe(false)
    expect(err).toHaveBeenCalledWith('[notifications/email] Resend API error', { status: 422 })
    expect(everything([err])).not.toContain(ADDRESS)
  })

  it('a throwing fetch logs the Error object, never its message string', async () => {
    const boom = new Error(`connect failed for ${ADDRESS}`)
    vi.stubGlobal('fetch', vi.fn(async () => { throw boom }))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await sendEmail(args)
    expect(err).toHaveBeenCalledWith('[notifications/email] fetch failed', { error: boom })
  })

  it('the stub / sink / paused console lines name no address or subject', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false')
    await sendEmail(args)
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', '')
    await sendEmail(args)
    expect(log).toHaveBeenCalled()
    expect(everything([log])).not.toContain(ADDRESS)
    expect(everything([log])).not.toContain('Harborview')
  })
})
