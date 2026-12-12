import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock via the @ alias so the single resolved module is mocked for BOTH importers
// (lib/notifications/email.ts imports './email-pause', lib/email.ts imports the @ alias —
// they resolve to the same file; mocking the alias covers both).
vi.mock('@/lib/notifications/email-pause', () => ({ isEmailGloballyPaused: vi.fn() }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: vi.fn(), classifySuppressReason: () => null }))
const { isEmailGloballyPaused } = await import('@/lib/notifications/email-pause')
const { logEmailSend } = await import('@/lib/notifications/email-log')
const { sendEmail } = await import('@/lib/notifications/email')
const { sendIncidentEmail } = await import('@/lib/email')
const { outboxOutcome } = await import('@/lib/notifications/outbox-outcome')

const fetchMock = vi.fn(async () => ({ ok: true, text: async () => '' }) as any)

beforeEach(() => {
  vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
  vi.stubEnv('RESEND_API_KEY', 'test_key')
  vi.stubEnv('NODE_ENV', 'test')
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockClear()
  ;(isEmailGloballyPaused as any).mockReset()
  ;(logEmailSend as any).mockClear()
})

describe('sendEmail pause enforcement', () => {
  it('blocks when paused (marked as a deliberate suppression so the outbox stamps it)', async () => {
    ;(isEmailGloballyPaused as any).mockResolvedValue(true)
    const r = await sendEmail({ to: 'a@b.com', subject: 's', html: 'h' })
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/paused/i), suppressed: 'paused' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('ignorePause bypasses the pause', async () => {
    ;(isEmailGloballyPaused as any).mockResolvedValue(true)
    const r = await sendEmail({ to: 'a@b.com', subject: 's', html: 'h', ignorePause: true })
    expect(r).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})

// #2158: with no RESEND_API_KEY (a dev box) the stub returned a plain failure, so the outbox kept the row unstamped and the licence
// sweep reported 'retry' on every run, forever. A missing key is a deliberate skip, like a pause.
describe('sendEmail with no RESEND_API_KEY', () => {
  it('is a deliberate skip the outbox stamps (not a failure it retries), and sends nothing', async () => {
    vi.stubEnv('RESEND_API_KEY', '')
    ;(isEmailGloballyPaused as any).mockResolvedValue(false)
    const r = await sendEmail({ to: 'recipient+synthetic@example.test', subject: 's', html: 'h' })
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/RESEND_API_KEY/), suppressed: 'no_email_key' })
    expect(outboxOutcome(r)).toEqual({ stamp: true, bucket: 'skipped' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('a default dev box (flag AND key both unset) is also a deliberate skip, not a retry', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', '')
    vi.stubEnv('RESEND_API_KEY', '')
    ;(isEmailGloballyPaused as any).mockResolvedValue(false)
    const r = await sendEmail({ to: 'recipient+synthetic@example.test', subject: 's', html: 'h' })
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/RESEND_API_KEY/), suppressed: 'no_email_key' })
    expect(outboxOutcome(r)).toEqual({ stamp: true, bucket: 'skipped' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('in production a lost key stays a plain failure (not suppressed), so the outbox retries instead of silently dropping live email', async () => {
    vi.stubEnv('RESEND_API_KEY', '')
    vi.stubEnv('NODE_ENV', 'production')
    ;(isEmailGloballyPaused as any).mockResolvedValue(false)
    const r = await sendEmail({ to: 'recipient+synthetic@example.test', subject: 's', html: 'h' })
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/RESEND_API_KEY/) })
    expect(outboxOutcome(r)).toEqual({ stamp: false, bucket: 'failed' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('sendIncidentEmail pause enforcement', () => {
  const base = {
    recipientEmails: ['a@b.com'], riskCategory: 'HIGH', incidentDate: '2026-06-26',
    locationName: 'X', saName: 'Y', summaryText: 'z', reportUrl: 'http://x',
  }
  it('blocks when paused', async () => {
    ;(isEmailGloballyPaused as any).mockResolvedValue(true)
    const r = await sendIncidentEmail(base)
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/paused/i)
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('ignorePause bypasses', async () => {
    ;(isEmailGloballyPaused as any).mockResolvedValue(true)
    const r = await sendIncidentEmail({ ...base, ignorePause: true })
    expect(r.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})

describe('sendEmail → email-log', () => {
  it('logs status=suppressed reason=paused when paused', async () => {
    ;(isEmailGloballyPaused as any).mockResolvedValue(true)
    await sendEmail({ to: 'a@b.com', subject: 's', html: 'h', log: { source: 'admin', kind: 'k' } })
    expect(logEmailSend).toHaveBeenCalledWith(expect.objectContaining({ status: 'suppressed', reason: 'paused', source: 'admin', kind: 'k' }))
  })
  it('logs status=sent on a successful send', async () => {
    ;(isEmailGloballyPaused as any).mockResolvedValue(false)
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'msg_1' }), text: async () => '' } as any)
    await sendEmail({ to: 'a@b.com', subject: 's', html: 'h' })
    expect(logEmailSend).toHaveBeenCalledWith(expect.objectContaining({ status: 'sent', providerMessageId: 'msg_1' }))
  })
  it('logs status=failed on a Resend error', async () => {
    ;(isEmailGloballyPaused as any).mockResolvedValue(false)
    fetchMock.mockResolvedValueOnce({ ok: false, status: 401, text: async () => 'bad key' } as any)
    await sendEmail({ to: 'a@b.com', subject: 's', html: 'h' })
    expect(logEmailSend).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }))
  })
  it('does NOT log when disabled by the feature flag', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false')
    await sendEmail({ to: 'a@b.com', subject: 's', html: 'h' })
    expect(logEmailSend).not.toHaveBeenCalled()
  })
})

describe('sendIncidentEmail → email-log', () => {
  const base = {
    recipientEmails: ['a@b.com'], riskCategory: 'HIGH', incidentDate: '2026-06-26',
    locationName: 'X', saName: 'Y', summaryText: 'z', reportUrl: 'http://x',
  }
  it('logs status=sent (source=incident) on a successful send', async () => {
    ;(isEmailGloballyPaused as any).mockResolvedValue(false)
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'msg_inc' }), text: async () => '' } as any)
    await sendIncidentEmail(base)
    expect(logEmailSend).toHaveBeenCalledWith(expect.objectContaining({ source: 'incident', status: 'sent', providerMessageId: 'msg_inc' }))
  })
  it('logs status=failed (source=incident) on a Resend error', async () => {
    ;(isEmailGloballyPaused as any).mockResolvedValue(false)
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'boom' } as any)
    await sendIncidentEmail(base)
    expect(logEmailSend).toHaveBeenCalledWith(expect.objectContaining({ source: 'incident', status: 'failed' }))
  })
})

