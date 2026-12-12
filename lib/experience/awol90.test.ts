import { describe, it, expect } from 'vitest'
import { DAYS_PER_YEAR } from './constants'
import { earlyAttritionByReason } from './early-attrition'
import {
  AWOL_EXIT_REASON, HIGH_CHURN_MIN_EARLY_AWOL,
  awol90Kpis, awolHireCohorts, awolRows, awolTimingBuckets,
  earlyAwolByUnit, earlyAwolGuardRows, earlyAwolRows, hireEvents, highChurnUnits, tenureDays,
} from './awol90'
import type { EpisodeRow, LostRow } from './types'

/** Minimal LostRow with a stint of `days` whole days (null = undated). */
function lost(days: number | null, over: Partial<LostRow> = {}): LostRow {
  return {
    id: over.id ?? 'g1',
    name: over.name ?? 'Guard',
    code: null,
    exitDate: over.exitDate ?? '2026-06-15',
    reason: over.reason ?? AWOL_EXIT_REASON,
    detachmentId: over.detachmentId !== undefined ? over.detachmentId : 'det-a',
    detachment: over.detachment ?? 'Det A',
    tenureAtExitYears: days == null ? null : days / DAYS_PER_YEAR,
    totalYearsLost: 0,
    ...over,
  }
}

function ep(over: Partial<EpisodeRow>): EpisodeRow {
  return {
    employee_id: 'g1', start_date: '2026-01-10', end_date: null,
    exit_reason: null, detachment_id: 'det-a', ...over,
  }
}

describe('tenureDays', () => {
  it('round-trips the integer day count through tenureAtExitYears', () => {
    for (const d of [0, 1, 89, 90, 365, 10_000]) {
      expect(tenureDays(lost(d))).toBe(d)
    }
  })
  it('null for undated rows — unknown, not 0', () => {
    expect(tenureDays(lost(null))).toBeNull()
  })
})

describe('awolRows / earlyAwolRows', () => {
  it('filters to awol_permanent; early additionally requires a dated stint under 90 days', () => {
    const rows = [
      lost(10),                              // early AWOL
      lost(89),                              // early AWOL (last qualifying day)
      lost(90),                              // AWOL, not early (day 90 = 91st day)
      lost(null),                            // undated AWOL — never early
      lost(5, { reason: 'resigned' }),       // early but not AWOL
    ]
    expect(awolRows(rows)).toHaveLength(4)
    expect(earlyAwolRows(rows).map(r => tenureDays(r))).toEqual([10, 89])
  })
})

describe('awol90Kpis', () => {
  it('splits dated/undated and rates only over dated', () => {
    const k = awol90Kpis([lost(10), lost(50), lost(200), lost(null)])
    expect(k).toMatchObject({ early: 2, dated: 3, undated: 1, total: 4 })
    expect(k.pctOfAwol).toBeCloseTo((2 / 3) * 100)
  })
  it('median and first-month share are over the EARLY rows only', () => {
    const k = awol90Kpis([lost(10), lost(20), lost(60), lost(300)])
    expect(k.medianDaysToAwol).toBe(20)
    expect(k.firstMonthSharePct).toBeCloseTo((2 / 3) * 100)
  })
  it('all-null when there are no AWOLs at all — not confident zeros', () => {
    const k = awol90Kpis([lost(5, { reason: 'backout' })])
    expect(k.total).toBe(0)
    expect(k.pctOfAwol).toBeNull()
    expect(k.medianDaysToAwol).toBeNull()
    expect(k.firstMonthSharePct).toBeNull()
  })
  it('reconciles with earlyAttritionByReason for the awol slice', () => {
    const rows = [lost(10), lost(89), lost(90), lost(null), lost(5, { reason: 'backout' })]
    const byReason = earlyAttritionByReason(rows).find(r => r.reason === AWOL_EXIT_REASON)
    const k = awol90Kpis(rows)
    expect(k.early).toBe(byReason?.early)
    expect(k.dated).toBe(byReason?.dated)
    expect(k.pctOfAwol).toBe(byReason?.pct)
  })
})

