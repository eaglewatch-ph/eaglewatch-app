import { describe, expect, it } from 'vitest'
import {
  KPI_APP_FILL,
  KPI_DERIVED_FILL,
  KPI_DERIVED_ORDER,
  MOVEMENT_IN_NEW_REAPPLY_DIMS,
  aggregateDailyMonthly,
  buildKpiAppMonthly,
  idofEntryHeads,
  awaitingMonthsOf,
  idofMonthly,
  kpiAwaitsImport,
  kpiFillDailyMetricKeys,
  kpiFillLoadFrom,
  lastElapsedMonthPHT,
  monthOf,
} from './kpi-app-fill'
import { KPI_APP_DATA, KPI_ROW_META } from './kpi-rows'
import { METRIC_COVERAGE } from './coverage'
import { KPI_SHEET_ROWS } from './kpi-sheet-data'
import type { MetricCoverage } from './coverage'
import type { StatRow } from './types'

const row = (day: string, metric_key: string, dim: string, value: number, source: StatRow['source'] = 'app'): StatRow => ({
  day,
  metric_key,
  dim,
  value,
  source,
})

// ── Registry drift guards ───────────────────────────────────────────────────

describe('KPI_APP_FILL registry', () => {
  it('every fill key is a documented KPI row that exists in the sheet data', () => {
    const sheetKeys = new Set(KPI_SHEET_ROWS.map((r) => r.key))
    for (const key of Object.keys(KPI_APP_FILL)) {
      expect(KPI_ROW_META[key], `${key} missing from KPI_ROW_META`).toBeTruthy()
      expect(sheetKeys.has(key), `${key} missing from the sheet mirror`).toBe(true)
    }
  })

  it('every derived key is a documented KPI row, listed in evaluation order', () => {
    expect([...KPI_DERIVED_ORDER].sort()).toEqual(Object.keys(KPI_DERIVED_FILL).sort())
    for (const key of KPI_DERIVED_ORDER) {
      expect(KPI_ROW_META[key], `${key} missing from KPI_ROW_META`).toBeTruthy()
      expect(KPI_APP_FILL[key as string], `${key} must not also be a base fill`).toBeUndefined()
    }
  })

  it("every daily term names a dim the coverage registry knows (drift alarm for renamed dims)", () => {
    const coverage = METRIC_COVERAGE as Record<string, MetricCoverage>
    for (const [key, def] of Object.entries(KPI_APP_FILL)) {
      if (def.source !== 'daily') continue
      for (const term of def.terms) {
        const metric = coverage[term.metricKey]
        expect(metric, `${key}: unknown metric ${term.metricKey}`).toBeTruthy()
        // Metrics with an empty dimLabels map still store their single series
        // under dim 'total' (under_investigation, deceased…) — same
        // convention summary-rows.ts relies on.
        const ok = term.dim in metric.dimLabels || term.dim === 'total' || term.dim === ''
        expect(ok, `${key}: dim '${term.dim}' not in ${term.metricKey} dimLabels`).toBe(true)
      }
    }
  })

  it('fillFrom months parse and idof terms only use the idof pseudo-metric', () => {
    for (const [key, def] of Object.entries(KPI_APP_FILL)) {
      expect(def.fillFrom, `${key} fillFrom`).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/)
      if (def.source === 'idof') {
        for (const term of def.terms) {
          expect(term.metricKey).toBe('idof')
          expect(['increase', 'decrease']).toContain(term.dim)
        }
      }
    }
  })

  it('rows the owner ruled dormant are NOT filled', () => {
    const filled = new Set([...Object.keys(KPI_APP_FILL), ...KPI_DERIVED_ORDER])
    for (const dormant of [
      'management.lacking_reliever.4_1',
      'management.lacking_reliever.6_1',
      'accounting.net_increase',
      'accounting.net_decrease',
      'accounting.net_sales_manhours_gd_hds',
      'discipline.turnover_old_formula',
      'deployment.beyond_12_hours_duty.hazard_5_12_hrs',
      'deployment.beyond_12_hours_duty.min_1_4_hrs',
      'deployment.beyond_12_hours_duty.client_request',
    ]) {
      expect(filled.has(dormant), `${dormant} must stay unfilled`).toBe(false)
    }
  })

  it("every filling row carries the 'App-computed' badge — the roadmap stays honest", () => {
    for (const key of [...Object.keys(KPI_APP_FILL), ...KPI_DERIVED_ORDER]) {
      expect(KPI_APP_DATA[key], key).toBe('auto')
    }
  })

  it('the loader scope helpers stay literal and minimal', () => {
    expect(kpiFillDailyMetricKeys()).toEqual([
      'awol_notice',
      'backout',
      'beyond_12h',
      'dismissed',
      'guard_balance',
      'lacking_relievers_4_1',
      'lacking_relievers_6_1',
      'movement_in',
      'movement_out',
      'resigned',
      'suspension',
      'unmanned_post',
    ])
    expect(kpiFillLoadFrom()).toBe('2026-05-01')
  })
})

