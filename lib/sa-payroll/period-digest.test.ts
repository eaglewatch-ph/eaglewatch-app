// FU-8b: a persistently unreadable SA is skipped + named on the LAST day of the catch-up window; earlier days (and
// "nobody readable" / settings fallback) still throw so a blip is retried and nothing is summarised as 0h.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const todayPHT = vi.fn()
const notifyAdmins = vi.fn()
const readSaPeriods = vi.fn()
const readSaRoster = vi.fn()
const loadLedgers = vi.fn()
const upsert = vi.fn()
let upsertError: { code?: string; message?: string } | null = null

vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => todayPHT() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
// The REAL release rule (releaseCadenceWhenNoEmail) runs over a spied throttle release; only the gate is stubbed.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: vi.fn() }))
const releaseThrottle = vi.fn()
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: vi.fn(), releaseEmailThrottle: (...a: unknown[]) => releaseThrottle(...a) }))
const gate = vi.fn()
vi.mock('@/lib/notifications/digest-cadence', async (orig) => ({ ...(await orig<typeof import('@/lib/notifications/digest-cadence')>()), digestCadenceGate: (...a: unknown[]) => gate(...a) }))
vi.mock('@/lib/sa-payroll/settings', () => ({ getSaPayrollLedgerSettings: async () => ({}) }))
vi.mock('@/lib/sa-payroll/ledger-batch', () => ({ loadSaPayrollLedgersForPeriodChecked: (...a: unknown[]) => loadLedgers(...a) }))
vi.mock('@/lib/sa-payroll/stats', () => ({
  ledgerToKpis: () => ({ workedMins: 480, otMins: 0, idlePct: 0, dayOffCount: 0, coverupCount: 0, openDutyCount: 0 }),
}))
vi.mock('@/lib/sa-payroll/roster', () => ({ readSaRoster: (...a: unknown[]) => readSaRoster(...a) }))
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/periods')>()),
  readSaPeriods: (...a: unknown[]) => readSaPeriods(...a),
}))

import { runSaPayrollPeriodDigest, isFinalDigestAttempt, buildPeriodDigestMessage } from './period-digest'

const PERIOD = { id: 'p1', period_code: '2026-10A', start_date: '2026-10-01', end_date: '2026-10-15' }
const ROSTER = [
  { id: 'sa1', full_name: 'Ana Reyes', user_id: null, permanentOut: false },
  { id: 'sa2', full_name: 'Ben Cruz', user_id: null, permanentOut: false },
]
const sb = {
  from: (table: string) => ({
    select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { enabled: true }, error: null, status: 200 }) }),
      maybeSingle: async () => ({ data: { value: table === 'app_settings' ? '' : undefined }, error: null, status: 200 }) }) }),
    upsert: (...a: unknown[]) => { upsert(...a); return Promise.resolve({ error: upsertError }) },
  }),
} as never

// Only the emailed-occurrence marker may be written on a failed run (#2235); the cursor+marker reset is ONE array upsert.
const cursorWrites = () => upsert.mock.calls.filter((c) => Array.isArray(c[0]))

beforeEach(() => {
  vi.clearAllMocks()
  upsertError = null
  gate.mockResolvedValue({ send: true })
  notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
  readSaPeriods.mockResolvedValue({ ok: true, periods: [PERIOD] })
  readSaRoster.mockResolvedValue({ ok: true, roster: ROSTER })
  loadLedgers.mockResolvedValue({ ledgers: new Map([['sa1', {}], ['sa2', {}]]), incompleteSaIds: [], settingsFallback: false })
})

describe('isFinalDigestAttempt', () => {
  it('is false until end + lookback days, true from then', () => {
    expect(isFinalDigestAttempt(PERIOD, '2026-10-17')).toBe(false)
    expect(isFinalDigestAttempt(PERIOD, '2026-10-18')).toBe(true)
  })
})

describe('runSaPayrollPeriodDigest — unreadable SAs (FU-8b)', () => {
  it('first days of the window: an incomplete SA still throws (retry), nothing sent, cursor untouched', async () => {
    todayPHT.mockReturnValue('2026-10-16')
    loadLedgers.mockResolvedValue({ ledgers: new Map(), incompleteSaIds: ['sa2'], settingsFallback: false })
    await expect(runSaPayrollPeriodDigest(sb)).rejects.toThrow('SA ledger read incomplete')
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(cursorWrites()).toHaveLength(0)
  })
  it('final day: the persistently unreadable SA is skipped + named, others digested, run degraded, cursor advances', async () => {
    todayPHT.mockReturnValue('2026-10-18')
    loadLedgers.mockResolvedValue({ ledgers: new Map([['sa1', {}]]), incompleteSaIds: ['sa2'], settingsFallback: false })
    const out = await runSaPayrollPeriodDigest(sb)
    expect(out).toMatchObject({ fired: true, saCount: 1, uncheckedCount: 1, degraded: true })
    const sent = notifyAdmins.mock.calls[0][0]
    expect(sent.body).toContain("Couldn't check: Ben Cruz")
    expect(sent.body).toContain('Ana Reyes — worked')
    expect(sent.body).not.toMatch(/Ben Cruz — worked/)
    expect(cursorWrites().length).toBeGreaterThan(0)
  })
  it('final day but EVERY SA unreadable → still throws (nothing to digest)', async () => {
    todayPHT.mockReturnValue('2026-10-18')
    loadLedgers.mockResolvedValue({ ledgers: new Map(), incompleteSaIds: ['sa1', 'sa2'], settingsFallback: false })
    await expect(runSaPayrollPeriodDigest(sb)).rejects.toThrow('SA ledger read incomplete')
    expect(notifyAdmins).not.toHaveBeenCalled()
  })
  it('final day with a settings fallback → still throws (every SA computed from default thresholds)', async () => {
    todayPHT.mockReturnValue('2026-10-18')
    loadLedgers.mockResolvedValue({ ledgers: new Map([['sa1', {}]]), incompleteSaIds: ['sa2'], settingsFallback: true })
    await expect(runSaPayrollPeriodDigest(sb)).rejects.toThrow('SA ledger read incomplete')
  })
  it('all readable → normal digest, not degraded, no "Couldn\'t check" line', async () => {
    todayPHT.mockReturnValue('2026-10-16')
    const out = await runSaPayrollPeriodDigest(sb)
    expect(out).toMatchObject({ fired: true, saCount: 2, uncheckedCount: 0 })
    expect(out.degraded).toBeUndefined()
    expect(notifyAdmins.mock.calls[0][0].body).not.toContain("Couldn't check")
  })
})

