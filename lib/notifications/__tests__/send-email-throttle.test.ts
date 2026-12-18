import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const claimMock = vi.fn()
const releaseMock = vi.fn()
const logMock = vi.fn()
const metaMock = vi.fn()
const severityMock = vi.fn()
const sentTodayMock = vi.fn()
const noteMock = vi.fn()
vi.mock('server-only', () => ({}))
vi.mock('../email-throttle', async (orig) => ({
  ...(await orig()) as object,
  claimEmailThrottle: (...a: unknown[]) => claimMock(...a),
  releaseEmailThrottle: (...a: unknown[]) => releaseMock(...a),
}))
vi.mock('../email-log', () => ({ logEmailSend: (...a: unknown[]) => logMock(...a) }))
vi.mock('../email-pause', () => ({ isEmailGloballyPaused: async () => false }))
vi.mock('../registry', () => ({
  getNotificationMeta: (...a: unknown[]) => metaMock(...a),
  getRegisteredSeverity: (...a: unknown[]) => severityMock(...a),
}))
// The thresholds stay real; only today's count (a DB read) is faked.
vi.mock('../email-daily-usage', async (orig) => ({
  ...(await orig()) as object,
  getEmailsSentToday: (...a: unknown[]) => sentTodayMock(...a),
  noteEmailsAccepted: (...a: unknown[]) => noteMock(...a),
}))

import { sendEmail } from '../email'

const ARGS = { to: 'a@b.ph', subject: 's', html: '<p/>', throttle: { source: 'personal' as const, kind: 'arrival_soundoff_overdue' } }
const CLAIM_KEY = 'throttle:personal:arrival_soundoff_overdue:a@b.ph'

describe('sendEmail throttle', () => {
  beforeEach(() => {
    claimMock.mockReset(); releaseMock.mockReset(); logMock.mockReset(); metaMock.mockReset()
    severityMock.mockReset().mockResolvedValue(null); sentTodayMock.mockReset().mockResolvedValue(0); noteMock.mockReset()
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', 'k')
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ id: 'msg1' }) })))
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it('denied claim → suppressed result + throttled log row, NO fetch, release NOT called', async () => {
    metaMock.mockResolvedValue({ email_throttle_seconds: 14400 })
    claimMock.mockResolvedValue(false)
    const r = await sendEmail(ARGS)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.suppressed).toBe('throttled')
    expect(logMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'suppressed', reason: 'throttled' }))
    expect(fetch).not.toHaveBeenCalled()
    expect(releaseMock).not.toHaveBeenCalled()
  })
  it('granted claim → sends normally, release NOT called', async () => {
    metaMock.mockResolvedValue({ email_throttle_seconds: 14400 })
    claimMock.mockResolvedValue(true)
    const r = await sendEmail(ARGS)
    expect(r.ok).toBe(true)
    expect(claimMock).toHaveBeenCalledWith('throttle:personal:arrival_soundoff_overdue:a@b.ph', 14400)
    expect(fetch).toHaveBeenCalled()
    expect(releaseMock).not.toHaveBeenCalled()
  })
  it('null throttle column → no claim RPC at all', async () => {
    metaMock.mockResolvedValue({ email_throttle_seconds: null })
    const r = await sendEmail(ARGS)
    expect(r.ok).toBe(true)
    expect(claimMock).not.toHaveBeenCalled()
  })
  it('no throttle arg → no registry lookup', async () => {
    const r = await sendEmail({ to: 'a@b.ph', subject: 's', html: '<p/>' })
    expect(r.ok).toBe(true)
    expect(metaMock).not.toHaveBeenCalled()
  })

  // F2 (review): a granted claim burned by a failed send must be released,
  // or the retry hits the now-DENIED claim, gets suppressed as 'throttled',
  // and the outbox stamps it as delivered — the email is dropped forever
  // without ever actually sending.
  it('granted claim + fetch throws → ok:false WITHOUT suppressed, release called with the claim key', async () => {
    metaMock.mockResolvedValue({ email_throttle_seconds: 14400 })
    claimMock.mockResolvedValue(true)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
    const r = await sendEmail(ARGS)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.suppressed).toBeUndefined()
    expect(releaseMock).toHaveBeenCalledWith(CLAIM_KEY)
  })
  it('granted claim + res.ok false (provider error) → ok:false, release called with the claim key', async () => {
    metaMock.mockResolvedValue({ email_throttle_seconds: 14400 })
    claimMock.mockResolvedValue(true)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, text: async () => 'boom' })))
    const r = await sendEmail(ARGS)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.suppressed).toBeUndefined()
    expect(releaseMock).toHaveBeenCalledWith(CLAIM_KEY)
  })
})