// ── Month helpers ───────────────────────────────────────────────────────────

describe('month helpers', () => {
  it('lastElapsedMonthPHT is the month before today, across year boundaries', () => {
    expect(lastElapsedMonthPHT('2026-08-24')).toBe('2026-07')
    expect(lastElapsedMonthPHT('2026-01-01')).toBe('2025-12')
  })

  it('monthOf slices the day', () => {
    expect(monthOf('2026-06-15')).toBe('2026-06')
  })
})

// ── Daily aggregation ───────────────────────────────────────────────────────

describe('aggregateDailyMonthly', () => {
  const sumDef = KPI_APP_FILL['discipline.resigned.total']

  it('sums flows over observed days; absent days contribute nothing', () => {
    const out = aggregateDailyMonthly(
      [row('2026-06-01', 'resigned', 'total', 2), row('2026-06-20', 'resigned', 'total', 3)],
      sumDef,
    )
    expect(out['2026-06']).toEqual({ value: 5, observedDays: 2, lastDay: '2026-06-20' })
  })

  it('app rows win over manual rows for the same day', () => {
    const out = aggregateDailyMonthly(
      [row('2026-06-01', 'resigned', 'total', 9, 'manual'), row('2026-06-01', 'resigned', 'total', 2, 'app')],
      sumDef,
    )
    expect(out['2026-06'].value).toBe(2)
  })

  it('sheet rows are ignored entirely', () => {
    const out = aggregateDailyMonthly([row('2026-06-01', 'resigned', 'total', 9, 'sheet')], sumDef)
    expect(out['2026-06']).toBeUndefined()
  })

  it('the dismissed split defs read their own dims (may_reapply / blacklisted)', () => {
    const rows = [
      row('2026-09-01', 'dismissed', 'may_reapply', 2),
      row('2026-09-01', 'dismissed', 'blacklisted', 3),
      row('2026-09-15', 'dismissed', 'blacklisted', 1),
    ]
    const reap = aggregateDailyMonthly(rows, KPI_APP_FILL['discipline.dismissed.may_re_apply'])
    const blk = aggregateDailyMonthly(rows, KPI_APP_FILL['discipline.dismissed.blacklisted'])
    expect(reap['2026-09']).toEqual({ value: 2, observedDays: 1, lastDay: '2026-09-01' })
    expect(blk['2026-09']).toEqual({ value: 4, observedDays: 2, lastDay: '2026-09-15' })
  })

  it('month_end takes the last observed day, not the calendar last day', () => {
    const def = KPI_APP_FILL['hr.active_guards']
    const out = aggregateDailyMonthly(
      [
        row('2026-05-01', 'guard_balance', 'active_workforce', 2001),
        row('2026-05-30', 'guard_balance', 'active_workforce', 1995),
      ],
      def,
    )
    expect(out['2026-05']).toEqual({ value: 1995, observedDays: 2, lastDay: '2026-05-30' })
  })

  it('avg divides by observed days only (stocks over sparse months)', () => {
    const def = KPI_APP_FILL['deployment.demand.4_1']
    const out = aggregateDailyMonthly(
      [
        row('2026-07-01', 'lacking_relievers_4_1', 'total', 170),
        row('2026-07-02', 'lacking_relievers_4_1', 'total', 171.5),
      ],
      def,
    )
    expect(out['2026-07'].value).toBe(170.75)
  })

  it('flags a month hasEstimate when any contributing day carries an estimated share (and only then)', () => {
    const est = (day: string, value: number, estimated: number): StatRow => ({ ...row(day, 'resigned', 'total', value), estimated })
    const out = aggregateDailyMonthly([est('2026-06-01', 2, 0), est('2026-06-20', 3.4, 1.4)], sumDef)
    expect(out['2026-06']).toEqual({ value: 5.4, observedDays: 2, lastDay: '2026-06-20', hasEstimate: true })
    const exact = aggregateDailyMonthly([est('2026-07-01', 2, 0), row('2026-07-02', 'resigned', 'total', 1)], sumDef)
    expect(exact['2026-07']).toEqual({ value: 3, observedDays: 2, lastDay: '2026-07-02' })
    expect(exact['2026-07'].hasEstimate).toBeUndefined()
  })

  it('takes the estimated share from the row that wins the day (app over manual)', () => {
    const manualEst: StatRow = { ...row('2026-06-01', 'resigned', 'total', 9, 'manual'), estimated: 3 }
    const appExact = row('2026-06-01', 'resigned', 'total', 2, 'app')
    const out = aggregateDailyMonthly([manualEst, appExact], sumDef)
    expect(out['2026-06'].value).toBe(2)
    expect(out['2026-06'].hasEstimate).toBeUndefined()
  })

  it('keeps the fractions of an estimated month — rounding happens at display, never here', () => {
    const est = (day: string, value: number, estimated: number): StatRow => ({ ...row(day, 'resigned', 'total', value), estimated })
    // Three spread days: 1.3333 + 2.3333 + 0.4001 = 4.0667 (round2 would have printed 4.07).
    const out = aggregateDailyMonthly(
      [est('2026-06-01', 1.3333, 1.3333), est('2026-06-02', 2.3333, 2.3333), est('2026-06-03', 0.4001, 0.4001)],
      sumDef,
    )
    expect(out['2026-06'].value).toBe(4.0667)
    expect(out['2026-06'].hasEstimate).toBe(true)
  })

  it('an estimated average keeps four decimals; an exact one keeps today’s two', () => {
    const avgDef = KPI_APP_FILL['deployment.demand.4_1']
    const e = (day: string, value: number, estimated: number): StatRow => ({
      ...row(day, 'lacking_relievers_4_1', 'total', value),
      estimated,
    })
    const estimatedAvg = aggregateDailyMonthly(
      [e('2026-07-01', 100, 0.3333), e('2026-07-02', 101, 0), e('2026-07-03', 101, 0)],
      avgDef,
    )
    expect(estimatedAvg['2026-07'].value).toBe(100.6667)
    const exactAvg = aggregateDailyMonthly(
      [
        row('2026-07-01', 'lacking_relievers_4_1', 'total', 100),
        row('2026-07-02', 'lacking_relievers_4_1', 'total', 101),
        row('2026-07-03', 'lacking_relievers_4_1', 'total', 101),
      ],
      avgDef,
    )
    expect(exactAvg['2026-07'].value).toBe(100.67)
  })

  it('multi-term signed sums tolerate absent terms as zero (back-to-duty = total − new/re-apply)', () => {
    const def = KPI_APP_FILL['deployment.net_movement.back_to_duty']
    const out = aggregateDailyMonthly(
      [
        row('2026-06-01', 'movement_in', 'total', 20),
        row('2026-06-01', 'movement_in', 'for_interview', 4),
        row('2026-06-01', 'movement_in', 'resigned', 1),
        // 06-02: only the total — every subtracted origin absent → all back-to-duty.
        row('2026-06-02', 'movement_in', 'total', 7),
      ],
      def,
    )
    expect(out['2026-06'].value).toBe(15 + 7)
  })

  it('the new/re-apply dims and the subtraction stay in lockstep', () => {
    const deployed = KPI_APP_FILL['deployment.net_movement.deployed_new_reapply']
    const btd = KPI_APP_FILL['deployment.net_movement.back_to_duty']
    expect(deployed.terms.map((t) => t.dim).sort()).toEqual([...MOVEMENT_IN_NEW_REAPPLY_DIMS].sort())
    const subtracted = btd.terms.filter((t) => t.sign === -1).map((t) => t.dim)
    expect(subtracted.sort()).toEqual([...MOVEMENT_IN_NEW_REAPPLY_DIMS].sort())
  })
})