describe('runSaPayrollPeriodDigest — the email cadence slot (#1996) and provider key (#1995)', () => {
  beforeEach(() => { todayPHT.mockReturnValue('2026-10-16') })

  it('an email went out: the granted slot is kept', async () => {
    await runSaPayrollPeriodDigest(sb)
    expect(releaseThrottle).not.toHaveBeenCalled()
  })
  it('notifyAdmins emailed nobody: the granted slot is given back and the cursor still advances', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await runSaPayrollPeriodDigest(sb)
    expect(releaseThrottle).toHaveBeenCalledTimes(1)
    expect(releaseThrottle.mock.calls[0][0]).toMatch(/^cadence:admin:/)
    expect(cursorWrites().length).toBeGreaterThan(0)
  })
  it('notifyAdmins throws: the slot is KEPT and the cursor stays', async () => {
    notifyAdmins.mockRejectedValue(new Error('boom'))
    await expect(runSaPayrollPeriodDigest(sb)).rejects.toThrow('boom')
    expect(releaseThrottle).not.toHaveBeenCalled()
    expect(cursorWrites()).toHaveLength(0)
  })
  it('a held gate took no claim: nothing is released', async () => {
    gate.mockResolvedValue({ send: false, reason: 'held' })
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await runSaPayrollPeriodDigest(sb)
    expect(releaseThrottle).not.toHaveBeenCalled()
  })
  it('passes a provider key base stable per payroll period', async () => {
    await runSaPayrollPeriodDigest(sb)
    expect(notifyAdmins.mock.calls[0][0].idempotencyBase).toMatch(/:2026-10A$/)
  })
})

describe('runSaPayrollPeriodDigest — delivery before the cursor (#2208)', () => {
  beforeEach(() => { todayPHT.mockReturnValue('2026-10-16') })

  it('in-app row not written: throws and the cursor is NOT advanced', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(runSaPayrollPeriodDigest(sb)).rejects.toThrow('sa_payroll_period_digest: in-app notification was not written')
    expect(cursorWrites()).toHaveLength(0)
  })
  it('in-app not expected (channel restricted away): the cursor still advances', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
    await runSaPayrollPeriodDigest(sb)
    expect(cursorWrites()).toHaveLength(1)
  })
  it('cursor upsert error: throws with the code only', async () => {
    upsertError = { code: '23505', message: 'secret detail' }
    const err = await runSaPayrollPeriodDigest(sb).catch((e) => e as Error)
    expect((err as Error).message).toBe('app_settings cursor upsert failed (code 23505)')
  })
  it('happy path writes the cursor with the period end date', async () => {
    await runSaPayrollPeriodDigest(sb)
    // the cursor and the emailed marker reset travel in ONE upsert
    expect(cursorWrites()[0][0]).toMatchObject([{ value: '2026-10-15' }, { value: '' }])
  })
})

describe('buildPeriodDigestMessage — unchecked names', () => {
  it('names them; absent when none', () => {
    expect(buildPeriodDigestMessage('X', [], ['A', 'B']).body).toContain("Couldn't check: A, B")
    expect(buildPeriodDigestMessage('X', []).body).not.toContain("Couldn't check")
  })
  it('the title says how many SAs were skipped, with and without incomplete duties; absent when none', () => {
    const row = (open: number) => ({ saId: 's', name: 'N', kpis: { workedMins: 60, otMins: 0, idlePct: 0, dayOffCount: 0, coverupCount: 0, openDutyCount: open } }) as never
    expect(buildPeriodDigestMessage('X', [row(0)], ['A', 'B']).title).toBe('SA payroll period X closed — 1 SA (2 not checked)')
    expect(buildPeriodDigestMessage('X', [row(2)], ['A']).title).toBe('SA payroll period X closed — 1 SA, 2 incomplete duties (1 not checked)')
    expect(buildPeriodDigestMessage('X', [row(0)]).title).toBe('SA payroll period X closed — 1 SA')
  })
})