// Parity with sendIncidentEmail (lib/email.incident-gate.test.ts): a flag-off or
// no-key environment writes NO email_send_log row — only paused / throttled get a
// 'suppressed' row. Both paths are pinned to the same rule.
describe('sendEmail delivery gate writes no email_send_log row', () => {
  beforeEach(() => { logMock.mockReset(); vi.stubGlobal('fetch', vi.fn()) })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })
  // Owner ruling 2026-12-18: an email-off send is a DELIBERATE skip. Without `suppressed`, a cursor-advancing cron read it as a real failure on
  // every run (its delivery assertion threw, the cursor never moved) and the whole backlog went out when the flag was switched on.
  it('flag off → explicit unsent result marked suppressed (a deliberate skip), no provider call, no log row', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false'); vi.stubEnv('RESEND_API_KEY', 'k')
    expect(await sendEmail(ARGS)).toEqual({ ok: false, error: 'Email notifications disabled by feature flag', suppressed: 'email_disabled' })
    expect(fetch).not.toHaveBeenCalled()
    expect(logMock).not.toHaveBeenCalled()
  })
  it('no key → explicit unsent result, no provider call, no log row', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true'); vi.stubEnv('RESEND_API_KEY', '')
    expect(await sendEmail(ARGS)).toEqual({ ok: false, error: 'Email provider not configured (RESEND_API_KEY missing)', suppressed: 'no_email_key' })
    expect(fetch).not.toHaveBeenCalled()
    expect(logMock).not.toHaveBeenCalled()
  })
})