// ── IDOF rollup ─────────────────────────────────────────────────────────────

describe('idofMonthly', () => {
  it('an entry counts its peak day-of-week head count', () => {
    expect(idofEntryHeads({ start_date: '2026-06-05', request_type: 'increase', dowCounts: [1, 2, null, 5, 2, 1, 0] })).toBe(5)
  })

  it('groups heads by start month and request type', () => {
    const out = idofMonthly([
      { start_date: '2026-06-05', request_type: 'increase', dowCounts: [1, 1, 1, 1, 1, 1, 1] },
      { start_date: '2026-06-20', request_type: 'increase', dowCounts: [2, 2, 2, 2, 2, 2, 2] },
      { start_date: '2026-06-08', request_type: 'decrease', dowCounts: [4, 4, 4, 4, 4, 4, 4] },
      { start_date: '2026-07-01', request_type: 'increase', dowCounts: [3, 3, 3, 3, 3, 3, 3] },
    ])
    expect(out.increase).toEqual({ '2026-06': 3, '2026-07': 3 })
    expect(out.decrease).toEqual({ '2026-06': 4 })
  })
})

// ── buildKpiAppMonthly ──────────────────────────────────────────────────────

describe('buildKpiAppMonthly', () => {
  it('clamps to [fillFrom, lastElapsedMonth] and routes the current month to mtd', () => {
    const daily = [
      row('2026-05-15', 'resigned', 'total', 9), // before fillFrom 2026-06 → dropped
      row('2026-06-10', 'resigned', 'total', 3),
      row('2026-07-10', 'resigned', 'total', 4),
      row('2026-08-10', 'resigned', 'total', 5), // current month → mtd
    ]
    const out = buildKpiAppMonthly(daily, [], '2026-08-24')
    expect(out.lastElapsedMonth).toBe('2026-07')
    expect(out.mtdMonth).toBe('2026-08')
    expect(out.values['discipline.resigned.total']).toEqual({ '2026-06': 3, '2026-07': 4 })
    expect(out.mtd['discipline.resigned.total']).toBe(5)
  })

  it('a stock month under minObservedDays does not fill', () => {
    const daily = Array.from({ length: 14 }, (_, i) =>
      row(`2026-07-${String(i + 1).padStart(2, '0')}`, 'lacking_relievers_4_1', 'total', 100),
    )
    const out = buildKpiAppMonthly(daily, [], '2026-08-24')
    expect(out.values['deployment.demand.4_1']).toEqual({})
  })

  it('quiet IDOF months inside the window fill as zero — no changes filed is a real zero', () => {
    const out = buildKpiAppMonthly(
      [],
      [{ start_date: '2026-07-02', request_type: 'increase', dowCounts: [2, 2, 2, 2, 2, 2, 2] }],
      '2026-08-24',
    )
    expect(out.values['deployment.idof.increase']).toEqual({ '2026-06': 0, '2026-07': 2 })
    expect(out.values['deployment.idof.decrease']).toEqual({ '2026-06': 0, '2026-07': 0 })
    expect(out.values['deployment.idof.total']).toEqual({ '2026-06': 0, '2026-07': 2 })
    expect(out.mtd['deployment.idof.increase']).toBe(0)
  })

  it('carries which months and the month-to-date value include an estimated share (T7 marks them ≈)', () => {
    const est = (day: string, value: number, estimated: number): StatRow => ({ ...row(day, 'resigned', 'total', value), estimated })
    const daily = [
      est('2026-06-10', 3, 0),
      est('2026-07-10', 4.5, 1.5),
      est('2026-08-10', 5.25, 0.25), // current month → mtd
    ]
    const out = buildKpiAppMonthly(daily, [], '2026-08-24')
    // values are untouched by the carry
    expect(out.values['discipline.resigned.total']).toEqual({ '2026-06': 3, '2026-07': 4.5 })
    expect(out.estimated?.['discipline.resigned.total']).toEqual({ '2026-07': true })
    expect(out.mtdEstimated?.['discipline.resigned.total']).toBe(true)
    // a row with only exact days has no entries at all
    expect(out.estimated?.['discipline.suspended'] ?? {}).toEqual({})
    expect(out.mtdEstimated?.['discipline.suspended']).toBeUndefined()
  })
})

