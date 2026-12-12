import { describe, it, expect, vi, beforeEach } from 'vitest'

const readCurrentSaPeriod = vi.fn()
const readSaRoster = vi.fn()
const getIdleAnomalyPct = vi.fn()
const loadLedgers = vi.fn()

vi.mock('@/lib/sa-payroll/periods', () => ({ readCurrentSaPeriod: (...a: unknown[]) => readCurrentSaPeriod(...a) }))
vi.mock('@/lib/sa-payroll/roster', () => ({ readSaRoster: (...a: unknown[]) => readSaRoster(...a) }))
vi.mock('@/lib/sa-payroll/settings', () => ({
  getIdleAnomalyPct: (...a: unknown[]) => getIdleAnomalyPct(...a),
  getSaPayrollLedgerSettings: async () => ({}),
}))
vi.mock('@/lib/sa-payroll/ledger-batch', () => ({ loadSaPayrollLedgersForPeriodChecked: (...a: unknown[]) => loadLedgers(...a) }))

import { saIdlePctRule } from '../sa-idle-pct'

const ctx = { supabase: {} as never, today: '2026-10-12' } as never
const PERIOD = { id: 'p1', period_code: '2026-10A', start_date: '2026-10-01', end_date: '2026-10-15' }

beforeEach(() => {
  vi.clearAllMocks()
  getIdleAnomalyPct.mockResolvedValue(60)
  loadLedgers.mockResolvedValue({ ledgers: new Map(), incompleteSaIds: [], settingsFallback: false })
})

describe('saIdlePctRule.compute — failed input reads are unavailable, never clear', () => {
  it('period read failure → unavailable', async () => {
    readCurrentSaPeriod.mockResolvedValue({ ok: false })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.unavailable).toBe(true)
    expect(r.count).toBe(0)
  })
  it('roster read failure → unavailable', async () => {
    readCurrentSaPeriod.mockResolvedValue({ ok: true, period: PERIOD })
    readSaRoster.mockResolvedValue({ ok: false })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.unavailable).toBe(true)
  })
  it('successful read with no current period → plain clear', async () => {
    readCurrentSaPeriod.mockResolvedValue({ ok: true, period: null })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.unavailable).toBeUndefined()
    expect(r.severity).toBe('ok')
  })
  it('successful reads → computes (not unavailable)', async () => {
    readCurrentSaPeriod.mockResolvedValue({ ok: true, period: PERIOD })
    readSaRoster.mockResolvedValue({ ok: true, roster: [{ id: 'sa1', full_name: 'A', user_id: null, permanentOut: false }] })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.unavailable).toBeUndefined()
    expect(loadLedgers).toHaveBeenCalled()
  })
  it('ledger read incomplete for some SA (a source query failed) → unavailable, not a clear', async () => {
    readCurrentSaPeriod.mockResolvedValue({ ok: true, period: PERIOD })
    readSaRoster.mockResolvedValue({ ok: true, roster: [{ id: 'sa1', full_name: 'A', user_id: null, permanentOut: false }] })
    loadLedgers.mockResolvedValue({ ledgers: new Map(), incompleteSaIds: ['sa1'], settingsFallback: false })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.unavailable).toBe(true)
    expect(r.count).toBe(0)
  })
  it('ledger settings fell back to defaults → unavailable (idle would be computed from the wrong settings)', async () => {
    readCurrentSaPeriod.mockResolvedValue({ ok: true, period: PERIOD })
    readSaRoster.mockResolvedValue({ ok: true, roster: [{ id: 'sa1', full_name: 'A', user_id: null, permanentOut: false }] })
    loadLedgers.mockResolvedValue({ ledgers: new Map(), incompleteSaIds: [], settingsFallback: true })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.unavailable).toBe(true)
  })
})

describe('saIdlePctRule.compute — partial ledger failure keeps the readable offenders (FU-8a)', () => {
  const roster = [
    { id: 'sa1', full_name: 'Ana Reyes', user_id: null, permanentOut: false },
    { id: 'sa2', full_name: 'Ben Cruz', user_id: null, permanentOut: false },
    { id: 'sa3', full_name: 'Cy Lim', user_id: null, permanentOut: false },
  ]
  const ledger = (idle: number, worked: number) => ({ duties: [{}], totals: { idleMins: idle, workedMins: worked } })
  beforeEach(() => {
    readCurrentSaPeriod.mockResolvedValue({ ok: true, period: PERIOD })
    readSaRoster.mockResolvedValue({ ok: true, roster })
  })

  it('one SA unreadable → readable offenders still listed, partial flag + the unreadable name', async () => {
    loadLedgers.mockResolvedValue({
      // sa2's (short) ledger would read as 100% idle if it were not excluded; sa3 is fine and under threshold
      ledgers: new Map([['sa1', ledger(80, 100)], ['sa2', ledger(50, 50)], ['sa3', ledger(10, 100)]]),
      incompleteSaIds: ['sa2'], settingsFallback: false,
    })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.unavailable).toBeUndefined()
    expect(r.partial).toBe(true)
    expect(r.items.map((i) => i.id)).toEqual(['sa1'])
    expect(r.count).toBe(1)
    expect(r.subtitle).toContain('Ben Cruz')
    expect(r.subtitle).not.toContain('Ana Reyes')
  })
  it('a wide outage caps the named SAs at 3 and says how many more', async () => {
    const five = ['A1', 'B2', 'C3', 'D4', 'E5'].map((n, i) => ({ id: `x${i}`, full_name: n }))
    readSaRoster.mockResolvedValue({ ok: true, roster: [...five, { id: 'ok', full_name: 'Fine Person' }] })
    loadLedgers.mockResolvedValue({ ledgers: new Map([['ok', ledger(10, 100)]]), incompleteSaIds: five.map((s) => s.id), settingsFallback: false })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.partial).toBe(true)
    expect(r.subtitle).toContain('A1, B2, C3 +2 more')
    expect(r.subtitle).not.toContain('D4')
  })

  it('partial with no readable offender → partial, not a plain clear', async () => {
    loadLedgers.mockResolvedValue({ ledgers: new Map([['sa1', ledger(10, 100)]]), incompleteSaIds: ['sa2'], settingsFallback: false })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.partial).toBe(true)
    expect(r.count).toBe(0)
    expect(r.unavailable).toBeUndefined()
  })
  it('every SA unreadable → fully unavailable (nothing was checked)', async () => {
    loadLedgers.mockResolvedValue({ ledgers: new Map(), incompleteSaIds: ['sa1', 'sa2', 'sa3'], settingsFallback: false })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.unavailable).toBe(true)
    expect(r.partial).toBeUndefined()
  })
  it('settings fallback with a partial failure → unavailable (every SA computed from wrong settings)', async () => {
    loadLedgers.mockResolvedValue({ ledgers: new Map(), incompleteSaIds: ['sa2'], settingsFallback: true })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.unavailable).toBe(true)
  })
  it('a fully-read run is not flagged partial', async () => {
    loadLedgers.mockResolvedValue({ ledgers: new Map([['sa1', ledger(80, 100)]]), incompleteSaIds: [], settingsFallback: false })
    const r = await saIdlePctRule.compute(ctx)
    expect(r.partial).toBeUndefined()
  })
})
