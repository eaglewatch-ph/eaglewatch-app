import { describe, it, expect } from 'vitest'
import {
  buildAccountUsage, buildMetricsGroups, formatCalls, formatFailures, formatSeconds, formatUsd, monthProgress, projectMonthEnd,
  shapeMetricRows, spendHistoryMonthKeys, spendMonthLabel, buildSpendTable, type MetricsRow,
} from '../metrics'

const row = (o: Partial<MetricsRow>): MetricsRow => ({
  kind: 'uir', stage: 'review', path: 'live', apiKey: 'main', calls: 0, okCalls: 0, failedCalls: 0, costUsd: 0, latencyN: 0, p50Ms: null, p90Ms: null, ...o,
})

describe('shapeMetricRows', () => {
  it('coerces bigint/numeric strings and keeps null percentiles null', () => {
    expect(shapeMetricRows([
      { kind: 'ci', stage: 'filing', path: 'batch', api_key: 'uir', calls: '3', ok_calls: '2', failed_calls: '1', cost_usd: '1.25000', latency_n: '0', latency_p50_ms: null, latency_p90_ms: null },
    ])).toEqual([{ kind: 'ci', stage: 'filing', path: 'batch', apiKey: 'uir', calls: 3, okCalls: 2, failedCalls: 1, costUsd: 1.25, latencyN: 0, p50Ms: null, p90Ms: null }])
  })
  it('a missing or unknown api_key (an RPC from before the column) reads as the main key', () => {
    const base = { kind: 'ci', stage: 'review', path: 'live', calls: 1 }
    expect(shapeMetricRows([base, { ...base, api_key: 'other' }, { ...base, api_key: null }]).map((r) => r.apiKey)).toEqual(['main', 'main', 'main'])
  })
  it('drops rows of an unknown kind, stage or path, and tolerates a non-array', () => {
    expect(shapeMetricRows([
      { kind: 'xyz', stage: 'review', path: 'live' }, { kind: 'ci', stage: 'x', path: 'live' }, { kind: 'ci', stage: 'review', path: 'x' },
    ])).toEqual([])
    expect(shapeMetricRows(null)).toEqual([])
  })
})

describe('monthProgress', () => {
  it('day of month and month length (leap February, 31-day, 30-day)', () => {
    expect(monthProgress('2026-11-09')).toEqual({ day: 9, daysInMonth: 30 })
    expect(monthProgress('2028-02-29')).toEqual({ day: 29, daysInMonth: 29 })
    expect(monthProgress('2026-12-01')).toEqual({ day: 1, daysInMonth: 31 })
  })
})

describe('buildMetricsGroups', () => {
  it('splits At review / At filing, merges live + overnight, and sums spend', () => {
    const groups = buildMetricsGroups([
      row({ kind: 'uir', path: 'live', calls: 10, okCalls: 9, failedCalls: 1, costUsd: 0.5, latencyN: 9, p50Ms: 4200, p90Ms: 9000 }),
      row({ kind: 'uir', path: 'batch', calls: 4, okCalls: 4, costUsd: 0.2 }),
      row({ kind: 'dar', stage: 'filing', path: 'live', calls: 2, okCalls: 2, costUsd: 0.1, latencyN: 2, p50Ms: 3000, p90Ms: 3500 }),
    ], [])
    expect(groups.map((g) => g.heading)).toEqual(['At review', 'At filing'])
    const uir = groups[0].rows[0]
    expect(uir).toMatchObject({ title: 'UIRs', liveCalls: 10, batchCalls: 4, failedCalls: 1, p50Ms: 4200, p90Ms: 9000 })
    expect(uir.costUsd).toBeCloseTo(0.7)
    expect(uir.failedPct).toBeCloseTo((1 / 14) * 100)
    expect(groups[1].rows[0].title).toBe('DAR')
  })
  it('hides the wait below 5 successful live calls (the gate is >= 5)', () => {
    const at = (n: number) => buildMetricsGroups([row({ calls: n, okCalls: n, latencyN: n, p50Ms: 4000, p90Ms: 5000 })], [])[0].rows[0]
    expect(at(4)).toMatchObject({ p50Ms: null, p90Ms: null, latencyN: 4 })
    expect(at(5)).toMatchObject({ p50Ms: 4000, p90Ms: 5000 })
  })
  it('a batch-only report type has no wait', () => {
    const r = buildMetricsGroups([row({ path: 'batch', calls: 20, okCalls: 20 })], [])[0].rows[0]
    expect(r).toMatchObject({ liveCalls: 0, batchCalls: 20, p50Ms: null })
  })
  it('lists a seeded switch with no calls (zeros), and omits an unseeded kind with no calls', () => {
    const groups = buildMetricsGroups([], ['ci_review', 'uir_filing'])
    expect(groups.map((g) => g.rows.map((r) => r.key))).toEqual([['ci_review'], ['uir_filing']])
    expect(groups[0].rows[0]).toMatchObject({ liveCalls: 0, costUsd: 0, failedPct: null })
  })
  it('failure % is failed ÷ finished; pending calls count in neither', () => {
    const r = buildMetricsGroups([row({ calls: 12, okCalls: 6, failedCalls: 2 })], [])[0].rows[0]
    expect(r.failedPct).toBeCloseTo(25)
  })
})