describe('awaiting-import months (provisional)', () => {
  const state = (day: string, awaiting: boolean) => ({ day, awaiting })

  it('awaitingMonthsOf lists each month that holds at least one awaiting day', () => {
    expect(
      awaitingMonthsOf([
        state('2026-09-29', false),
        state('2026-09-30', true),
        state('2026-10-01', true),
        state('2026-10-02', true),
        state('2026-08-15', false),
      ]),
    ).toEqual({ '2026-09': true, '2026-10': true })
    expect(awaitingMonthsOf([])).toEqual({})
  })

  it('buildKpiAppMonthly carries them (and an omitted import state means none)', () => {
    const daily = [row('2026-07-10', 'resigned', 'total', 4)]
    expect(buildKpiAppMonthly(daily, [], '2026-08-24', null, [state('2026-07-31', true)]).awaitingMonths).toEqual({
      '2026-07': true,
    })
    expect(buildKpiAppMonthly(daily, [], '2026-08-24').awaitingMonths).toEqual({})
  })

  it('only rows that read an import-spread movement metric can be awaiting', () => {
    expect(kpiAwaitsImport('discipline.resigned.total')).toBe(true)
    expect(kpiAwaitsImport('deployment.net_movement.back_to_duty')).toBe(true)
    expect(kpiAwaitsImport('discipline.awol_permanent')).toBe(true)
    // snapshots, the nightly sweep, the IDOF ledger and the document history are not spread by an import
    expect(kpiAwaitsImport('hr.active_guards')).toBe(false)
    expect(kpiAwaitsImport('deployment.unmanned_post.total')).toBe(false)
    expect(kpiAwaitsImport('deployment.demand.4_1')).toBe(false)
    expect(kpiAwaitsImport('deployment.idof.increase')).toBe(false)
    expect(kpiAwaitsImport('deployment.expired_201.nbi')).toBe(false)
    expect(kpiAwaitsImport('not.a.row')).toBe(false)
  })
})