describe('awolTimingBuckets', () => {
  it('buckets on half-open bounds and always emits all four buckets', () => {
    const b = awolTimingBuckets([lost(0), lost(14), lost(15), lost(29), lost(30), lost(59), lost(60), lost(89), lost(90)])
    expect(b.map(x => x.count)).toEqual([2, 2, 2, 2]) // day 90 is out entirely
  })
  it('zero-fills when nothing is early', () => {
    expect(awolTimingBuckets([lost(120)]).map(x => x.count)).toEqual([0, 0, 0, 0])
  })
})

describe('hireEvents', () => {
  const TODAY = '2026-08-11'

  it('folds a transfer (no terminal exit between starts) into one stint, keeping the FIRST episode detachment', () => {
    const events = hireEvents([
      ep({ start_date: '2026-03-01', detachment_id: 'det-b' }),
      ep({ start_date: '2026-01-10', detachment_id: 'det-a' }),
      ep({ employee_id: 'g2', start_date: '2026-02-02', detachment_id: null }),
      ep({ employee_id: 'g3', start_date: null }),
    ], [], TODAY)
    expect(events).toHaveLength(2)
    expect(events.find(e => e.employeeId === 'g1')).toMatchObject({ hireDate: '2026-01-10', detachmentId: 'det-a' })
    expect(events.find(e => e.employeeId === 'g2')?.detachmentId).toBeNull()
  })

  it('a start AFTER a terminal exit is a NEW hire event (rehire), with the rehire episode detachment', () => {
    const events = hireEvents(
      [
        ep({ start_date: '2025-10-01', detachment_id: 'det-a' }),
        ep({ start_date: '2026-03-01', detachment_id: 'det-b' }),
      ],
      [ep({ start_date: '2025-10-01', end_date: '2025-11-01', exit_reason: AWOL_EXIT_REASON })],
      TODAY,
    )
    expect(events).toHaveLength(2)
    expect(events.map(e => `${e.hireDate}@${e.detachmentId}`).sort())
      .toEqual(['2025-10-01@det-a', '2026-03-01@det-b'])
  })

  it('a terminal exit BEFORE the first counted start does not split anything', () => {
    const events = hireEvents(
      [ep({ start_date: '2026-01-10' }), ep({ start_date: '2026-02-01' })],
      [ep({ start_date: '2024-01-01', end_date: '2024-06-01', exit_reason: 'resigned' })],
      TODAY,
    )
    expect(events).toHaveLength(1)
  })

  it('excludes future-dated starts (data-entry typos)', () => {
    const events = hireEvents([ep({ start_date: '2027-03-01' })], [], TODAY)
    expect(events).toHaveLength(0)
  })
})

