import { describe, it, expect } from 'vitest'
import { buildRecertAnalytics, buildRecertKpis, type RecertAnalyticsRow } from '@/lib/training/recert-analytics'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-06-29T00:00:00.000Z')

// Helper: a recurring row with sensible defaults; override per case.
function row(over: Partial<RecertAnalyticsRow> & Pick<RecertAnalyticsRow, 'employeeId' | 'recertState'>): RecertAnalyticsRow {
  return {
    position: null,
    detachmentId: 'd1', detachmentName: 'Det 1',
    clientId: 'c1', clientName: 'Client 1',
    curriculumId: 'cur1', curriculumName: 'Curriculum 1',
    moduleId: 'm1', moduleTitle: 'Fire Safety',
    cadenceSource: 'module',
    dueAt: new Date(NOW + 10 * DAY).toISOString(), // future by default
    ...over,
  }
}

describe('buildRecertAnalytics — guard worst-state bucketing', () => {
  it('places each guard in exactly one bucket by their worst state', () => {
    const rows = [
      row({ employeeId: 'g1', recertState: 'up_to_date' }),
      row({ employeeId: 'g1', recertState: 'overdue', dueAt: new Date(NOW - 5 * DAY).toISOString() }), // g1 worst = overdue
      row({ employeeId: 'g2', recertState: 'up_to_date' }),
      row({ employeeId: 'g2', recertState: 'due_soon' }), // g2 worst = due_soon
      row({ employeeId: 'g3', recertState: 'up_to_date' }), // g3 compliant
    ]
    const a = buildRecertAnalytics(rows, NOW)
    expect(a.kpis.totalGuards).toBe(3)
    expect(a.kpis.overdue).toBe(1)
    expect(a.kpis.dueSoon).toBe(1)
    expect(a.kpis.compliant).toBe(1)
    // mutually exclusive + exhaustive
    expect(a.kpis.compliant + a.kpis.dueSoon + a.kpis.overdue).toBe(a.kpis.totalGuards)
  })

  it('computes compliance rate as compliant/total, one decimal', () => {
    const rows = [
      row({ employeeId: 'g1', recertState: 'up_to_date' }),
      row({ employeeId: 'g2', recertState: 'up_to_date' }),
      row({ employeeId: 'g3', recertState: 'overdue', dueAt: new Date(NOW - DAY).toISOString() }),
    ]
    const a = buildRecertAnalytics(rows, NOW)
    expect(a.kpis.rate).toBe(66.7) // 2/3
  })

  it('counts modulesTracked as total recurring cert-rows', () => {
    const rows = [
      row({ employeeId: 'g1', recertState: 'up_to_date' }),
      row({ employeeId: 'g1', recertState: 'due_soon', moduleId: 'm2' }),
    ]
    expect(buildRecertAnalytics(rows, NOW).kpis.modulesTracked).toBe(2)
  })

  it("excludes non-recurring ('none') rows entirely", () => {
    const rows = [
      row({ employeeId: 'g1', recertState: 'none' }),
      row({ employeeId: 'g2', recertState: 'up_to_date' }),
    ]
    const a = buildRecertAnalytics(rows, NOW)
    expect(a.kpis.totalGuards).toBe(1)
    expect(a.kpis.modulesTracked).toBe(1)
  })

  it('empty input → all zeros, rate 0', () => {
    const a = buildRecertAnalytics([], NOW)
    expect(a.kpis).toEqual({ totalGuards: 0, compliant: 0, dueSoon: 0, overdue: 0, rate: 0, modulesTracked: 0 })
    expect(a.byClient).toEqual([])
    expect(a.aging).toEqual({ d0_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 })
    expect(a.cadenceSourceSplit).toEqual({ module: 0, client: 0, detachment: 0 })
  })
})

describe('buildRecertAnalytics — cohorts', () => {
  it('groups by each dimension and is sorted worst-first (lowest rate first)', () => {
    const rows = [
      // Client A: 1 compliant, 1 overdue → 50%
      row({ employeeId: 'a1', clientId: 'A', clientName: 'Alpha', recertState: 'up_to_date' }),
      row({ employeeId: 'a2', clientId: 'A', clientName: 'Alpha', recertState: 'overdue', dueAt: new Date(NOW - DAY).toISOString() }),
      // Client B: 2 compliant → 100%
      row({ employeeId: 'b1', clientId: 'B', clientName: 'Bravo', recertState: 'up_to_date' }),
      row({ employeeId: 'b2', clientId: 'B', clientName: 'Bravo', recertState: 'up_to_date' }),
    ]
    const a = buildRecertAnalytics(rows, NOW)
    expect(a.byClient.map((c) => c.key)).toEqual(['A', 'B']) // worst rate first
    expect(a.byClient[0]).toMatchObject({ key: 'A', label: 'Alpha', totalGuards: 2, compliant: 1, overdue: 1, rate: 50 })
    expect(a.byClient[1]).toMatchObject({ key: 'B', label: 'Bravo', rate: 100 })
  })

  it('counts a guard at two detachments in each detachment cohort (cohort-local distinctness)', () => {
    const rows = [
      row({ employeeId: 'g1', detachmentId: 'd1', detachmentName: 'D1', recertState: 'up_to_date' }),
      row({ employeeId: 'g1', detachmentId: 'd2', detachmentName: 'D2', recertState: 'overdue', dueAt: new Date(NOW - DAY).toISOString() }),
    ]
    const a = buildRecertAnalytics(rows, NOW)
    expect(a.byDetachment.find((c) => c.key === 'd1')).toMatchObject({ totalGuards: 1, compliant: 1 })
    expect(a.byDetachment.find((c) => c.key === 'd2')).toMatchObject({ totalGuards: 1, overdue: 1 })
    // but the global KPI counts the guard once, by their global worst state (overdue)
    expect(a.kpis.totalGuards).toBe(1)
    expect(a.kpis.overdue).toBe(1)
  })

  it('drops cohort rows with a null key (e.g. no clientId)', () => {
    const rows = [
      row({ employeeId: 'g1', clientId: null, clientName: null, recertState: 'up_to_date' }),
      row({ employeeId: 'g2', clientId: 'B', clientName: 'Bravo', recertState: 'up_to_date' }),
    ]
    expect(buildRecertAnalytics(rows, NOW).byClient.map((c) => c.key)).toEqual(['B'])
  })
})

