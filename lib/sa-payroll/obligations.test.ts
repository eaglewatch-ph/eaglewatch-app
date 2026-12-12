// lib/sa-payroll/obligations.test.ts
//
// The whole point of this module is that "who owes a payroll DMC" is NOT
// answerable from the sa_payroll_dmcs table, so the tests that matter are the
// ones about rows that do not exist:
//   - an SA who never opened a period must show as `missing`, not be absent;
//   - a period that hasn't started must not be owed by anyone;
//   - a period with no submission deadline can be elapsed but never overdue.

import { describe, it, expect } from 'vitest'
import {
  computeComplianceRows,
  computeObligations,
  dmcStatus,
  owedBySa,
  type DmcEvidence,
} from './obligations'
import type { SaPeriod } from './periods'

const TODAY = '2026-08-18'

const P1: SaPeriod = { id: 'p1', period_code: '1526', start_date: '2026-08-01', end_date: '2026-08-15' }
const P2: SaPeriod = { id: 'p2', period_code: '1426', start_date: '2026-07-16', end_date: '2026-07-31' }
const CURRENT: SaPeriod = { id: 'pc', period_code: '1626', start_date: '2026-08-16', end_date: '2026-08-31' }
const FUTURE: SaPeriod = { id: 'pf', period_code: '1726', start_date: '2026-09-01', end_date: '2026-09-15' }

const DEADLINES = { p1: '2026-08-17', p2: '2026-08-03', pc: '2026-09-02', pf: '2026-09-17' }

const WINDOWS = {
  p1: P1, p2: P2, pc: CURRENT, pf: FUTURE,
} as const

// Evidence is matched by WINDOW, not by period id — every SA window has a twin
// payroll_periods row under the other batch, and the DMC rows only ever point at
// one of them. The fixture therefore carries dates, the way the flattened view
// does.
function dmc(
  saId: string,
  periodKey: keyof typeof WINDOWS,
  patch: Partial<DmcEvidence> = {},
): DmcEvidence {
  return {
    id: `${saId}-${periodKey}`,
    sa_id: saId,
    period_start: WINDOWS[periodKey].start_date,
    period_end: WINDOWS[periodKey].end_date,
    review_status: 'pending',
    submitted_at: null,
    ...patch,
  }
}

describe('dmcStatus', () => {
  it('maps an absent row to `missing`, not to a default', () => {
    expect(dmcStatus(undefined)).toBe('missing')
  })

  it('separates "never submitted" from "submitted, undecided"', () => {
    // Both are review_status='pending' in the DB — submitted_at is the only
    // thing that distinguishes them, which is exactly the trap this module
    // exists to close.
    expect(dmcStatus(dmc('a', 'p1'))).toBe('draft')
    expect(dmcStatus(dmc('a', 'p1', { submitted_at: '2026-08-16T01:00:00Z' }))).toBe('submitted')
  })

  it('reads a decision off review_status regardless of submitted_at', () => {
    expect(dmcStatus(dmc('a', 'p1', { review_status: 'approved', submitted_at: 'x' }))).toBe('approved')
    expect(dmcStatus(dmc('a', 'p1', { review_status: 'denied', submitted_at: 'x' }))).toBe('denied')
  })
})

