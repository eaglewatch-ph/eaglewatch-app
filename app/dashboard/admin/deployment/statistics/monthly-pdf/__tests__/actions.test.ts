// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Synthetic data only. The build, the mailer and the throttle are mocked: the action's own job is the gate, the input checks,
// the recipient (the caller's own address), the cooldown and the fixed texts.
const h = vi.hoisted(() => ({
  requireAdminSection: vi.fn(),
  gate: vi.fn(),
  buildMonthlyPdf: vi.fn(),
  sendEmail: vi.fn(),
  claimEmailThrottle: vi.fn(),
  releaseEmailThrottle: vi.fn(),
  logAuditEvent: vi.fn(),
  profileEmail: { data: { email: 'admin@example.test' } as { email: string | null } | null, error: null as unknown },
  profileEq: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.requireAdminSection }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-11-11T02:30:00Z'),
  getRequestTodayPHT: () => '2026-11-11',
}))
vi.mock('@/lib/deployment-stats/monthly-pdf-build', async (orig) => ({
  ...(await orig<typeof import('@/lib/deployment-stats/monthly-pdf-build')>()),
  buildMonthlyPdf: h.buildMonthlyPdf,
}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
vi.mock('@/lib/notifications/email-throttle', () => ({
  claimEmailThrottle: h.claimEmailThrottle,
  releaseEmailThrottle: h.releaseEmailThrottle,
  throttleClaimKey: (s: string, k: string, e: string) => `throttle:${s}:${k}:${e.trim().toLowerCase()}`,
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: h.gate,
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `limited:${name}`, retryAfter: 60 }),
}))
vi.mock('@/lib/audit-log', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit-log')>()),
  logAuditEvent: h.logAuditEvent,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: (...a: unknown[]) => { h.profileEq(...a); return { maybeSingle: async () => h.profileEmail } } }) }),
  }),
}))

import { emailMonthlyPdfToMe } from '../actions'

const PDF = { ok: true as const, buffer: Buffer.from('%PDF-synthetic'), filename: 'deployment-statistics-2026-10.pdf' }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.requireAdminSection.mockResolvedValue({ isAdmin: true, userId: 'user-1' })
  h.gate.mockResolvedValue({ allowed: true })
  h.profileEmail.data = { email: 'Admin@Example.test' }
  h.profileEmail.error = null
  h.claimEmailThrottle.mockResolvedValue(true)
  h.buildMonthlyPdf.mockResolvedValue(PDF)
  h.sendEmail.mockResolvedValue({ ok: true })
  h.logAuditEvent.mockResolvedValue(undefined)
})

describe('emailMonthlyPdfToMe: per-user rate limit', () => {
  it('gates stats_email_self per user, after the authorization', async () => {
    await emailMonthlyPdfToMe({ month: '2026-10', dept: null })
    expect(h.gate).toHaveBeenCalledWith('stats_email_self', 'user:user-1', expect.objectContaining({ userId: 'user-1' }))
  })

  it('a denied gate answers the fixed limit text: no profile read, no throttle claim, no build, no send', async () => {
    h.gate.mockResolvedValue({ allowed: false, retryAfter: 60 })
    expect(await emailMonthlyPdfToMe({ month: '2026-10', dept: null })).toEqual({ error: 'limited:stats_email_self' })
    expect(h.profileEq).not.toHaveBeenCalled()
    expect(h.claimEmailThrottle).not.toHaveBeenCalled()
    expect(h.buildMonthlyPdf).not.toHaveBeenCalled()
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it('an authorization denial throws before the gate is consulted', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: false, userId: 'user-2' })
    await expect(emailMonthlyPdfToMe({ month: '2026-10', dept: null })).rejects.toThrow()
    expect(h.gate).not.toHaveBeenCalled()
  })
})