describe('earlyAwolByUnit', () => {
  const resolve = (d: string | null) => (d ? { id: d, label: `Det ${d}` } : null)

  it('counts early/all AWOLs and hires per unit; sorts by early desc', () => {
    const rows = [
      lost(10, { id: 'a', detachmentId: 'A' }),
      lost(20, { id: 'b', detachmentId: 'A' }),
      lost(400, { id: 'c', detachmentId: 'A' }),
      lost(15, { id: 'd', detachmentId: 'B' }),
      lost(null, { id: 'e', detachmentId: 'B' }),
    ]
    const hires = hireEvents([
      ep({ employee_id: 'h1', detachment_id: 'A' }),
      ep({ employee_id: 'h2', detachment_id: 'A' }),
      ep({ employee_id: 'h3', detachment_id: 'B' }),
      ep({ employee_id: 'h4', detachment_id: 'C' }), // no AWOL at C — no row
    ], [], '2026-08-11')
    const { rows: units, unresolvedEarly } = earlyAwolByUnit(rows, hires, resolve)
    expect(units.map(u => u.id)).toEqual(['A', 'B'])
    expect(units[0]).toMatchObject({ earlyAwol: 2, allAwol: 3, hires: 2 })
    expect(units[0].ratePerHirePct).toBeCloseTo(100)
    expect(units[1]).toMatchObject({ earlyAwol: 1, allAwol: 2, hires: 1 })
    expect(unresolvedEarly).toBe(0)
  })
  it('null rate (not 0, not ∞) when a unit has AWOLs but no window hires', () => {
    const { rows: units } = earlyAwolByUnit([lost(10, { detachmentId: 'A' })], [], resolve)
    expect(units[0].hires).toBe(0)
    expect(units[0].ratePerHirePct).toBeNull()
  })
  it('reports resolver-dropped early AWOLs instead of silently losing them', () => {
    const { rows: units, unresolvedEarly } = earlyAwolByUnit(
      [lost(10, { detachmentId: null }), lost(200, { detachmentId: null })], [], resolve,
    )
    expect(units).toHaveLength(0)
    expect(unresolvedEarly).toBe(1) // only the EARLY one; the late one was never the subject
  })
  it('unit totals reconcile with the aggregate KPI', () => {
    const rows = [
      lost(10, { id: 'a', detachmentId: 'A' }),
      lost(15, { id: 'b', detachmentId: 'B' }),
      lost(200, { id: 'c', detachmentId: 'B' }),
    ]
    const { rows: units } = earlyAwolByUnit(rows, [], resolve)
    const k = awol90Kpis(rows)
    expect(units.reduce((s, u) => s + u.earlyAwol, 0)).toBe(k.early)
    expect(units.reduce((s, u) => s + u.allAwol, 0)).toBe(k.total)
  })
})