describe('buildRecertAnalytics — overdue aging', () => {
  it('buckets each overdue guard by oldest overdue dueAt; boundaries at 30/60/90', () => {
    const overdueAt = (days: number) => new Date(NOW - days * DAY).toISOString()
    const rows = [
      row({ employeeId: 'g30', recertState: 'overdue', dueAt: overdueAt(30) }), // → d0_30
      row({ employeeId: 'g31', recertState: 'overdue', dueAt: overdueAt(31) }), // → d31_60
      row({ employeeId: 'g60', recertState: 'overdue', dueAt: overdueAt(60) }), // → d31_60
      row({ employeeId: 'g90', recertState: 'overdue', dueAt: overdueAt(90) }), // → d61_90
      row({ employeeId: 'g91', recertState: 'overdue', dueAt: overdueAt(91) }), // → d90_plus
    ]
    const a = buildRecertAnalytics(rows, NOW)
    expect(a.aging).toEqual({ d0_30: 1, d31_60: 2, d61_90: 1, d90_plus: 1 })
    // sum of aging buckets == overdue guard count
    expect(a.aging.d0_30 + a.aging.d31_60 + a.aging.d61_90 + a.aging.d90_plus).toBe(a.kpis.overdue)
  })

  it('buckets a guard by their OLDEST overdue module', () => {
    const rows = [
      row({ employeeId: 'g1', recertState: 'overdue', moduleId: 'm1', dueAt: new Date(NOW - 5 * DAY).toISOString() }),
      row({ employeeId: 'g1', recertState: 'overdue', moduleId: 'm2', dueAt: new Date(NOW - 95 * DAY).toISOString() }),
    ]
    expect(buildRecertAnalytics(rows, NOW).aging).toEqual({ d0_30: 0, d31_60: 0, d61_90: 0, d90_plus: 1 })
  })
})

describe('buildRecertAnalytics — cadence-source split (overdue cert-rows)', () => {
  it('counts overdue cert-rows by cadence source', () => {
    const od = new Date(NOW - DAY).toISOString()
    const rows = [
      row({ employeeId: 'g1', recertState: 'overdue', dueAt: od, cadenceSource: 'module' }),
      row({ employeeId: 'g2', recertState: 'overdue', dueAt: od, cadenceSource: 'client' }),
      row({ employeeId: 'g3', recertState: 'overdue', dueAt: od, cadenceSource: 'detachment' }),
      row({ employeeId: 'g4', recertState: 'due_soon', cadenceSource: 'client' }), // not overdue → excluded
    ]
    expect(buildRecertAnalytics(rows, NOW).cadenceSourceSplit).toEqual({ module: 1, client: 1, detachment: 1 })
  })
})

describe('office position breakdown', () => {
  it('counts each person once at their worst state, including an unspecified position', () => {
    const a = buildRecertAnalytics([
      row({ employeeId: 'admin', position: 'Administrator', recertState: 'up_to_date' }),
      row({ employeeId: 'admin', position: 'Administrator', recertState: 'overdue' }),
      row({ employeeId: 'manager', position: 'Department Manager', recertState: 'due_soon' }),
      row({ employeeId: 'super', position: 'Super Admin', recertState: 'up_to_date' }),
      row({ employeeId: 'unknown', position: null, recertState: 'up_to_date' }),
    ], NOW)
    expect(a.byPosition.find((p) => p.key === 'Administrator')).toMatchObject({ totalGuards: 1, overdue: 1, compliant: 0 })
    expect(a.byPosition.map((p) => p.key)).toContain('Unspecified')
    expect(a.byPosition.reduce((n, p) => n + p.totalGuards, 0)).toBe(a.kpis.totalGuards)
    expect(a.byPosition.reduce((n, p) => n + p.overdue, 0)).toBe(a.kpis.overdue)
  })
})

describe('buildRecertKpis', () => {
  // Catches the dashboard card and the Analytics tab drifting apart on the headline figures.
  it('equals buildRecertAnalytics(rows).kpis on a multi-module, mixed-state fixture (none rows dropped)', () => {
    const rows = [
      row({ employeeId: 'g1', recertState: 'up_to_date', moduleId: 'm1' }),
      row({ employeeId: 'g1', recertState: 'overdue', moduleId: 'm2' }),
      row({ employeeId: 'g2', recertState: 'due_soon', moduleId: 'm1' }),
      row({ employeeId: 'g2', recertState: 'up_to_date', moduleId: 'm2' }),
      row({ employeeId: 'g3', recertState: 'up_to_date', moduleId: 'm1' }),
      row({ employeeId: 'g4', recertState: 'none', moduleId: 'm3' }),
    ]
    expect(buildRecertKpis(rows)).toEqual(buildRecertAnalytics(rows, NOW).kpis)
    expect(buildRecertKpis(rows)).toMatchObject({ totalGuards: 3, overdue: 1, dueSoon: 1, compliant: 1, modulesTracked: 5 })
  })
})