// Daily reserve (#3093): Resend's per-UTC-day quota. Low kinds are dropped from 100 of 200, medium from 150; high, critical,
// kinds with no registry row and diagnostic sends are never dropped.
describe('sendEmail daily reserve', () => {
  const LOW = { to: 'a@b.ph', subject: 's', html: '<p/>', throttle: { source: 'personal' as const, kind: 'accessibility_overdue_nudge' } }
  beforeEach(() => {
    claimMock.mockReset(); releaseMock.mockReset(); logMock.mockReset(); metaMock.mockReset().mockResolvedValue({ email_throttle_seconds: null })
    severityMock.mockReset(); sentTodayMock.mockReset(); noteMock.mockReset()
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', 'k')
    vi.stubEnv('EMAIL_DAILY_LIMIT', '')
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ id: 'msg1' }) })))
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it('low kind at 100 of 200 is dropped, logged daily_reserve, no fetch (bulk reminders cannot use up the day)', async () => {
    severityMock.mockResolvedValue('low'); sentTodayMock.mockResolvedValue(100)
    const r = await sendEmail(LOW)
    expect(r).toEqual({ ok: false, error: 'Email held: daily limit reserved for important email', suppressed: 'daily_reserve' })
    expect(logMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'suppressed', reason: 'daily_reserve' }))
    expect(fetch).not.toHaveBeenCalled()
    expect(claimMock).not.toHaveBeenCalled()
  })
  it('low kind at 99 still sends and the accepted send is counted', async () => {
    severityMock.mockResolvedValue('low'); sentTodayMock.mockResolvedValue(99)
    expect((await sendEmail(LOW)).ok).toBe(true)
    expect(noteMock).toHaveBeenCalledWith(1, expect.any(Date))
  })
  it('high kind at 199 still sends (an important alert is never held)', async () => {
    severityMock.mockResolvedValue('high'); sentTodayMock.mockResolvedValue(199)
    expect((await sendEmail(LOW)).ok).toBe(true)
    expect(sentTodayMock).not.toHaveBeenCalled()
  })
  it('medium kind sends at 120 and is dropped at 150', async () => {
    severityMock.mockResolvedValue('medium')
    sentTodayMock.mockResolvedValue(120)
    expect((await sendEmail(LOW)).ok).toBe(true)
    sentTodayMock.mockResolvedValue(150)
    const r = await sendEmail(LOW)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.suppressed).toBe('daily_reserve')
  })
  it('a kind with no registry row is not held at 199 (customer proposal emails are never dropped)', async () => {
    severityMock.mockResolvedValue(null); sentTodayMock.mockResolvedValue(199)
    expect((await sendEmail({ to: 'c@d.ph', subject: 's', html: '<p/>', log: { source: 'website', kind: 'website.proposal_sent' } })).ok).toBe(true)
    expect(sentTodayMock).not.toHaveBeenCalled()
  })
  it('a send with no kind is never held and reads nothing', async () => {
    sentTodayMock.mockResolvedValue(199)
    expect((await sendEmail({ to: 'a@b.ph', subject: 's', html: '<p/>' })).ok).toBe(true)
    expect(severityMock).not.toHaveBeenCalled()
  })
  it('a diagnostic send (ignorePause) is never held', async () => {
    severityMock.mockResolvedValue('low'); sentTodayMock.mockResolvedValue(199)
    expect((await sendEmail({ ...LOW, ignorePause: true })).ok).toBe(true)
  })
  it('an unreadable usage count fails open and sends', async () => {
    severityMock.mockResolvedValue('low'); sentTodayMock.mockResolvedValue(null)
    expect((await sendEmail(LOW)).ok).toBe(true)
  })
  it('a concurrent burst at 99 of 200 admits ONE low send: the rest are held (in-flight sends count)', async () => {
    severityMock.mockResolvedValue('low'); sentTodayMock.mockResolvedValue(99)
    vi.stubGlobal('fetch', vi.fn(async () => { await new Promise((r) => setTimeout(r, 5)); return { ok: true, json: async () => ({ id: 'm' }) } }))
    const results = await Promise.all(Array.from({ length: 5 }, () => sendEmail(LOW)))
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(results.filter((r) => !r.ok && r.suppressed === 'daily_reserve')).toHaveLength(4)
    expect(fetch).toHaveBeenCalledTimes(1)
  })
  it('a failed send gives its reserved place back, so the next low send is not held for nothing', async () => {
    severityMock.mockResolvedValue('low'); sentTodayMock.mockResolvedValue(99)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, text: async () => 'down' })))
    expect((await sendEmail(LOW)).ok).toBe(false)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ id: 'm' }) })))
    expect((await sendEmail(LOW)).ok).toBe(true)
  })
  // #3110: a send the recipient throttle refuses must not hold the last in-flight slot, or an eligible send is dropped for nothing.
  it('a throttled send near the hold point does not take the last slot from a concurrent eligible send', async () => {
    severityMock.mockResolvedValue('low'); sentTodayMock.mockResolvedValue(99)
    metaMock.mockResolvedValue({ email_throttle_seconds: 14400 })
    claimMock.mockImplementation(async (key: string) => !key.endsWith(':recent@b.ph'))
    const throttled = sendEmail({ ...LOW, to: 'recent@b.ph' })
    const eligible = sendEmail({ ...LOW, to: 'new@b.ph' })
    const [a, b] = await Promise.all([throttled, eligible])
    expect(!a.ok && a.suppressed).toBe('throttled')
    expect(b.ok).toBe(true)
  })
  it('a send held by the daily reserve gives its throttle claim back, so the recipient is not throttled for an email never sent', async () => {
    severityMock.mockResolvedValue('low'); sentTodayMock.mockResolvedValue(100)
    metaMock.mockResolvedValue({ email_throttle_seconds: 14400 })
    claimMock.mockResolvedValue(true)
    const r = await sendEmail(LOW)
    expect(!r.ok && r.suppressed).toBe('daily_reserve')
    expect(releaseMock).toHaveBeenCalledWith('throttle:personal:accessibility_overdue_nudge:a@b.ph')
    expect(fetch).not.toHaveBeenCalled()
  })
  it('EMAIL_DAILY_LIMIT moves the hold point (limit 20 holds low at 10)', async () => {
    vi.stubEnv('EMAIL_DAILY_LIMIT', '20')
    severityMock.mockResolvedValue('low'); sentTodayMock.mockResolvedValue(10)
    const r = await sendEmail(LOW)
    expect(r.ok).toBe(false)
  })
})
