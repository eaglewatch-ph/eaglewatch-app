// __tests__/lib/sa-payroll/settings.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const sentry = vi.hoisted(() => ({ addBreadcrumb: vi.fn() }))
vi.mock('@sentry/nextjs', () => sentry)
beforeEach(() => { sentry.addBreadcrumb.mockClear() })
import {
  parseRegularDutyHours, parsePointEventCreditMins, parseIdleMinGapMins,
  parseOpenDutyNudgeHours, parseIdleAnomalyPct, getSaPayrollLedgerSettings, getOpenDutyNudgeHours, getIdleAnomalyPct,
} from '@/lib/sa-payroll/settings'
import { LedgerUnavailableError } from '@/lib/sa-payroll/ledger-errors'

describe('sa-payroll settings parsers', () => {
  it('regular duty hours: valid, default, clamp', () => {
    expect(parseRegularDutyHours('12')).toBe(12)
    expect(parseRegularDutyHours('8')).toBe(8)
    expect(parseRegularDutyHours(null)).toBe(12)
    expect(parseRegularDutyHours('garbage')).toBe(12)
    expect(parseRegularDutyHours('0')).toBe(12)   // below 1 → default
    expect(parseRegularDutyHours('25')).toBe(12)  // above 24 → default
  })
  it('point-event credit mins: valid incl. 0, default, clamp', () => {
    expect(parsePointEventCreditMins('60')).toBe(60)
    expect(parsePointEventCreditMins('0')).toBe(0)
    expect(parsePointEventCreditMins(null)).toBe(60)
    expect(parsePointEventCreditMins('-5')).toBe(60)
    expect(parsePointEventCreditMins('999')).toBe(60) // above 240 → default
  })
  it('idle min gap mins: 0 = off is the default', () => {
    expect(parseIdleMinGapMins(null)).toBe(0)
    expect(parseIdleMinGapMins('45')).toBe(45)
    expect(parseIdleMinGapMins('bad')).toBe(0)
    expect(parseIdleMinGapMins('500')).toBe(0)   // above 240 → default
  })
})

describe('parseOpenDutyNudgeHours', () => {
  it('parses a valid value', () => {
    expect(parseOpenDutyNudgeHours('14')).toBe(14)
    expect(parseOpenDutyNudgeHours('6')).toBe(6)
    expect(parseOpenDutyNudgeHours('72')).toBe(72)
  })
  it('falls back to 14 on null/empty/garbage', () => {
    expect(parseOpenDutyNudgeHours(null)).toBe(14)
    expect(parseOpenDutyNudgeHours(undefined)).toBe(14)
    expect(parseOpenDutyNudgeHours('')).toBe(14)
    expect(parseOpenDutyNudgeHours('abc')).toBe(14)
  })
  it('rejects out-of-range values', () => {
    expect(parseOpenDutyNudgeHours('0')).toBe(14)
    expect(parseOpenDutyNudgeHours('-3')).toBe(14)
    expect(parseOpenDutyNudgeHours('100')).toBe(14)
  })
  it('rounds fractional input', () => {
    expect(parseOpenDutyNudgeHours('13.6')).toBe(14)
  })
})

describe('parseIdleAnomalyPct', () => {
  it('defaults to 60', () => {
    expect(parseIdleAnomalyPct(undefined)).toBe(60)
    expect(parseIdleAnomalyPct('')).toBe(60)
    expect(parseIdleAnomalyPct('abc')).toBe(60)
  })
  it('accepts 0 (= off) through 100', () => {
    expect(parseIdleAnomalyPct('0')).toBe(0)
    expect(parseIdleAnomalyPct('45')).toBe(45)
    expect(parseIdleAnomalyPct('100')).toBe(100)
  })
  it('rejects out-of-range back to default', () => {
    expect(parseIdleAnomalyPct('-5')).toBe(60)
    expect(parseIdleAnomalyPct('101')).toBe(60)
  })
})

