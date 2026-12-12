import { describe, it, expect } from 'vitest'
import {
  HEAT_METRICS, metricRequiresRange, accessibleHeatMetrics,
  normalizeHeatPoints, topSitesByMetric, coverageGapValueMap, type HeatMetricKey,
} from './heat'

describe('heat metric registry', () => {
  it('marks the four range metrics as range, density/coverage_gap as current', () => {
    expect(metricRequiresRange('movements')).toBe(true)
    expect(metricRequiresRange('discipline')).toBe(true)
    expect(metricRequiresRange('requests')).toBe(true)
    expect(metricRequiresRange('critical_incidents')).toBe(true)
    expect(metricRequiresRange('density')).toBe(false)
    expect(metricRequiresRange('coverage_gap')).toBe(false)
  })

  it('filters metrics by the caller RBAC predicate', () => {
    const clientsOnly = accessibleHeatMetrics((s) => s === 'clients').map((m) => m.key)
    expect(clientsOnly).toEqual(['density', 'coverage_gap'])
    const deployment = accessibleHeatMetrics((s) => s === 'clients' || s === 'deployment').map((m) => m.key)
    expect(deployment).toContain('movements')
    expect(deployment).toContain('requests')
    expect(deployment).not.toContain('discipline')
    expect(deployment).not.toContain('critical_incidents')
    const saReports = accessibleHeatMetrics((s) => s === 'reports-sa').map((m) => m.key)
    expect(saReports).toEqual(['critical_incidents'])
    expect(accessibleHeatMetrics(() => true).length).toBe(HEAT_METRICS.length)
  })

  it('registers exactly six metrics, critical_incidents gated on reports-sa', () => {
    expect(HEAT_METRICS.length).toBe(6)
    const ci = HEAT_METRICS.find((m) => m.key === 'critical_incidents')
    expect(ci).toEqual({ key: 'critical_incidents', label: 'Critical incidents', kind: 'range', rbacSection: 'reports-sa', unit: 'CIs' })
  })
})

describe('normalizeHeatPoints', () => {
  const pins = [
    { id: 'a', lat: 14.5, lng: 121.0 },
    { id: 'b', lat: 14.6, lng: 121.1 },
    { id: 'c', lat: 14.7, lng: 121.2 },
  ]
  it('normalizes intensity to the max value (one giant site does not flatten the rest)', () => {
    const pts = normalizeHeatPoints(pins, { a: 100, b: 50, c: 0 })
    expect(pts).toEqual([
      [14.5, 121.0, 1],
      [14.6, 121.1, 0.5],
    ]) // c dropped (value 0)
  })
  it('returns [] when every value is 0', () => {
    expect(normalizeHeatPoints(pins, { a: 0, b: 0 })).toEqual([])
  })
  it('uses the VISIBLE max when an isVisible predicate is supplied', () => {
    const pts = normalizeHeatPoints(pins, { a: 100, b: 50 }, (lat) => lat === 14.6)
    expect(pts).toContainEqual([14.6, 121.1, 1])
    expect(pts).toContainEqual([14.5, 121.0, 1]) // clamped
  })
})

describe('topSitesByMetric', () => {
  it('ranks rows by value desc, drops zero-value rows, caps at limit', () => {
    const rows = [
      { id: 'a', name: 'Alpha', clientName: 'X' },
      { id: 'b', name: 'Bravo', clientName: null },
      { id: 'c', name: 'Charlie', clientName: 'Y' },
    ]
    const top = topSitesByMetric(rows, { a: 5, b: 20, c: 0 }, 2)
    expect(top.map((t) => t.id)).toEqual(['b', 'a'])
    expect(top[0]).toEqual({ id: 'b', name: 'Bravo', clientName: null, value: 20 })
  })
})

describe('coverageGapValueMap', () => {
  it('is max(0, authorized - on_duty) per site', () => {
    expect(coverageGapValueMap([
      { id: 'a', authorized: 5, on_duty: 3 },
      { id: 'b', authorized: 2, on_duty: 4 },
      { id: 'c', authorized: null, on_duty: null },
    ])).toEqual({ a: 2, b: 0, c: 0 })
  })
  it('a pooled sub has no gap of its own — the pool is judged at its main', () => {
    expect(coverageGapValueMap([
      { id: 'm', authorized: 8, on_duty: 5, health: 'amber' },
      { id: 's', authorized: 3, on_duty: 0, health: 'pooled' },
    ])).toEqual({ m: 3, s: 0 })
  })
})