describe('computeObligations', () => {
  it('emits a cell for an SA/period pair with NO dmc row at all', () => {
    const cells = computeObligations({
      saIds: ['sa1'], periods: [P1], dmcs: [], deadlines: DEADLINES, today: TODAY,
    })
    expect(cells).toHaveLength(1)
    expect(cells[0].status).toBe('missing')
    expect(cells[0].dmcId).toBeNull()
    expect(cells[0].elapsed).toBe(true)
    // Deadline 08-17 < today 08-18 → late.
    expect(cells[0].overdue).toBe(true)
  })

  it('drops periods that have not started — nobody owes them', () => {
    const cells = computeObligations({
      saIds: ['sa1'], periods: [P1, CURRENT, FUTURE], dmcs: [], deadlines: DEADLINES, today: TODAY,
    })
    expect(cells.map((c) => c.period.id)).toEqual(['p1', 'pc'])
  })

  it('marks the in-progress period as not elapsed and never overdue', () => {
    const cells = computeObligations({
      saIds: ['sa1'], periods: [CURRENT], dmcs: [], deadlines: DEADLINES, today: TODAY,
    })
    expect(cells[0].elapsed).toBe(false)
    expect(cells[0].overdue).toBe(false)
  })

  it('cannot be overdue without a submission deadline to be late against', () => {
    const cells = computeObligations({
      saIds: ['sa1'], periods: [P1], dmcs: [], deadlines: {}, today: TODAY,
    })
    expect(cells[0].elapsed).toBe(true)
    expect(cells[0].overdue).toBe(false)
    expect(cells[0].deadline).toBeNull()
  })

  it('never marks a SUBMITTED period overdue, however late the deadline', () => {
    const cells = computeObligations({
      saIds: ['sa1'],
      periods: [P2],
      dmcs: [dmc('sa1', 'p2', { submitted_at: '2026-08-10T01:00:00Z' })],
      deadlines: DEADLINES,
      today: TODAY,
    })
    expect(cells[0].status).toBe('submitted')
    expect(cells[0].overdue).toBe(false)
  })

  it('ignores a dmc row with no period window rather than mis-keying it', () => {
    const orphan: DmcEvidence = { ...dmc('sa1', 'p1'), period_start: null, period_end: null }
    const cells = computeObligations({
      saIds: ['sa1'], periods: [P1], dmcs: [orphan], deadlines: DEADLINES, today: TODAY,
    })
    expect(cells[0].status).toBe('missing')
  })

  it('matches evidence by WINDOW, so the batch twin id is irrelevant', () => {
    // The DMC below carries P1's dates; the period passed in is a DIFFERENT row
    // id with the same window — exactly the production shape. Keying on
    // payroll_period_id would report `missing` here and re-chase a submitted SA.
    const twin = { ...P1, id: 'p1-other-batch' }
    const cells = computeObligations({
      saIds: ['sa1'],
      periods: [twin],
      dmcs: [dmc('sa1', 'p1', { submitted_at: '2026-08-16T01:00:00Z' })],
      deadlines: { 'p1-other-batch': '2026-08-17' },
      today: TODAY,
    })
    expect(cells[0].status).toBe('submitted')
  })

  it('lets the further-along twin win when both batches have a row', () => {
    // A submitted row on one twin must never be shadowed by an untouched draft
    // on the other, whichever order they arrive in.
    const submitted = dmc('sa1', 'p1', { id: 'sub', submitted_at: '2026-08-16T01:00:00Z' })
    const stray = dmc('sa1', 'p1', { id: 'stray' })
    for (const dmcs of [[submitted, stray], [stray, submitted]]) {
      const cells = computeObligations({
        saIds: ['sa1'], periods: [P1], dmcs, deadlines: DEADLINES, today: TODAY,
      })
      expect(cells[0].status).toBe('submitted')
      expect(cells[0].dmcId).toBe('sub')
    }
  })
})

describe('owedBySa', () => {
  const cells = computeObligations({
    saIds: ['sa1', 'sa2'],
    periods: [P1, P2, CURRENT],
    dmcs: [
      dmc('sa1', 'p2', { review_status: 'approved', submitted_at: 'x' }),
      dmc('sa2', 'p1'), // draft
    ],
    deadlines: DEADLINES,
    today: TODAY,
  })

  it('returns only elapsed, still-owed periods, oldest first', () => {
    expect(owedBySa(cells, 'sa1').map((c) => c.period.id)).toEqual(['p1'])
    // sa2 owes both: p2 missing, p1 draft. Oldest (p2) leads.
    expect(owedBySa(cells, 'sa2').map((c) => c.period.id)).toEqual(['p2', 'p1'])
  })

  it('excludes the in-progress period', () => {
    expect(owedBySa(cells, 'sa1').every((c) => c.period.id !== 'pc')).toBe(true)
  })
})