// Staging (docs: lib/staging): the sink sits FIRST, before the flag and key checks. The staging env has the flag off and no
// Resend key, so without the sink every notification would come back as a failure and the incident UI would show "not sent".
describe('staging email sink', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ENV', 'staging')
    vi.stubEnv('VERCEL_TARGET_ENV', 'staging')
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false')
    vi.stubEnv('RESEND_API_KEY', '')
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('sendEmail reports success, sends nothing and logs only the constant sink line', async () => {
    // Catches: staging reaching Resend, or every staging notification looking like a failure (and being retried forever).
    const r = await sendEmail({ to: 'person@example.test', subject: 's', html: 'h', log: { source: 'admin', kind: 'k' } })
    expect(r).toEqual({ ok: true })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(logEmailSend).not.toHaveBeenCalled()
    expect(console.log).toHaveBeenCalledWith('[email sink] staging', { source: 'admin', kind: 'k' })
  })

  it('sendIncidentEmail reports success (so the incident UI shows sent) and sends nothing', async () => {
    const r = await sendIncidentEmail({
      recipientEmails: ['person@example.test'], riskCategory: 'HIGH', incidentDate: '2026-06-26',
      locationName: 'X', saName: 'Y', summaryText: 'z', reportUrl: 'http://x', kind: 'incident.report',
    })
    expect(r).toEqual({ ok: true })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(logEmailSend).not.toHaveBeenCalled()
  })
})