describe('formatters', () => {
  it('seconds: one decimal under 10 s, whole from 10 s', () => {
    expect(formatSeconds(4249)).toBe('4.2 s')
    expect(formatSeconds(9949)).toBe('9.9 s')
    expect(formatSeconds(10000)).toBe('10 s')
    expect(formatSeconds(12600)).toBe('13 s')
  })
  it('usd and call split', () => {
    expect(formatUsd(3.456)).toBe('$3.46')
    expect(formatCalls(8, 0)).toBe('8 live')
    expect(formatCalls(8, 3)).toBe('8 live · 3 overnight')
  })
  it('failures: bare 0, count + % when > 0, <1% for a sliver', () => {
    expect(formatFailures(0, 0)).toBe('0')
    expect(formatFailures(3, 12.4)).toBe('3 (12%)')
    expect(formatFailures(1, 0.4)).toBe('1 (<1%)')
  })
})

describe('projectMonthEnd', () => {
  it('spend ÷ days elapsed × days in month', () => {
    const p = projectMonthEnd(30, 100, { day: 10, daysInMonth: 30 })
    expect(p.projectedUsd).toBeCloseTo(90)
    expect(p.warn).toBe(true) // 90 > 80% of 100
  })
  it('day 1 extrapolates one day; last day equals the spend', () => {
    expect(projectMonthEnd(2, 100, { day: 1, daysInMonth: 30 }).projectedUsd).toBeCloseTo(60)
    expect(projectMonthEnd(55, 100, { day: 30, daysInMonth: 30 }).projectedUsd).toBeCloseTo(55)
  })
  it('warns only strictly above 80% of a positive cap; a zero cap never warns', () => {
    expect(projectMonthEnd(80, 100, { day: 30, daysInMonth: 30 }).warn).toBe(false)
    expect(projectMonthEnd(80.01, 100, { day: 30, daysInMonth: 30 }).warn).toBe(true)
    expect(projectMonthEnd(10, 0, { day: 5, daysInMonth: 30 }).warn).toBe(false)
  })
  it('clamps a bad day into the month', () => {
    expect(projectMonthEnd(10, 100, { day: 0, daysInMonth: 30 }).projectedUsd).toBeCloseTo(300)
  })
})

describe('spendHistoryMonthKeys / spendMonthLabel', () => {
  it('lists the last six PHT months newest first, across a year boundary', () => {
    expect(spendHistoryMonthKeys('2027-02-14')).toEqual(['2027-02', '2027-01', '2026-12', '2026-11', '2026-10', '2026-09'])
  })
  it('does not skip or repeat a month on a 31st', () => {
    expect(spendHistoryMonthKeys('2026-08-31')).toEqual(['2026-08', '2026-07', '2026-06', '2026-05', '2026-04', '2026-03'])
    expect(spendHistoryMonthKeys('2026-03-31', 3)).toEqual(['2026-03', '2026-02', '2026-01'])
  })
  it('labels a month like "Nov 2026"', () => {
    expect(spendMonthLabel('2026-11')).toBe('Nov 2026')
    expect(spendMonthLabel('2027-01')).toBe('Jan 2027')
  })
})