describe('emailMonthlyPdfToMe', () => {
  it('throws for a classified non-admin, before any read', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: false, userId: 'user-2' })
    await expect(emailMonthlyPdfToMe({ month: '2026-10', dept: null })).rejects.toThrow()
    expect(h.requireAdminSection).toHaveBeenCalledWith('deployment')
    expect(h.profileEq).not.toHaveBeenCalled()
    expect(h.buildMonthlyPdf).not.toHaveBeenCalled()
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it('lets the section gate throw through', async () => {
    h.requireAdminSection.mockRejectedValue(new Error('NEXT_REDIRECT'))
    await expect(emailMonthlyPdfToMe({ month: '2026-10', dept: null })).rejects.toThrow('NEXT_REDIRECT')
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it.each(['2025-12', '2026-12', 'x', '2026-13', ''])('fixed month text for month=%s, no claim, no build, no send', async (m) => {
    const res = await emailMonthlyPdfToMe({ month: m, dept: null })
    expect(res).toEqual({ error: 'Choose a month from January 2026 to this month.' })
    expect(h.claimEmailThrottle).not.toHaveBeenCalled()
    expect(h.buildMonthlyPdf).not.toHaveBeenCalled()
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it('a non-string month is the same fixed text', async () => {
    const res = await emailMonthlyPdfToMe({ month: undefined as unknown as string, dept: null })
    expect(res).toEqual({ error: 'Choose a month from January 2026 to this month.' })
  })

  it.each(['finance', 'HR', '__proto__'])('fixed department text for dept=%s, no send', async (d) => {
    const res = await emailMonthlyPdfToMe({ month: '2026-10', dept: d })
    expect(res).toEqual({ error: 'Choose a department from the list.' })
    expect(h.buildMonthlyPdf).not.toHaveBeenCalled()
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it('sends ONLY to the caller\'s own address, with the PDF attached, and records it', async () => {
    const res = await emailMonthlyPdfToMe({ month: '2026-10', dept: 'hr' })
    expect(res).toEqual({ ok: true, data: { to: 'self' } })
    expect(h.profileEq).toHaveBeenCalledWith('id', 'user-1')
    expect(h.buildMonthlyPdf).toHaveBeenCalledWith(expect.objectContaining({ month: '2026-10', dept: 'hr', today: '2026-11-11' }))
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
    const args = h.sendEmail.mock.calls[0][0]
    expect(args.to).toBe('Admin@Example.test')
    expect(args.subject).toBe('Deployment statistics: October 2026')
    expect(args.attachments).toEqual([{ filename: 'deployment-statistics-2026-10.pdf', content: PDF.buffer.toString('base64') }])
    expect(args.html).toContain('October 2026')
    expect(args.log).toEqual({
      source: 'admin', kind: 'deployment_stats.monthly_pdf', resourceType: 'deployment_stats_monthly_pdf', resourceId: '2026-10:hr',
    })
    expect(h.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'deployment_stats.monthly_pdf_emailed', resourceType: 'deployment_stats_monthly_pdf', resourceId: '2026-10:hr',
    }))
    expect(JSON.stringify(h.logAuditEvent.mock.calls[0][0])).not.toContain('example.test')
  })

  it('resource id is the month alone for the whole report', async () => {
    await emailMonthlyPdfToMe({ month: '2026-10', dept: null })
    expect(h.sendEmail.mock.calls[0][0].log.resourceId).toBe('2026-10')
  })

  it('claims a 10-minute throttle keyed on the caller\'s address', async () => {
    await emailMonthlyPdfToMe({ month: '2026-10', dept: null })
    expect(h.claimEmailThrottle).toHaveBeenCalledWith('throttle:admin:deployment_stats.monthly_pdf:admin@example.test', 600)
  })

  it('refuses inside the cooldown: no build, no send', async () => {
    h.claimEmailThrottle.mockResolvedValue(false)
    const res = await emailMonthlyPdfToMe({ month: '2026-10', dept: null })
    expect(res).toEqual({ error: 'You asked for a copy a moment ago. Try again in a few minutes.' })
    expect(h.buildMonthlyPdf).not.toHaveBeenCalled()
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(h.releaseEmailThrottle).not.toHaveBeenCalled()
  })

  it.each([null, ''])('an account without an address (%j) gets the fixed text, no claim', async (email) => {
    h.profileEmail.data = { email }
    const res = await emailMonthlyPdfToMe({ month: '2026-10', dept: null })
    expect(res).toEqual({ error: 'Your account has no email address.' })
    expect(h.claimEmailThrottle).not.toHaveBeenCalled()
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it('a paused mailer says so and gives the slot back', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Email paused (master switch)', suppressed: 'paused' })
    const res = await emailMonthlyPdfToMe({ month: '2026-10', dept: null })
    expect(res).toEqual({ error: 'Email sending is paused right now.' })
    expect(h.releaseEmailThrottle).toHaveBeenCalledWith('throttle:admin:deployment_stats.monthly_pdf:admin@example.test')
    expect(h.logAuditEvent).not.toHaveBeenCalled()
  })

  it('any other send failure is the fixed retry text (never the provider text) and gives the slot back', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: secret provider detail' })
    const res = await emailMonthlyPdfToMe({ month: '2026-10', dept: null })
    expect(res).toEqual({ error: "Couldn't send the PDF. Try again in a minute." })
    expect(h.releaseEmailThrottle).toHaveBeenCalledTimes(1)
    expect(h.logAuditEvent).not.toHaveBeenCalled()
  })

  it('a build that throws is the fixed retry text and gives the slot back', async () => {
    h.buildMonthlyPdf.mockRejectedValue(new Error('db exploded'))
    const res = await emailMonthlyPdfToMe({ month: '2026-10', dept: null })
    expect(res).toEqual({ error: "Couldn't send the PDF. Try again in a minute." })
    expect(h.releaseEmailThrottle).toHaveBeenCalledTimes(1)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it('a profile read error is the fixed retry text, no send', async () => {
    h.profileEmail.data = null
    h.profileEmail.error = { message: 'boom' }
    const res = await emailMonthlyPdfToMe({ month: '2026-10', dept: null })
    expect(res).toEqual({ error: "Couldn't send the PDF. Try again in a minute." })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it('a PDF over 3 MB is not emailed', async () => {
    h.buildMonthlyPdf.mockResolvedValue({ ...PDF, buffer: Buffer.alloc(3 * 1024 * 1024 + 1) })
    const res = await emailMonthlyPdfToMe({ month: '2026-10', dept: null })
    expect(res).toEqual({ error: 'The PDF is too large to email; download it instead.' })
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(h.releaseEmailThrottle).toHaveBeenCalledTimes(1)
  })
})