describe('getSaPayrollLedgerSettings — strict read', () => {
  const client = (read: () => Promise<unknown>) => ({
    from: () => ({ select: () => ({ in: read }) }),
  }) as never

  it('strict: a client that THROWS (not just returns an error) is LedgerUnavailableError(settings), never defaults', async () => {
    const cause = new Error('socket hang up')
    const err = await getSaPayrollLedgerSettings(client(async () => { throw cause }), { strict: true }).catch((e) => e)
    expect(err).toBeInstanceOf(LedgerUnavailableError)
    expect((err as LedgerUnavailableError).source).toBe('settings')
    expect((err as { cause?: unknown }).cause).toBe(cause)
  })
  it('strict: a returned error is still LedgerUnavailableError', async () => {
    await expect(getSaPayrollLedgerSettings(client(async () => ({ data: null, error: { message: 'x' } })), { strict: true }))
      .rejects.toBeInstanceOf(LedgerUnavailableError)
  })
  it('strict: a good read returns the parsed settings', async () => {
    const s = await getSaPayrollLedgerSettings(client(async () => ({ data: [{ key: 'sa_payroll_regular_duty_hours', value: '8' }], error: null })), { strict: true })
    expect(s.regularDutyHours).toBe(8)
  })
  it("non-strict keeps today's semantics: a returned error degrades to defaults", async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await getSaPayrollLedgerSettings(client(async () => ({ data: null, error: { message: 'x' } })))
    spy.mockRestore()
    expect(s).toMatchObject({ regularDutyHours: 12, pointEventCreditMins: 60, idleMinGapMins: 0 })
  })
  it('non-strict: a failed read is observable — logged, breadcrumbed, and flagged settingsFallback: true', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await getSaPayrollLedgerSettings(client(async () => ({ data: null, error: { message: 'boom' } })))
    expect(s.settingsFallback).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(spy.mock.calls[0])).toContain('boom')
    expect(sentry.addBreadcrumb).toHaveBeenCalledWith(expect.objectContaining({ category: 'sa-payroll.settings' }))
    spy.mockRestore()
  })
  it('a good read (strict or not) carries NO settingsFallback key and logs nothing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ok = client(async () => ({ data: [{ key: 'sa_payroll_regular_duty_hours', value: '8' }], error: null }))
    for (const strict of [false, true]) {
      const s = await getSaPayrollLedgerSettings(ok, { strict })
      expect(s).toEqual({ regularDutyHours: 8, pointEventCreditMins: 60, idleMinGapMins: 0 })
      expect('settingsFallback' in s).toBe(false)
    }
    expect(spy).not.toHaveBeenCalled()
    expect(sentry.addBreadcrumb).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

// supabase-js RESOLVES a network failure that never reached the server as { data: null, error: null, status: 0 } (FU-7).
describe('settings readers — a status-0 network failure is a failed read, not an unset key', () => {
  const LOST = { data: null, error: null, status: 0 }
  const ledgerClient = (res: unknown) => ({ from: () => ({ select: () => ({ in: async () => res }) }) }) as never
  const scalarClient = (res: unknown) => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => res }) }) }) }) as never

  it('getSaPayrollLedgerSettings strict: status 0 is LedgerUnavailableError(settings), never the defaults', async () => {
    await expect(getSaPayrollLedgerSettings(ledgerClient(LOST), { strict: true })).rejects.toBeInstanceOf(LedgerUnavailableError)
  })
  it('getSaPayrollLedgerSettings non-strict: status 0 is flagged settingsFallback, not passed off as configured values', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await getSaPayrollLedgerSettings(ledgerClient(LOST))
    spy.mockRestore()
    expect(s.settingsFallback).toBe(true)
  })
  it.each([
    ['getOpenDutyNudgeHours', getOpenDutyNudgeHours],
    ['getIdleAnomalyPct', getIdleAnomalyPct],
  ])('%s: status 0 and a returned error both THROW (the default threshold is not what is configured)', async (_n, read) => {
    await expect(read(scalarClient(LOST))).rejects.toThrow('sa-payroll setting read failed')
    await expect(read(scalarClient({ data: null, error: { message: 'x' }, status: 500 }))).rejects.toThrow('sa-payroll setting read failed')
  })
  it('the scalar readers still parse a good read and still default a genuinely missing key', async () => {
    expect(await getOpenDutyNudgeHours(scalarClient({ data: { value: '20' }, error: null, status: 200 }))).toBe(20)
    expect(await getIdleAnomalyPct(scalarClient({ data: { value: '45' }, error: null, status: 200 }))).toBe(45)
    expect(await getOpenDutyNudgeHours(scalarClient({ data: null, error: null, status: 200 }))).toBe(14)
    expect(await getIdleAnomalyPct(scalarClient({ data: null, error: null, status: 200 }))).toBe(60)
  })
})
