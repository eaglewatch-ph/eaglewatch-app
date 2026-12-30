import { describe, it, expect } from 'vitest'
import { cohortHref, rateBand, buildAnalyticsMetrics, cohortRowsFor } from './recert-analytics-config'
import type { RecertAnalytics } from '@/lib/training/recert-analytics'
import type { KpiDeltas } from '@/lib/training/recert-trend'

function makeAnalytics(over: Partial<RecertAnalytics['kpis']> = {}): RecertAnalytics {
  return {
    kpis: { totalGuards: 0, compliant: 0, dueSoon: 0, overdue: 0, rate: 0, modulesTracked: 0, ...over },
    byPosition: [],
    byClient: [{ key: 'c1', label: 'Alpha', totalGuards: 4, compliant: 3, dueSoon: 0, overdue: 1, rate: 75 }],
    byDetachment: [], byCurriculum: [], byModule: [],
    aging: { d0_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 },
    cadenceSourceSplit: { module: 0, client: 0, detachment: 0 },
  }
}

describe('cohortHref', () => {
  it('detachment → refreshers lens scoped by ?det=', () => {
    expect(cohortHref('detachment', 'd1')).toBe('/dashboard/admin/training/refreshers?det=d1')
  })
  it('client → analytics re-scoped by ?client=', () => {
    expect(cohortHref('client', 'c1')).toBe('/dashboard/admin/training/analytics?client=c1')
  })
  it('curriculum → analytics re-scoped by ?curriculum=', () => {
    expect(cohortHref('curriculum', 'cur1')).toBe('/dashboard/admin/training/analytics?curriculum=cur1')
  })
  it('module → refreshers lens filtered by ?module=', () => {
    expect(cohortHref('module', 'm1')).toBe('/dashboard/admin/training/refreshers?module=m1')
  })
  // Catches the opened list being wider than the view it was opened from.
  it.each([['module', 'module'], ['detachment', 'det']] as const)('a %s row carries the picked client, curriculum and audience', (dim, param) => {
    const url = new URL(cohortHref(dim, 'k1', 'guards', { clientId: 'cl1', curriculumId: 'cur1' }), 'https://example.test')
    expect(Object.fromEntries(url.searchParams)).toEqual({ [param]: 'k1', client: 'cl1', track: 'cur1' })
    const office = new URL(cohortHref(dim, 'k1', 'office', { curriculumId: 'cur1' }), 'https://example.test')
    expect(Object.fromEntries(office.searchParams)).toEqual({ [param]: 'k1', track: 'cur1', audience: 'office' })
  })
})

describe('rateBand (threshold bands around the 90% SLA)', () => {
  it('>= target → ok', () => expect(rateBand(90)).toBe('ok'))
  it('within 10 below target → soon', () => {
    expect(rateBand(89.9)).toBe('soon')
    expect(rateBand(80)).toBe('soon')
  })
  it('more than 10 below target → over', () => expect(rateBand(79.9)).toBe('over'))
})

describe('buildAnalyticsMetrics', () => {
  it('produces 5 KPI specs with the headline rate first', () => {
    const m = buildAnalyticsMetrics(makeAnalytics({ totalGuards: 842, compliant: 712, dueSoon: 66, overdue: 64, rate: 84.6, modulesTracked: 2180 }))
    expect(m).toHaveLength(5)
    expect(m[0]).toMatchObject({ label: 'Compliance rate', value: '84.6%', tone: 'yellow' })
  })
})

describe('cohortRowsFor', () => {
  it('selects the right cohort array', () => {
    const a = makeAnalytics()
    expect(cohortRowsFor(a, 'client')).toBe(a.byClient)
    expect(cohortRowsFor(a, 'module')).toBe(a.byModule)
  })
})

function baseAnalytics(): RecertAnalytics {
  return {
    kpis: { totalGuards: 10, compliant: 7, dueSoon: 1, overdue: 2, rate: 70, modulesTracked: 12 },
    byPosition: [],
    byClient: [], byDetachment: [], byCurriculum: [], byModule: [],
    aging: { d0_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 },
    cadenceSourceSplit: { module: 0, client: 0, detachment: 0 },
  }
}

describe('buildAnalyticsMetrics deltas', () => {
  it('adds no delta when comparison is omitted (backward compatible)', () => {
    const m = buildAnalyticsMetrics(baseAnalytics())
    expect(m.every((x) => x.delta === undefined)).toBe(true)
  })

  it('lights up rate/compliant/dueSoon/overdue deltas from the comparison', () => {
    const cmp: KpiDeltas = { rateDeltaPts: 5, compliantDelta: 3, dueSoonDelta: -1, overdueDelta: 2, baselineDay: '2026-06-01' }
    const m = buildAnalyticsMetrics(baseAnalytics(), cmp)
    const rate = m.find((x) => x.label === 'Compliance rate')!
    expect(rate.delta).toMatchObject({ dir: 'up' })
    expect(rate.delta!.text).toContain('5')
    const overdue = m.find((x) => x.label === 'Overdue guards')!
    expect(overdue.delta).toMatchObject({ dir: 'up', invert: true })
    const dueSoon = m.find((x) => x.label === 'Due soon')!
    expect(dueSoon.delta).toMatchObject({ dir: 'down', invert: true })
    const modules = m.find((x) => x.label === 'Certifications tracked')!
    expect(modules.delta).toBeUndefined()
  })

  it('renders a flat delta when a metric did not move', () => {
    const cmp: KpiDeltas = { rateDeltaPts: 0, compliantDelta: 0, dueSoonDelta: 0, overdueDelta: 0, baselineDay: '2026-06-01' }
    const m = buildAnalyticsMetrics(baseAnalytics(), cmp)
    expect(m.find((x) => x.label === 'Compliance rate')!.delta).toMatchObject({ dir: 'flat' })
  })
})

describe('office audience presentation', () => {
  it.each(['client', 'detachment', 'curriculum', 'module'] as const)('keeps the office audience on %s drill-down links', (dim) => {
    const url = new URL(cohortHref(dim, 'id1', 'office'), 'https://example.test')
    expect(url.searchParams.get('audience')).toBe('office')
  })

  it('labels office KPI counts without guard terminology', () => {
    const metrics = buildAnalyticsMetrics(baseAnalytics(), null, 'office')
    expect(metrics.map((m) => m.label)).toContain('Compliant office staff')
    expect(metrics.map((m) => m.label)).toContain('Overdue office staff')
    expect(metrics.every((m) => m.delta === undefined)).toBe(true)
  })
})
