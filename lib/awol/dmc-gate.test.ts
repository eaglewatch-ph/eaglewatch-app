// lib/awol/dmc-gate.test.ts
import { describe, it, expect } from 'vitest'
import { canConfirmHold, parseDmcGatePolicy } from './dmc-gate'

describe('parseDmcGatePolicy', () => {
  it('accepts the two valid values', () => {
    expect(parseDmcGatePolicy('strict')).toBe('strict')
    expect(parseDmcGatePolicy('warn_only')).toBe('warn_only')
  })
  it('clamps everything else to strict', () => {
    expect(parseDmcGatePolicy(undefined)).toBe('strict')
    expect(parseDmcGatePolicy(null)).toBe('strict')
    expect(parseDmcGatePolicy('')).toBe('strict')
    expect(parseDmcGatePolicy('WARN_ONLY')).toBe('strict')
    expect(parseDmcGatePolicy('lenient')).toBe('strict')
  })
})

describe('canConfirmHold', () => {
  it('eligible confirms under both policies', () => {
    expect(canConfirmHold('eligible', 'strict')).toBe(true)
    expect(canConfirmHold('eligible', 'warn_only')).toBe(true)
  })
  it('dmc_hold confirms ONLY under warn_only', () => {
    expect(canConfirmHold('dmc_hold', 'strict')).toBe(false)
    expect(canConfirmHold('dmc_hold', 'warn_only')).toBe(true)
  })
  it('data problems never confirm regardless of policy', () => {
    for (const policy of ['strict', 'warn_only'] as const) {
      expect(canConfirmHold('no_attendance', policy)).toBe(false)
      expect(canConfirmHold('needs_attention', policy)).toBe(false)
    }
  })
})