const LABELS = { main: 'main-acct', uir: 'uir-acct' }

describe('buildSpendTable', () => {
  const months = [
    { month: '2026-11', rows: [row({ kind: 'uir', stage: 'review', path: 'live', calls: 3, costUsd: 1.1 }), row({ kind: 'uir', stage: 'review', path: 'batch', calls: 2, costUsd: 0.4 }), row({ kind: 'uir', stage: 'filing', calls: 1, costUsd: 0.25 })] },
    { month: '2026-10', rows: [row({ kind: 'ci', stage: 'review', calls: 4, costUsd: 2 })] },
    { month: '2026-09', rows: [row({ kind: 'dar', stage: 'filing', calls: 2, costUsd: 0 })] },
    { month: '2026-08', rows: [] },
  ]
  it('pivots to one row per month in the given order, with At review columns before At filing', () => {
    const t = buildSpendTable(months, LABELS)
    expect(t.columns.map((c) => c.key)).toEqual(['ci_review', 'uir_review', 'uir_filing', 'dar_filing'])
    expect(t.columns[1]).toMatchObject({ title: 'UIRs', heading: 'At review' })
    expect(t.rows.map((r) => r.label)).toEqual(['Nov 2026', 'Oct 2026', 'Sep 2026', 'Aug 2026'])
  })
  it('sums live + batch per type and totals every column', () => {
    const t = buildSpendTable(months, LABELS)
    expect(t.rows[0].costs).toEqual({ ci_review: 0, uir_review: 1.5, uir_filing: 0.25, dar_filing: 0 })
    expect(t.rows[0].totalUsd).toBeCloseTo(1.75)
    expect(t.rows[1].totalUsd).toBe(2)
  })
  it('keeps a type that only has calls (no spend) and omits types that are zero throughout', () => {
    const t = buildSpendTable(months, LABELS)
    expect(t.columns.some((c) => c.key === 'dar_filing')).toBe(true)
    expect(t.columns.some((c) => c.kind === 'ias' || c.kind === 'inspection')).toBe(false)
    expect(buildSpendTable([{ month: '2026-11', rows: [row({ kind: 'ci', calls: 0, costUsd: 0 })] }], LABELS).columns).toEqual([])
  })
  it('a month with no rows is all zeros', () => {
    const t = buildSpendTable(months, LABELS)
    expect(t.rows[3]).toMatchObject({ totalUsd: 0, costs: { ci_review: 0, uir_review: 0, uir_filing: 0, dar_filing: 0 } })
  })
})

describe('buildMetricsGroups — a report type spread over both keys', () => {
  // The RPC computes latency per kind/stage/path across ALL keys and repeats it on every api_key row of the group.
  it('sums calls across the keys of a path and shows the report-wide wait ONCE (not summed, not the larger key)', () => {
    const r = buildMetricsGroups([
      row({ apiKey: 'main', calls: 4, okCalls: 4, costUsd: 1, latencyN: 14, p50Ms: 4000, p90Ms: 5000 }),
      row({ apiKey: 'uir', calls: 10, okCalls: 10, costUsd: 2, latencyN: 14, p50Ms: 4000, p90Ms: 5000 }),
      row({ apiKey: 'uir', path: 'batch', calls: 3, okCalls: 3, costUsd: 0.5 }),
      row({ apiKey: 'main', path: 'batch', calls: 2, okCalls: 2, costUsd: 0.25 }),
    ], [])[0].rows[0]
    expect(r).toMatchObject({ liveCalls: 14, batchCalls: 5, costUsd: 3.75, p50Ms: 4000, p90Ms: 5000, latencyN: 14 })
  })
  it('6 x 1 s on the main key + 5 x 60 s on the UIR key shows the combined p90 of 60 s, not the larger key\'s 1 s', () => {
    const r = buildMetricsGroups([
      row({ apiKey: 'main', calls: 6, okCalls: 6, latencyN: 11, p50Ms: 1000, p90Ms: 60000 }),
      row({ apiKey: 'uir', calls: 5, okCalls: 5, latencyN: 11, p50Ms: 1000, p90Ms: 60000 }),
    ], [])[0].rows[0]
    expect(r).toMatchObject({ liveCalls: 11, p50Ms: 1000, p90Ms: 60000, latencyN: 11 })
  })
  it('4 calls on each key (8 together) are enough to show the wait', () => {
    const r = buildMetricsGroups([
      row({ apiKey: 'main', calls: 4, okCalls: 4, latencyN: 8, p50Ms: 3000, p90Ms: 4000 }),
      row({ apiKey: 'uir', calls: 4, okCalls: 4, latencyN: 8, p50Ms: 3000, p90Ms: 4000 }),
    ], [])[0].rows[0]
    expect(r).toMatchObject({ p50Ms: 3000, p90Ms: 4000, latencyN: 8 })
  })
  it('a group that is below the minimum on its report-wide count still hides the wait', () => {
    const r = buildMetricsGroups([
      row({ apiKey: 'main', calls: 2, okCalls: 2, latencyN: 4, p50Ms: 3000, p90Ms: 4000 }),
      row({ apiKey: 'uir', calls: 2, okCalls: 2, latencyN: 4, p50Ms: 3000, p90Ms: 4000 }),
    ], [])[0].rows[0]
    expect(r).toMatchObject({ p50Ms: null, p90Ms: null, latencyN: 4 })
  })
})