describe('computeComplianceRows', () => {
  const cells = computeObligations({
    saIds: ['sa1', 'sa2', 'sa3'],
    periods: [P1, P2, CURRENT],
    dmcs: [
      // sa1: both elapsed periods submitted.
      dmc('sa1', 'p1', { review_status: 'approved', submitted_at: 'x' }),
      dmc('sa1', 'p2', { submitted_at: 'x' }),
      // sa2: one denied (still counts as submitted), one never opened.
      dmc('sa2', 'p2', { review_status: 'denied', submitted_at: 'x' }),
      // sa3: nothing at all.
    ],
    deadlines: DEADLINES,
    today: TODAY,
  })
  const rows = computeComplianceRows(cells, ['sa1', 'sa2', 'sa3'])
  const byId = Object.fromEntries(rows.map((r) => [r.saId, r]))

  it('counts a DENIED period as submitted — the SA did their part', () => {
    expect(byId.sa2.submittedCount).toBe(1)
    expect(byId.sa2.owedCount).toBe(1)
    expect(byId.sa2.submissionRate).toBe(50)
  })

  it('gives a fully compliant SA 100% and no owed periods', () => {
    expect(byId.sa1.submissionRate).toBe(100)
    expect(byId.sa1.owedCount).toBe(0)
    expect(byId.sa1.oldestOwedStart).toBeNull()
  })

  it('gives an SA who submitted nothing 0%, not a null rate', () => {
    expect(byId.sa3.submissionRate).toBe(0)
    expect(byId.sa3.owedCount).toBe(2)
    expect(byId.sa3.oldestOwedStart).toBe(P2.start_date)
  })

  it('reports a null rate — not 0% — for an SA with no elapsed period yet', () => {
    // A brand-new SA has nothing to have failed at; showing 0% would put them at
    // the top of a "worst offenders" sort on their first day.
    const fresh = computeComplianceRows(
      computeObligations({ saIds: ['new'], periods: [CURRENT], dmcs: [], deadlines: DEADLINES, today: TODAY }),
      ['new'],
    )
    expect(fresh[0].elapsedCount).toBe(0)
    expect(fresh[0].submissionRate).toBeNull()
  })

  it('orders each row newest period first, for the matrix columns', () => {
    expect(byId.sa1.cells.map((c) => c.period.id)).toEqual(['pc', 'p1', 'p2'])
  })

  it('counts overdue separately from owed', () => {
    // sa3 owes p1 (deadline 08-17, late) and p2 (deadline 08-03, late).
    expect(byId.sa3.overdueCount).toBe(2)
  })
})

describe('pre-data periods (left-censored history)', () => {
  // sa-late's first sound-off is 2026-07-20: P2 (ends 07-31) overlaps their
  // data, but a period that ENDED before 07-20 predates them entirely.
  const OLD: SaPeriod = { id: 'p0', period_code: '1226', start_date: '2026-06-16', end_date: '2026-06-30' }
  const FIRST_ACTIVITY = { 'sa-late': '2026-07-20' }

  function cellsFor(dmcs: DmcEvidence[] = []) {
    return computeObligations({
      saIds: ['sa-late'],
      periods: [P1, P2, OLD],
      dmcs,
      deadlines: { ...DEADLINES, p0: '2026-07-02' },
      firstActivityBySa: FIRST_ACTIVITY,
      today: TODAY,
    })
  }

  it('flags only the period that ended before the first sound-off', () => {
    const byPeriod = Object.fromEntries(cellsFor().map((c) => [c.period.id, c]))
    expect(byPeriod.p0.preData).toBe(true)
    expect(byPeriod.p2.preData).toBe(false) // overlaps the first sound-off date
    expect(byPeriod.p1.preData).toBe(false)
  })

  it('never marks a pre-data cell overdue, and owedBySa skips it', () => {
    const cells = cellsFor()
    const p0 = cells.find((c) => c.period.id === 'p0')!
    expect(p0.overdue).toBe(false) // deadline long past, but nothing existed to submit
    expect(owedBySa(cells, 'sa-late').map((c) => c.period.id)).toEqual(['p2', 'p1'])
  })

  it('excludes pre-data cells from the compliance denominator but keeps them renderable', () => {
    const rows = computeComplianceRows(cellsFor(), ['sa-late'])
    expect(rows[0].elapsedCount).toBe(2)       // p1 + p2 only
    expect(rows[0].preDataCount).toBe(1)       // p0, still present in cells
    expect(rows[0].cells).toHaveLength(3)
    expect(rows[0].submissionRate).toBe(0)     // 0 of 2 — p0 not dragging it further
  })

  it('gives NO exemption to an SA with no sound-offs at all', () => {
    // Absence of data is what the worst offender looks like — a null/missing
    // first-activity date must not excuse them.
    const cells = computeObligations({
      saIds: ['sa-none'], periods: [OLD], dmcs: [], deadlines: DEADLINES,
      firstActivityBySa: { 'sa-none': null }, today: TODAY,
    })
    expect(cells[0].preData).toBe(false)
    expect(owedBySa(cells, 'sa-none')).toHaveLength(1)
  })

  it('keeps a stray DMC row on a pre-data period out of the owed set', () => {
    const cells = cellsFor([dmc('sa-late', 'p1'), { ...dmc('sa-late', 'p1'), id: 'stray', period_start: OLD.start_date, period_end: OLD.end_date }])
    expect(owedBySa(cells, 'sa-late').map((c) => c.period.id)).toEqual(['p2', 'p1'])
  })
})
