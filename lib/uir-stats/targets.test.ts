import { describe, it, expect } from 'vitest'
import { parseTargets, DEFAULT_TARGETS, TARGET_KEYS } from './targets'

describe('parseTargets', () => {
  it('returns the defaults when app_settings has no rows', () => {
    expect(parseTargets([])).toEqual(DEFAULT_TARGETS)
  })

  it('reads every key', () => {
    expect(parseTargets([
      { key: TARGET_KEYS.perGuardDay, value: '3' },
      { key: TARGET_KEYS.within24h, value: '0.75' },
      { key: TARGET_KEYS.photoRate, value: '0.95' },
      { key: TARGET_KEYS.agencyNotifiedRb, value: '0.9' },
      { key: TARGET_KEYS.pendingAlert, value: '120' },
    ])).toEqual({ perGuardDay: 3, within24h: 0.75, photoRate: 0.95, agencyNotifiedRb: 0.9, pendingAlert: 120 })
  })

  it('falls back per key when a value is missing, blank, or not a number', () => {
    const t = parseTargets([
      { key: TARGET_KEYS.perGuardDay, value: '' },
      { key: TARGET_KEYS.within24h, value: 'eighty percent' },
      { key: TARGET_KEYS.photoRate, value: null },
      { key: TARGET_KEYS.pendingAlert, value: '75' },
    ])
    expect(t.perGuardDay).toBe(DEFAULT_TARGETS.perGuardDay)
    expect(t.within24h).toBe(DEFAULT_TARGETS.within24h)
    expect(t.photoRate).toBe(DEFAULT_TARGETS.photoRate)
    expect(t.pendingAlert).toBe(75)
  })

  it('ignores unrelated app_settings rows', () => {
    expect(parseTargets([{ key: 'uir_public_sharing_enabled', value: 'true' }])).toEqual(DEFAULT_TARGETS)
  })

  it('rejects a negative or non-finite value rather than rendering a broken gauge', () => {
    const t = parseTargets([
      { key: TARGET_KEYS.perGuardDay, value: '-1' },
      { key: TARGET_KEYS.pendingAlert, value: 'Infinity' },
    ])
    expect(t.perGuardDay).toBe(DEFAULT_TARGETS.perGuardDay)
    expect(t.pendingAlert).toBe(DEFAULT_TARGETS.pendingAlert)
  })
})
