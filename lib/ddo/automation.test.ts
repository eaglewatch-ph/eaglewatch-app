import { describe, it, expect } from 'vitest'
import { isConfiguredDay, shouldRunAutogen, shouldFireDigest, shouldFireReminder, DDO_AUTOGEN_MAX_PER_RUN, shouldStampAutogenDone } from './automation'

describe('isConfiguredDay', () => {
  it('matches the PHT day-of-month against the configured day', () => {
    expect(isConfiguredDay('2026-06-07', 7)).toBe(true)
    expect(isConfiguredDay('2026-06-01', 1)).toBe(true)
    expect(isConfiguredDay('2026-06-08', 7)).toBe(false)
  })
})

describe('shouldRunAutogen', () => {
  const base = { enabled: true, today: '2026-06-01', autogenDay: 1, lastRunDate: null }
  it('runs when enabled, on the autogen day, not already run today', () => {
    expect(shouldRunAutogen(base)).toBe(true)
  })
  it('continues on a later day in the month (drain remaining sites)', () => {
    expect(shouldRunAutogen({ ...base, today: '2026-06-05' })).toBe(true)
  })
  it('does not run before the autogen day', () => {
    expect(shouldRunAutogen({ ...base, autogenDay: 5, today: '2026-06-02' })).toBe(false)
  })
  it('does not run when disabled', () => {
    expect(shouldRunAutogen({ ...base, enabled: false })).toBe(false)
  })
  it('does not run twice the same day (idempotency cursor)', () => {
    expect(shouldRunAutogen({ ...base, today: '2026-06-05', lastRunDate: '2026-06-05' })).toBe(false)
  })
})

describe('shouldFireReminder', () => {
  const base = { today: '2026-06-14', reminderDay: 14, lastReminderDate: null }
  it('is off when reminderDay is 0', () => {
    expect(shouldFireReminder({ ...base, reminderDay: 0 })).toBe(false)
  })
  it('fires on the reminder day when not already fired today', () => {
    expect(shouldFireReminder(base)).toBe(true)
  })
  it('does not fire on a non-reminder day', () => {
    expect(shouldFireReminder({ ...base, today: '2026-06-15' })).toBe(false)
  })
  it('does not fire twice the same day', () => {
    expect(shouldFireReminder({ ...base, lastReminderDate: '2026-06-14' })).toBe(false)
  })
})

describe('DDO_AUTOGEN_MAX_PER_RUN', () => {
  it('caps a cron autogen batch to a safe size', () => {
    expect(DDO_AUTOGEN_MAX_PER_RUN).toBeGreaterThanOrEqual(50)
    expect(DDO_AUTOGEN_MAX_PER_RUN).toBeLessThanOrEqual(300)
  })
})

describe('shouldFireDigest', () => {
  const base = { today: '2026-06-07', dueDay: 7, lastFiredDate: null }
  it('fires on the due day when not already fired today', () => {
    expect(shouldFireDigest(base)).toBe(true)
  })
  it('does not fire on a non-due day', () => {
    expect(shouldFireDigest({ ...base, today: '2026-06-08' })).toBe(false)
  })
  it('does not fire twice the same day', () => {
    expect(shouldFireDigest({ ...base, lastFiredDate: '2026-06-07' })).toBe(false)
  })
})

describe('shouldStampAutogenDone', () => {
  it('stamps when nothing remains (drained)', () => {
    expect(shouldStampAutogenDone({ remainingNonCurrent: 0, generatedThisRun: 12 })).toBe(true)
  })
  it('stamps when no progress was made (all-failing/empty), even if sites remain', () => {
    expect(shouldStampAutogenDone({ remainingNonCurrent: 40, generatedThisRun: 0 })).toBe(true)
  })
  it('does NOT stamp when capped-with-progress (sites remain + made progress)', () => {
    expect(shouldStampAutogenDone({ remainingNonCurrent: 40, generatedThisRun: 150 })).toBe(false)
  })
})
