import { describe, it, expect } from 'vitest'
import { buildAutomationStatusLines, nextAutogenDate } from './automation-status'

const HOUR = 3600 * 1000
const base = {
  today: '2026-06-15',
  autoEmailMaster: false,
  autogenEnabled: true,
  autogenDay: 1,
  lastRunDate: '2026-06-01',
  lastCronAt: '2026-06-15T04:00:00.000Z',
  reminderDay: 0,
  lastFiredDate: null as string | null,
  lastReminderDate: null as string | null,
  digestCount: null as number | null,
  reminderCount: null as number | null,
  lastCronRun: { generated: 12, skipped: 2, failed: 0, createdAt: '2026-06-15T04:00:00.000Z' },
  nowMs: Date.parse('2026-06-15T05:00:00.000Z'), // heartbeat 1h old → fresh
}

describe('nextAutogenDate', () => {
  it('returns next month when already ran this month', () => {
    expect(nextAutogenDate('2026-06-15', 1, '2026-06-01')).toBe('2026-07-01')
  })
  it('returns this month when not yet run and day not passed', () => {
    expect(nextAutogenDate('2026-06-01', 5, null)).toBe('2026-06-05')
  })
  it('clamps day 31 to the month length', () => {
    expect(nextAutogenDate('2026-02-15', 31, '2026-02-01')).toBe('2026-03-31')
    expect(nextAutogenDate('2026-01-15', 31, '2026-01-31')).toBe('2026-02-28')
  })
})

describe('buildAutomationStatusLines', () => {
  it('ok severity with a fresh heartbeat + no failures', () => {
    const r = buildAutomationStatusLines(base)
    expect(r.severity).toBe('ok')
    expect(r.stale).toBe(false)
    expect(r.autogenLine).toContain('12 generated')
    expect(r.nextAutogenLine).toContain('2026-07-01')
  })
  it('Off when autogen disabled', () => {
    const r = buildAutomationStatusLines({ ...base, autogenEnabled: false })
    expect(r.autogenLine).toBe('Off')
    expect(r.nextAutogenLine).toBe('Autogen off')
  })
  it('danger when the last cron run had failures', () => {
    const r = buildAutomationStatusLines({ ...base, lastCronRun: { generated: 3, skipped: 0, failed: 4, createdAt: base.lastCronAt } })
    expect(r.severity).toBe('danger')
  })
  it('danger + stale when the heartbeat is older than 30h', () => {
    const r = buildAutomationStatusLines({ ...base, nowMs: Date.parse(base.lastCronAt) + 31 * HOUR })
    expect(r.stale).toBe(true)
    expect(r.severity).toBe('danger')
  })
  it('reminder Off when reminderDay is 0', () => {
    expect(buildAutomationStatusLines(base).reminderLine).toBe('Off')
  })

  it('warn severity when autogen is enabled, past its day, not yet run this month, no stale, no failures', () => {
    const r = buildAutomationStatusLines({
      ...base,
      autogenDay: 5,
      lastRunDate: '2026-05-01',
      lastCronRun: null,
      lastCronAt: null,
    })
    expect(r.severity).toBe('warn')
  })

  it('autogenLine falls back to lastRunDate when lastCronRun is null', () => {
    const r = buildAutomationStatusLines({ ...base, lastCronRun: null, lastRunDate: '2026-06-01' })
    expect(r.autogenLine).toBe('Last run 2026-06-01')
  })

  it('autogenLine is Never run when lastCronRun and lastRunDate are both null', () => {
    const r = buildAutomationStatusLines({ ...base, lastCronRun: null, lastRunDate: null })
    expect(r.autogenLine).toBe('Never run')
  })

  it('digestLine shows Last sent + site count when lastFiredDate is in the same month as today', () => {
    const r = buildAutomationStatusLines({ ...base, lastFiredDate: '2026-06-20', digestCount: 3 })
    expect(r.digestLine).toContain('Last sent')
    expect(r.digestLine).toContain('3 sites')
  })

  it('autogenLine shows PHT date (2026-06-15) when createdAt is 2026-06-14T18:00:00.000Z (UTC+8 offset)', () => {
    const r = buildAutomationStatusLines({
      ...base,
      lastCronRun: { generated: 5, skipped: 1, failed: 0, createdAt: '2026-06-14T18:00:00.000Z' },
    })
    expect(r.autogenLine).toContain('2026-06-15')
    expect(r.autogenLine).not.toContain('2026-06-14')
  })
})

describe('cadence line', () => {
  const base = {
    today: '2026-04-10', autogenEnabled: false, autogenDay: 1,
    lastRunDate: null, lastCronAt: null, reminderDay: 0,
    lastFiredDate: null, lastReminderDate: null, digestCount: null,
    reminderCount: null, lastCronRun: null, nowMs: Date.parse('2026-04-10T00:00:00Z'),
  }
  it("'On' when master on, 'Off' otherwise", () => {
    expect(buildAutomationStatusLines({ ...base, autoEmailMaster: true }).cadenceLine).toBe('On')
    expect(buildAutomationStatusLines({ ...base, autoEmailMaster: false }).cadenceLine).toBe('Off')
  })
})
