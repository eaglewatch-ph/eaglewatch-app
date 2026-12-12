// lib/dashboard/health/__tests__/idof-coverage-trend.test.ts
import { describe, it, expect } from 'vitest'
import { buildIdofCoverageTrend } from '../cards/idof-coverage-trend'

const kpi = (kpi_key: string, day: string, value: number | null) => ({ kpi_key, day, value })

describe('buildIdofCoverageTrend', () => {
  it('pairs the two series by day, oldest first, null where a key is absent', () => {
    const data = buildIdofCoverageTrend([
      kpi('idof_authorized_total', '2026-06-08', 1800),
      kpi('idof_authorized_total', '2026-06-09', 1810),
      kpi('idof_deployed_total', '2026-06-09', 1700),
    ])
    expect(data.points).toEqual([
      { day: '2026-06-08', label: 'Jun 8', authorized: 1800, deployed: null },
      { day: '2026-06-09', label: 'Jun 9', authorized: 1810, deployed: 1700 },
    ])
  })
  it('headline = latest day where both exist', () => {
    const data = buildIdofCoverageTrend([
      kpi('idof_authorized_total', '2026-06-08', 2000),
      kpi('idof_deployed_total', '2026-06-08', 1500),
      kpi('idof_authorized_total', '2026-06-09', 1810),
    ])
    expect(data.latestAuthorized).toBe(1810)
    expect(data.latestDeployed).toBe(1500)
    expect(data.latestCoveragePct).toBe(75) // from 06-08, the latest day with BOTH
  })
  it('null-value rows (checked-but-unknown backfill days) stay null', () => {
    const data = buildIdofCoverageTrend([
      kpi('idof_authorized_total', '2026-06-08', 1800),
      kpi('idof_deployed_total', '2026-06-08', null),
    ])
    expect(data.points[0].deployed).toBeNull()
    expect(data.latestCoveragePct).toBeNull()
  })
  it('empty input → empty points, null headlines', () => {
    const data = buildIdofCoverageTrend([])
    expect(data.points).toEqual([])
    expect(data.latestCoveragePct).toBeNull()
  })
})
