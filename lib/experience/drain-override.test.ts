import { describe, it, expect } from 'vitest'
import { validateDrainOverride } from './drain-override'

describe('validateDrainOverride', () => {
  it('accepts a proper warn/danger pair', () => {
    expect(validateDrainOverride({ warn: -90, danger: -180 })).toEqual({ ok: true })
  })
  it('rejects non-finite input', () => {
    expect(validateDrainOverride({ warn: NaN, danger: -180 }).ok).toBe(false)
    expect(validateDrainOverride({ warn: -90, danger: Infinity }).ok).toBe(false)
  })
  it('rejects a non-negative warn', () => {
    const r = validateDrainOverride({ warn: 0, danger: -180 })
    expect(r).toEqual({ ok: false, error: 'Warn threshold must be negative (net-years lost per 30 days).' })
  })
  it('rejects a non-negative danger', () => {
    const r = validateDrainOverride({ warn: -90, danger: 10 })
    expect(r).toEqual({ ok: false, error: 'Danger threshold must be negative (net-years lost per 30 days).' })
  })
  it('rejects danger weaker than warn (would silently disable the danger alert)', () => {
    const r = validateDrainOverride({ warn: -90, danger: -50 })
    expect(r.ok).toBe(false)
  })
  it('rejects danger exactly equal to warn — must be STRICTLY more negative', () => {
    const r = validateDrainOverride({ warn: -90, danger: -90 })
    expect(r.ok).toBe(false)
  })
})