describe('buildAccountUsage', () => {
  it('sums calls and spend per account (live + batch, every report type), main first, with the labels', () => {
    const rows = [
      row({ apiKey: 'uir', calls: 3, costUsd: 1.5 }), row({ apiKey: 'uir', path: 'batch', calls: 2, costUsd: 0.5 }),
      row({ kind: 'ci', apiKey: 'main', calls: 5, costUsd: 4 }),
    ]
    expect(buildAccountUsage(rows, LABELS)).toEqual([
      { apiKey: 'main', label: 'main-acct', calls: 5, costUsd: 4 },
      { apiKey: 'uir', label: 'uir-acct', calls: 5, costUsd: 2 },
    ])
  })
  it('leaves out an account with no calls and no spend, and is empty for no rows', () => {
    expect(buildAccountUsage([row({ apiKey: 'main', calls: 1, costUsd: 0.1 })], LABELS).map((a) => a.apiKey)).toEqual(['main'])
    expect(buildAccountUsage([], LABELS)).toEqual([])
  })
})

describe('buildSpendTable — per-account totals', () => {
  const both = [
    { month: '2026-11', rows: [row({ apiKey: 'uir', calls: 3, costUsd: 1.5 }), row({ kind: 'ci', apiKey: 'main', calls: 2, costUsd: 2.25 })] },
    { month: '2026-10', rows: [row({ kind: 'ci', apiKey: 'main', calls: 2, costUsd: 3 })] },
  ]
  it('adds one total per account (main first) when more than one account had spend, summing to the row total', () => {
    const t = buildSpendTable(both, LABELS)
    expect(t.accounts).toEqual([{ apiKey: 'main', label: 'main-acct' }, { apiKey: 'uir', label: 'uir-acct' }])
    expect(t.rows[0].accountCosts).toEqual({ main: 2.25, uir: 1.5 })
    expect(t.rows[1].accountCosts).toEqual({ main: 3, uir: 0 })
    for (const r of t.rows) expect(r.accountCosts.main + r.accountCosts.uir).toBeCloseTo(r.totalUsd)
  })
  it('adds no account columns while only one account is in use (they would repeat Total)', () => {
    expect(buildSpendTable([both[1]], LABELS).accounts).toEqual([])
    expect(buildSpendTable([], LABELS).accounts).toEqual([])
  })
  it('counts an account that only has calls (no spend) as in use', () => {
    const t = buildSpendTable([{ month: '2026-11', rows: [row({ apiKey: 'uir', calls: 1, costUsd: 0 }), row({ kind: 'ci', apiKey: 'main', calls: 1, costUsd: 1 })] }], LABELS)
    expect(t.accounts.map((a) => a.apiKey)).toEqual(['main', 'uir'])
  })
})
