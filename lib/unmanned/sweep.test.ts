import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  resolveSweepWindow,
  UNMANNED_SWEEP_LOOKBACK_DAYS,
  UNMANNED_SWEEP_MAX_DAYS,
} from './sweep'

const TODAY = '2026-08-17'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('resolveSweepWindow', () => {
  it('defaults to the trailing lookback ending YESTERDAY, never today', () => {
    const w = resolveSweepWindow({}, TODAY)
    expect(w.to).toBe('2026-08-16')
    expect(w.days).toBe(UNMANNED_SWEEP_LOOKBACK_DAYS)
    // 14 days inclusive ending 08-16 starts 08-03.
    expect(w.from).toBe('2026-08-03')
  })

  it('clamps an explicit `to` of today back to yesterday', () => {
    // Today's DTR is half-filed; sweeping it files gaps that auto-close
    // tomorrow. The clamp is the guard against that, so it must hold even
    // when a caller asks for today explicitly.
    expect(resolveSweepWindow({ to: TODAY }, TODAY).to).toBe('2026-08-16')
  })

  it('clamps a future `to` back to yesterday', () => {
    expect(resolveSweepWindow({ to: '2026-12-25' }, TODAY).to).toBe('2026-08-16')
  })

  it('honours an explicit from/to backfill window', () => {
    const w = resolveSweepWindow({ from: '2026-07-29', to: '2026-08-02' }, TODAY)
    expect(w).toEqual({ from: '2026-07-29', to: '2026-08-02', days: 5 })
  })

  it('honours an explicit day count', () => {
    const w = resolveSweepWindow({ days: 3 }, TODAY)
    expect(w).toEqual({ from: '2026-08-14', to: '2026-08-16', days: 3 })
  })

  it('narrows an over-wide window to the max span rather than failing', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const w = resolveSweepWindow({ from: '2026-01-01' }, TODAY)
    expect(w.days).toBe(UNMANNED_SWEEP_MAX_DAYS)
    expect(w.to).toBe('2026-08-16')
    // 45 days inclusive ending 08-16 starts 07-03.
    expect(w.from).toBe('2026-07-03')
  })

  it('counts a single-day window as one day', () => {
    const w = resolveSweepWindow({ from: '2026-08-16', to: '2026-08-16' }, TODAY)
    expect(w.days).toBe(1)
  })

  it('spans a month boundary correctly', () => {
    const w = resolveSweepWindow({ from: '2026-07-29', to: '2026-08-01' }, TODAY)
    expect(w.days).toBe(4)
  })

  it('throws on an inverted range instead of silently sweeping something else', () => {
    expect(() => resolveSweepWindow({ from: '2026-08-10', to: '2026-08-01' }, TODAY))
      .toThrow(/Empty window/)
  })

  it('throws on a malformed date', () => {
    expect(() => resolveSweepWindow({ from: '08/01/2026' }, TODAY)).toThrow(/Invalid `from`/)
    expect(() => resolveSweepWindow({ to: 'yesterday' }, TODAY)).toThrow(/Invalid `to`/)
  })

  it('ignores a non-positive or non-finite day count and falls back to the lookback', () => {
    expect(resolveSweepWindow({ days: 0 }, TODAY).days).toBe(UNMANNED_SWEEP_LOOKBACK_DAYS)
    expect(resolveSweepWindow({ days: -5 }, TODAY).days).toBe(UNMANNED_SWEEP_LOOKBACK_DAYS)
    expect(resolveSweepWindow({ days: NaN }, TODAY).days).toBe(UNMANNED_SWEEP_LOOKBACK_DAYS)
  })
})