describe('awolHireCohorts', () => {
  const today = '2026-08-11'

  it('buckets hires by month and counts AWOL within 90 days of the hire', () => {
    const hires = [
      { employeeId: 'g1', hireDate: '2026-01-10', detachmentId: null },
      { employeeId: 'g2', hireDate: '2026-01-20', detachmentId: null },
      { employeeId: 'g3', hireDate: '2026-02-05', detachmentId: null },
    ]
    const eps = [
      // g1: AWOL on day 30 of the Jan hire.
      ep({ employee_id: 'g1', start_date: '2026-01-10', end_date: '2026-02-09', exit_reason: AWOL_EXIT_REASON }),
      // g2: AWOL on day 95 — outside the 90.
      ep({ employee_id: 'g2', start_date: '2026-01-20', end_date: '2026-04-25', exit_reason: AWOL_EXIT_REASON }),
      // g3: resigned, not AWOL.
      ep({ employee_id: 'g3', start_date: '2026-02-05', end_date: '2026-02-20', exit_reason: 'resigned' }),
    ]
    const cohorts = awolHireCohorts(hires, eps, today)
    const jan = cohorts.find(c => c.month === '2026-01')
    expect(jan).toMatchObject({ hires: 2, awolLt90: 1 })
    expect(jan?.pct).toBeCloseTo(50)
    expect(cohorts.find(c => c.month === '2026-02')).toMatchObject({ hires: 1, awolLt90: 0 })
  })

  it('an AWOL that ended BEFORE the hire (prior stint) never counts against the new cohort', () => {
    const hires = [{ employeeId: 'g1', hireDate: '2026-06-01', detachmentId: null }]
    const eps = [ep({ employee_id: 'g1', start_date: '2026-01-01', end_date: '2026-03-01', exit_reason: AWOL_EXIT_REASON })]
    expect(awolHireCohorts(hires, eps, today).find(c => c.month === '2026-06')?.awolLt90).toBe(0)
  })

  it('counts an early AWOL the deduped lost rows would hide behind a later rehire exit', () => {
    // Hired Jan, AWOL Feb (<90d), rehired May, resigned Jul: lostRows keeps
    // only the July exit, but the Jan cohort still burned a hire.
    const hires = [{ employeeId: 'g1', hireDate: '2026-01-10', detachmentId: null }]
    const eps = [
      ep({ employee_id: 'g1', start_date: '2026-01-10', end_date: '2026-02-15', exit_reason: AWOL_EXIT_REASON }),
      ep({ employee_id: 'g1', start_date: '2026-05-01', end_date: '2026-07-10', exit_reason: 'resigned' }),
    ]
    expect(awolHireCohorts(hires, eps, today).find(c => c.month === '2026-01')?.awolLt90).toBe(1)
  })

  it('end-to-end rehire regression: BOTH stints of a hire→AWOL→rehire→AWOL guard land in their cohorts', () => {
    // The adversarial-review finding: with one-hire-per-guard dedup, the Mar
    // rehire joined no cohort and its Apr AWOL (day 31) counted nowhere.
    const eps = [
      ep({ employee_id: 'g1', start_date: '2025-10-01', end_date: '2025-11-01', exit_reason: AWOL_EXIT_REASON }),
      ep({ employee_id: 'g1', start_date: '2026-03-01', end_date: '2026-04-01', exit_reason: AWOL_EXIT_REASON }),
    ]
    const hires = hireEvents(eps, eps, today)
    const cohorts = awolHireCohorts(hires, eps, today)
    expect(cohorts.find(c => c.month === '2025-10')).toMatchObject({ hires: 1, awolLt90: 1 })
    expect(cohorts.find(c => c.month === '2026-03')).toMatchObject({ hires: 1, awolLt90: 1 })
  })

  it('emits all 12 trailing months with null pct on hire-less months', () => {
    const cohorts = awolHireCohorts([], [], today)
    expect(cohorts).toHaveLength(12)
    expect(cohorts[0].month).toBe('2025-09')
    expect(cohorts.every(c => c.pct === null && c.hires === 0)).toBe(true)
  })

  it('maturity = last day of month + 90 ≤ today', () => {
    const cohorts = awolHireCohorts([], [], today)
    const by = Object.fromEntries(cohorts.map(c => [c.month, c.mature]))
    expect(by['2026-04']).toBe(true)   // Apr 30 + 90 = Jul 29 ≤ Aug 11
    expect(by['2026-05']).toBe(false)  // May 31 + 90 = Aug 29 > Aug 11
    expect(by['2026-08']).toBe(false)  // in-progress month
  })
})

describe('highChurnUnits', () => {
  it(`keeps units at >= ${HIGH_CHURN_MIN_EARLY_AWOL} early AWOLs, preserving order`, () => {
    const mk = (id: string, earlyAwol: number) =>
      ({ id, label: id, earlyAwol, allAwol: earlyAwol, hires: 0, ratePerHirePct: null })
    const out = highChurnUnits([mk('A', 15), mk('B', 3), mk('C', 2), mk('D', 0)])
    expect(out.map(u => u.id)).toEqual(['A', 'B'])
  })
})

describe('earlyAwolGuardRows', () => {
  it('reconstructs the hire date exactly and resolves the client', () => {
    const rows = earlyAwolGuardRows(
      [lost(30, { exitDate: '2026-06-15', detachmentId: 'det-a' }), lost(200)],
      d => (d === 'det-a' ? 'Client A' : null),
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      hireDate: '2026-05-16', exitDate: '2026-06-15', daysToAwol: 30, client: 'Client A',
    })
  })
  it('sorts newest exit first', () => {
    const rows = earlyAwolGuardRows(
      [lost(10, { id: 'a', exitDate: '2026-03-01' }), lost(10, { id: 'b', exitDate: '2026-07-01' })],
      () => null,
    )
    expect(rows.map(r => r.exitDate)).toEqual(['2026-07-01', '2026-03-01'])
  })
})
