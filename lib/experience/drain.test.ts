import { describe, it, expect } from 'vitest'
import {
  experienceDrainSeverity, DRAIN_WARN_NET_YEARS, DRAIN_DANGER_NET_YEARS,
  resolveDrainThresholds, resolveAutoDrainThresholds,
} from './drain'

describe('experienceDrainSeverity', () => {
  it('is ok at or above the warn threshold', () => {
    expect(experienceDrainSeverity(0)).toBe('ok')
    expect(experienceDrainSeverity(-81)).toBe('ok')
    expect(experienceDrainSeverity(DRAIN_WARN_NET_YEARS)).toBe('ok')
  })
  it('warns below the warn threshold', () => {
    expect(experienceDrainSeverity(DRAIN_WARN_NET_YEARS - 0.1)).toBe('warn')
    expect(experienceDrainSeverity(-200)).toBe('warn')
  })
  it('is danger below the danger threshold', () => {
    expect(experienceDrainSeverity(DRAIN_DANGER_NET_YEARS - 0.1)).toBe('danger')
    expect(experienceDrainSeverity(-5000)).toBe('danger')
  })
  it('thresholds are ordered', () => {
    expect(DRAIN_DANGER_NET_YEARS).toBeLessThan(DRAIN_WARN_NET_YEARS)
    expect(DRAIN_WARN_NET_YEARS).toBeLessThan(0)
  })
})

describe('resolveDrainThresholds', () => {
  const row = (key: string, value: string) => ({ key, value })
  it('falls back to defaults on empty/garbage/invalid rows', () => {
    expect(resolveDrainThresholds([])).toEqual({
      thresholds: { warn: -120, danger: -240 }, source: 'default', calibrated: false, calibratedAt: null, override: null,
    })
    expect(resolveDrainThresholds([row('experience_drain_warn_net_years', 'abc')]).calibrated).toBe(false)
    expect(resolveDrainThresholds([row('experience_drain_warn_net_years', '50'), row('experience_drain_danger_net_years', '-100')]).calibrated).toBe(false)
    expect(resolveDrainThresholds([row('experience_drain_warn_net_years', '-100'), row('experience_drain_danger_net_years', '-90')]).calibrated).toBe(false)
  })
  it('uses auto-calibrated values when both valid and no override', () => {
    const r = resolveDrainThresholds([
      row('experience_drain_warn_net_years', '-90'),
      row('experience_drain_danger_net_years', '-180'),
      row('experience_drain_recalibrated_at', '2026-12-01T02:15:00.000Z'),
    ])
    expect(r).toEqual({
      thresholds: { warn: -90, danger: -180 }, source: 'auto', calibrated: true,
      calibratedAt: '2026-12-01T02:15:00.000Z', override: null,
    })
  })
  it('a valid manual override wins over auto-calibration', () => {
    const r = resolveDrainThresholds([
      row('experience_drain_warn_net_years', '-90'),
      row('experience_drain_danger_net_years', '-180'),
      row('experience_drain_recalibrated_at', '2026-12-01T02:15:00.000Z'),
      row('experience_drain_override_warn_net_years', '-50'),
      row('experience_drain_override_danger_net_years', '-100'),
      row('experience_drain_override_set_at', '2027-01-05T00:00:00.000Z'),
    ])
    expect(r).toEqual({
      thresholds: { warn: -50, danger: -100 }, source: 'manual',
      // calibrated/calibratedAt still reflect the AUTO state — the override
      // doesn't erase the fact that auto-calibration has run.
      calibrated: true, calibratedAt: '2026-12-01T02:15:00.000Z',
      override: { warn: -50, danger: -100, setAt: '2027-01-05T00:00:00.000Z' },
    })
  })
  it('an invalid manual override (danger weaker than warn) is ignored, falling through to auto/default', () => {
    const r = resolveDrainThresholds([
      row('experience_drain_override_warn_net_years', '-100'),
      row('experience_drain_override_danger_net_years', '-90'),
    ])
    expect(r.source).toBe('default')
    expect(r.override).toBeNull()
  })
  it('a valid override with no auto-calibration ever run reports calibrated:false', () => {
    const r = resolveDrainThresholds([
      row('experience_drain_override_warn_net_years', '-50'),
      row('experience_drain_override_danger_net_years', '-100'),
      row('experience_drain_override_set_at', '2027-01-05T00:00:00.000Z'),
    ])
    expect(r).toEqual({
      thresholds: { warn: -50, danger: -100 }, source: 'manual',
      calibrated: false, calibratedAt: null,
      override: { warn: -50, danger: -100, setAt: '2027-01-05T00:00:00.000Z' },
    })
  })
})

describe('resolveAutoDrainThresholds', () => {
  const row = (key: string, value: string) => ({ key, value })
  it('ignores override rows entirely', () => {
    const r = resolveAutoDrainThresholds([
      row('experience_drain_warn_net_years', '-90'),
      row('experience_drain_danger_net_years', '-180'),
      row('experience_drain_override_warn_net_years', '-50'),
      row('experience_drain_override_danger_net_years', '-100'),
    ])
    expect(r).toEqual({ thresholds: { warn: -90, danger: -180 }, calibrated: true, calibratedAt: null })
  })
  it('falls back to defaults when the auto pair is missing/invalid', () => {
    expect(resolveAutoDrainThresholds([])).toEqual({ thresholds: { warn: -120, danger: -240 }, calibrated: false, calibratedAt: null })
  })
})

describe('experienceDrainSeverity with explicit thresholds', () => {
  it('honors the passed thresholds', () => {
    expect(experienceDrainSeverity(-100, { warn: -90, danger: -180 })).toBe('warn')
    expect(experienceDrainSeverity(-200, { warn: -90, danger: -180 })).toBe('danger')
    expect(experienceDrainSeverity(-80, { warn: -90, danger: -180 })).toBe('ok')
  })
})
