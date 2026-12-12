import { describe, it, expect } from 'vitest'
import {
  resolveDdoEmailCadence, clampEmailDay, isCadenceDueToday,
  selectCadenceTargets, parseEmailDayInput, DDO_EMAIL_DAY_DEFAULT,
  type CadenceTargetRow,
} from './cadence'

describe('resolveDdoEmailCadence', () => {
  it('site override wins over client for enabled + day', () => {
    expect(resolveDdoEmailCadence({ clientEnabled: false, clientDay: 5, detEnabled: true, detDay: 10 }))
      .toEqual({ enabled: true, day: 10 })
    expect(resolveDdoEmailCadence({ clientEnabled: true, clientDay: 5, detEnabled: false, detDay: null }))
      .toEqual({ enabled: false, day: 5 })
  })
  it('site null inherits client', () => {
    expect(resolveDdoEmailCadence({ clientEnabled: true, clientDay: 5, detEnabled: null, detDay: null }))
      .toEqual({ enabled: true, day: 5 })
  })
  it('falls back to default day when neither set', () => {
    expect(resolveDdoEmailCadence({ clientEnabled: true, clientDay: null, detEnabled: null, detDay: null }))
      .toEqual({ enabled: true, day: DDO_EMAIL_DAY_DEFAULT })
  })
  it('client default disabled when neither enabled', () => {
    expect(resolveDdoEmailCadence({ clientEnabled: false, clientDay: null, detEnabled: null, detDay: null }))
      .toEqual({ enabled: false, day: DDO_EMAIL_DAY_DEFAULT })
  })
})

describe('clampEmailDay', () => {
  it('clamps day 31 to month length', () => {
    expect(clampEmailDay(31, '2026-02-10')).toBe(28) // Feb 2026 (not leap)
    expect(clampEmailDay(31, '2026-04-10')).toBe(30) // Apr
    expect(clampEmailDay(15, '2026-04-10')).toBe(15) // normal
  })
})

describe('isCadenceDueToday', () => {
  it('true on/after the (clamped) day', () => {
    expect(isCadenceDueToday({ today: '2026-04-05', resolvedDay: 5 })).toBe(true)
    expect(isCadenceDueToday({ today: '2026-04-06', resolvedDay: 5 })).toBe(true)
    expect(isCadenceDueToday({ today: '2026-04-04', resolvedDay: 5 })).toBe(false)
    expect(isCadenceDueToday({ today: '2026-02-28', resolvedDay: 31 })).toBe(true) // clamped to 28
  })
})

describe('parseEmailDayInput', () => {
  it('blank/invalid → null; valid clamped range', () => {
    expect(parseEmailDayInput('')).toBeNull()
    expect(parseEmailDayInput('   ')).toBeNull()
    expect(parseEmailDayInput('abc')).toBeNull()
    expect(parseEmailDayInput('0')).toBeNull()
    expect(parseEmailDayInput('32')).toBeNull()
    expect(parseEmailDayInput('5')).toBe(5)
    expect(parseEmailDayInput('31')).toBe(31)
  })
})

describe('selectCadenceTargets', () => {
  const base: CadenceTargetRow = {
    detachmentId: 'a', autoEmailEnabled: true, emailDay: 5,
    emailPaused: false, hasCurrentDdo: true, lastEmailStatus: null,
  }
  const opts = { today: '2026-04-10', masterOn: true, globalPaused: false, cap: 100 }

  it('empty when master off', () => {
    expect(selectCadenceTargets([base], { ...opts, masterOn: false })).toEqual([])
  })
  it('includes due + enabled + not-sent + not-paused', () => {
    expect(selectCadenceTargets([base], opts).map((r) => r.detachmentId)).toEqual(['a'])
  })
  it('excludes disabled, sent, paused, global-paused, not-yet-due', () => {
    const rows: CadenceTargetRow[] = [
      { ...base, detachmentId: 'off', autoEmailEnabled: false },
      { ...base, detachmentId: 'sent', lastEmailStatus: 'sent' },
      { ...base, detachmentId: 'paused', emailPaused: true },
      { ...base, detachmentId: 'early', emailDay: 20 },
    ]
    expect(selectCadenceTargets(rows, opts)).toEqual([])
    expect(selectCadenceTargets([base], { ...opts, globalPaused: true })).toEqual([])
  })
  it("retries 'failed' and keeps missing-DDO sites", () => {
    const rows: CadenceTargetRow[] = [
      { ...base, detachmentId: 'failed', lastEmailStatus: 'failed' },
      { ...base, detachmentId: 'missing', hasCurrentDdo: false },
    ]
    expect(selectCadenceTargets(rows, opts).map((r) => r.detachmentId).sort()).toEqual(['failed', 'missing'])
  })
  it('caps and sorts by detachmentId', () => {
    const rows: CadenceTargetRow[] = [
      { ...base, detachmentId: 'c' }, { ...base, detachmentId: 'a' }, { ...base, detachmentId: 'b' },
    ]
    expect(selectCadenceTargets(rows, { ...opts, cap: 2 }).map((r) => r.detachmentId)).toEqual(['a', 'b'])
  })
})