// ── Derived formulas ────────────────────────────────────────────────────────

describe('KPI_DERIVED_FILL', () => {
  const gridGet =
    (grid: Record<string, Record<string, number>>) =>
    (rowKey: string, month: string): number | null =>
      grid[rowKey]?.[month] ?? null

  it('grand total = resigned + dismissed + AWOL permanent, strict on all three', () => {
    const def = KPI_DERIVED_FILL['discipline.grand_total_permanent_out']
    const get = gridGet({
      'discipline.resigned.total': { '2026-01': 54 },
      'discipline.dismissed.total': { '2026-01': 56 },
      'discipline.awol_permanent': { '2026-01': 17 },
    })
    expect(def.compute(get, '2026-01')).toBe(127)
    expect(def.compute(get, '2026-02')).toBeNull()
  })

  it("net movement reproduces the sheet's own printed 2026 totals from its sub-rows", () => {
    // The regression that pins the recovered arithmetic: deployed + back to
    // duty − temporary/permanent out − IDOF net, against the five months the
    // sheet printed (Jan −51, Feb 36, Mar 0, Apr −23, May −49).
    const def = KPI_DERIVED_FILL['deployment.net_movement.total']
    const get = gridGet({
      'deployment.net_movement.deployed_new_reapply': { '2026-01': 65, '2026-02': 132, '2026-03': 105, '2026-04': 83, '2026-05': 40 },
      'deployment.net_movement.back_to_duty': { '2026-01': 294, '2026-02': 295, '2026-03': 296, '2026-04': 334, '2026-05': 99 },
      'deployment.net_movement.temp_perm_out': { '2026-01': 426, '2026-02': 395, '2026-03': 405, '2026-04': 448, '2026-05': 186 },
      'deployment.net_movement.idof_total': { '2026-01': -16, '2026-02': -4, '2026-03': -4, '2026-04': -8, '2026-05': 2 },
    })
    expect(def.compute(get, '2026-01')).toBe(-51)
    expect(def.compute(get, '2026-02')).toBe(36)
    expect(def.compute(get, '2026-03')).toBe(0)
    expect(def.compute(get, '2026-04')).toBe(-23)
    expect(def.compute(get, '2026-05')).toBe(-49)
  })

  it('turnover annualizes the YTD exits over month-end headcount, strict on every YTD month', () => {
    const def = KPI_DERIVED_FILL['discipline.turnover_new_formula']
    const get = gridGet({
      'discipline.grand_total_permanent_out': { '2026-01': 127, '2026-02': 63, '2026-03': 83 },
      'hr.active_guards': { '2026-03': 1935 },
    })
    // (127+63+83)/3*12/1935*100 = 56.434… → 56.4
    expect(def.compute(get, '2026-03')).toBe(56.4)
    // February needs Jan+Feb grand totals AND Feb headcount — headcount absent → null.
    expect(def.compute(get, '2026-02')).toBeNull()
  })

  it('turnover never fills history and never previews month-to-date', () => {
    const def = KPI_DERIVED_FILL['discipline.turnover_new_formula']
    expect(def.fillFrom).toBe('2026-03')
    expect(def.mtd).toBe(false)
  })
})

// ── Expired 201 (doc201 source) ─────────────────────────────────────────────

describe('Expired 201 fill from the expired-documents history', () => {
  const EXPIRED_KEYS: Record<string, string> = {
    'deployment.expired_201.nbi': 'nbi_clearance',
    'deployment.expired_201.police': 'police_clearance',
    'deployment.expired_201.barangay': 'barangay_clearance',
    'deployment.expired_201.neuro': 'neuro_psych',
    'deployment.expired_201.drugtest': 'drug_test',
  }
  const hist = (month: string, doc_key: string, expired_count: number) => ({ month, doc_key, expired_count })

  it('registers the five rows as month-end stocks from 2026-01, comparable, with a provenance note', () => {
    for (const [rowKey, docKey] of Object.entries(EXPIRED_KEYS)) {
      const def = KPI_APP_FILL[rowKey]
      expect(def, rowKey).toBeTruthy()
      expect(def.source).toBe('doc201')
      expect(def.terms).toEqual([{ metricKey: 'doc201', dim: docKey }])
      expect(def.basis).toBe('month_end')
      expect(def.fillFrom).toBe('2026-01')
      expect(def.comparable).toBe(true)
      expect(def.fillNote).toMatch(/minimum/i)
      expect(def.fillNote).toMatch(/20 Jul 2026/)
      expect(def.fillNote).toMatch(/frozen/i)
      // A level, never a flow: the year column must not sum months of a backlog.
      expect(KPI_ROW_META[rowKey].agg).toBe('avg')
    }
  })

  it('maps the five doc keys to their sheet rows and ignores APE / chest / LESC', () => {
    const history = [
      hist('2026-01', 'nbi_clearance', 10),
      hist('2026-01', 'police_clearance', 20),
      hist('2026-01', 'barangay_clearance', 30),
      hist('2026-01', 'neuro_psych', 40),
      hist('2026-01', 'drug_test', 50),
      hist('2026-01', 'medical_cert', 999),
      hist('2026-01', 'chest_xray', 999),
      hist('2026-01', 'lesc', 999),
    ]
    const out = buildKpiAppMonthly([], [], '2026-08-24', history)
    expect(out.values['deployment.expired_201.nbi']['2026-01']).toBe(10)
    expect(out.values['deployment.expired_201.police']['2026-01']).toBe(20)
    expect(out.values['deployment.expired_201.barangay']['2026-01']).toBe(30)
    expect(out.values['deployment.expired_201.neuro']['2026-01']).toBe(40)
    expect(out.values['deployment.expired_201.drugtest']['2026-01']).toBe(50)
  })

  it('fills only fully elapsed months in the window; the current month is the provisional preview', () => {
    const history = [
      hist('2025-12', 'nbi_clearance', 7), // before fillFrom → dropped
      hist('2026-01', 'nbi_clearance', 11),
      hist('2026-07', 'nbi_clearance', 12), // last elapsed
      hist('2026-08', 'nbi_clearance', 13), // current month → mtd only
    ]
    const out = buildKpiAppMonthly([], [], '2026-08-24', history)
    // 2026-02..06 returned no rows from a successful query: real zeros, not blanks.
    expect(out.values['deployment.expired_201.nbi']).toEqual({
      '2026-01': 11, '2026-02': 0, '2026-03': 0, '2026-04': 0, '2026-05': 0, '2026-06': 0, '2026-07': 12,
    })
    expect(out.mtd['deployment.expired_201.nbi']).toBe(13)
  })

  it('a doc type missing from an observed month is a real zero; a successful query with no rows for a month is zero too', () => {
    const history = [hist('2026-01', 'nbi_clearance', 5), hist('2026-03', 'police_clearance', 8)]
    const out = buildKpiAppMonthly([], [], '2026-04-10', history)
    expect(out.values['deployment.expired_201.police']).toEqual({ '2026-01': 0, '2026-02': 0, '2026-03': 8 })
    expect(out.values['deployment.expired_201.nbi']).toEqual({ '2026-01': 5, '2026-02': 0, '2026-03': 0 })
  })

  it('a successful query with no rows at all zero-fills every month from fillFrom to the last elapsed, and the current month preview', () => {
    const out = buildKpiAppMonthly([], [], '2026-04-10', [])
    for (const rowKey of Object.keys(EXPIRED_KEYS)) {
      expect(out.values[rowKey]).toEqual({ '2026-01': 0, '2026-02': 0, '2026-03': 0 })
      expect(out.mtd[rowKey]).toBe(0)
    }
  })

  it('a month with no rows (empty frozen snapshot) between observed months is 0 for all five rows', () => {
    const history = [hist('2026-01', 'nbi_clearance', 5), hist('2026-03', 'nbi_clearance', 6)]
    const out = buildKpiAppMonthly([], [], '2026-08-24', history)
    for (const rowKey of Object.keys(EXPIRED_KEYS)) {
      expect(out.values[rowKey]['2026-02'], rowKey).toBe(0)
      expect(out.values[rowKey]['2026-07'], rowKey).toBe(0)
    }
  })

  it('a failed query (null) leaves every Expired 201 row blank — no crash', () => {
    for (const out of [buildKpiAppMonthly([], [], '2026-08-24', null), buildKpiAppMonthly([], [], '2026-08-24')]) {
      for (const rowKey of Object.keys(EXPIRED_KEYS)) {
        expect(out.values[rowKey]).toEqual({})
        expect(out.mtd[rowKey]).toBeUndefined()
      }
    }
  })

  it('does not move the daily loader window or metric scope', () => {
    expect(kpiFillLoadFrom()).toBe('2026-05-01')
    expect(kpiFillDailyMetricKeys()).not.toContain('doc201')
  })
})
