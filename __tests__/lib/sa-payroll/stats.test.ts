// __tests__/lib/sa-payroll/stats.test.ts
import { describe, it, expect } from 'vitest'
import {
  ledgerToKpis, rollupKpis,
  activityCounts, buildIdleHourHistogram, summaryToTrendPoint,
  maxConsecutiveDutyDays, rollupAvailableKpis, hoursUnavailableNote, unavailableTrendPoint,
  type SaActivityCounts,
} from '@/lib/sa-payroll/stats'
import type { Duty, LedgerSummary } from '@/lib/sa-payroll/duty-ledger'

function summary(totals: Partial<LedgerSummary['totals']>, dutyCount = 2): LedgerSummary {
  return {
    duties: Array.from({ length: dutyCount }, () => ({} as unknown as LedgerSummary['duties'][number])),
    openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [],
    totals: {
      workedMins: 0, regularMins: 0, otMins: 0, activeMins: 0, idleMins: 0,
      bucketMins: { mcdo: 0, operation: 0, admin: 0 },
      dayOffCount: 0, coverupCount: 0, coverupMins: 0, openDutyCount: 0, dayOffWorkMins: 0,
      ...totals,
    },
  }
}

describe('ledgerToKpis', () => {
  it('maps totals and derives idle %', () => {
    const k = ledgerToKpis(summary({ workedMins: 1440, idleMins: 360, otMins: 20 }))
    expect(k.workedMins).toBe(1440)
    expect(k.idlePct).toBe(25)
    expect(k.otMins).toBe(20)
    expect(k.dutyCount).toBe(2)
  })
  it('idle % is 0 when nothing worked (no divide-by-zero)', () => {
    expect(ledgerToKpis(summary({})).idlePct).toBe(0)
  })
})

describe('rollupKpis', () => {
  it('sums across SAs and recomputes idle %', () => {
    const a = ledgerToKpis(summary({ workedMins: 1000, idleMins: 500 }))
    const b = ledgerToKpis(summary({ workedMins: 1000, idleMins: 0 }, 3))
    const r = rollupKpis([a, b])
    expect(r.workedMins).toBe(2000)
    expect(r.idlePct).toBe(25)
    expect(r.dutyCount).toBe(5)
  })
  it('empty list → zeros', () => {
    expect(rollupKpis([]).workedMins).toBe(0)
  })
  it('carries and sums day-off work minutes', () => {
    const a = ledgerToKpis(summary({ dayOffWorkMins: 180 }))
    expect(a.dayOffWorkMins).toBe(180)
    const b = ledgerToKpis(summary({ dayOffWorkMins: 60 }))
    expect(rollupKpis([a, b]).dayOffWorkMins).toBe(240)
  })
})

function span(kind: string, offDuty = false) {
  return { kind, bucket: 'admin', startAt: '2026-06-17T02:00:00Z', endAt: '2026-06-17T03:00:00Z', mins: 60, offDuty } as any
}

describe('activityCounts', () => {
  it('counts activities by kind plus off-duty total', () => {
    const summary = {
      activities: [
        span('inspection_sp'), span('inspection_sp', true),
        span('inspection_det'), span('incident'), span('other_activity'),
      ],
    } as unknown as LedgerSummary
    expect(activityCounts(summary)).toEqual<SaActivityCounts>({
      spCount: 2, detCount: 1, incidentCount: 1, otherCount: 1, offDutyCount: 1,
    })
  })
})

describe('buildIdleHourHistogram', () => {
  const duty = (gaps: Array<{ startAt: string; endAt: string; mins: number }>): Duty =>
    ({ idleGaps: gaps } as unknown as Duty)

  it('bins idle minutes into PHT hours, splitting across hour boundaries', () => {
    // 2026-06-17T01:30Z → 09:30 PHT; gap 01:30–02:15Z = 09:30–10:15 PHT
    const bins = buildIdleHourHistogram([duty([
      { startAt: '2026-06-17T01:30:00Z', endAt: '2026-06-17T02:15:00Z', mins: 45 },
    ])])
    expect(bins[9]).toBe(30)   // 09:30–10:00 PHT
    expect(bins[10]).toBe(15)  // 10:00–10:15 PHT
    expect(bins.reduce((a, b) => a + b, 0)).toBe(45)
    expect(bins).toHaveLength(24)
  })

  it('handles gaps crossing PHT midnight', () => {
    // 15:30Z–16:30Z = 23:30–00:30 PHT
    const bins = buildIdleHourHistogram([duty([
      { startAt: '2026-06-17T15:30:00Z', endAt: '2026-06-17T16:30:00Z', mins: 60 },
    ])])
    expect(bins[23]).toBe(30)
    expect(bins[0]).toBe(30)
  })

  it('sums across multiple duties', () => {
    const g = { startAt: '2026-06-17T02:00:00Z', endAt: '2026-06-17T03:00:00Z', mins: 60 } // 10–11 PHT
    expect(buildIdleHourHistogram([duty([g]), duty([g])])[10]).toBe(120)
  })
})

describe('maxConsecutiveDutyDays', () => {
  const duty = (workDate: string) => ({ workDate }) as any
  it('returns 0 for no duties', () => {
    expect(maxConsecutiveDutyDays([])).toBe(0)
  })
  it('counts consecutive dates and ignores same-day double duties', () => {
    expect(maxConsecutiveDutyDays([
      duty('2026-06-01'), duty('2026-06-02'), duty('2026-06-02'), duty('2026-06-03'),
      duty('2026-06-05'), duty('2026-06-06'),
    ])).toBe(3)
  })
  it('handles month boundaries', () => {
    expect(maxConsecutiveDutyDays([duty('2026-06-30'), duty('2026-07-01')])).toBe(2)
  })
  it('single duty = streak of 1', () => {
    expect(maxConsecutiveDutyDays([duty('2026-06-10')])).toBe(1)
  })
})

describe('summaryToTrendPoint', () => {
  it('extracts the trend metrics for one period', () => {
    const summary = {
      totals: { workedMins: 720, idleMins: 300, otMins: 20, openDutyCount: 1 },
    } as unknown as LedgerSummary
    expect(summaryToTrendPoint('p1', 'JUN B2', summary)).toEqual({
      periodId: 'p1', periodCode: 'JUN B2', workedMins: 720, idleMins: 300, otMins: 20, openDutyCount: 1,
    })
  })
})

describe('rollupAvailableKpis', () => {
  const k = (workedMins: number, idleMins: number) => ledgerToKpis(summary({ workedMins, idleMins }, 1))
  it('sums only the rows whose hours were read and counts the rest (their zeros are placeholders)', () => {
    const r = rollupAvailableKpis([
      { hoursUnavailable: false, kpis: k(600, 60) },
      { hoursUnavailable: true, kpis: k(0, 0) },
      { hoursUnavailable: false, kpis: k(300, 30) },
    ])
    expect(r.excluded).toBe(1)
    expect(r.kpis.workedMins).toBe(900)
    expect(r.kpis.dutyCount).toBe(2)
    expect(r.kpis.idlePct).toBe(10)
  })
  it('an unavailable row never drags the idle % (a zero-worked row would, if it were summed as data)', () => {
    const r = rollupAvailableKpis([{ hoursUnavailable: false, kpis: k(100, 50) }, { hoursUnavailable: true, kpis: { ...k(0, 0), workedMins: 900, idleMins: 0 } }])
    expect(r.kpis.workedMins).toBe(100)
    expect(r.kpis.idlePct).toBe(50)
  })
  it('all readable: nothing excluded; none readable: zero roll-up with everything excluded', () => {
    expect(rollupAvailableKpis([{ hoursUnavailable: false, kpis: k(60, 0) }]).excluded).toBe(0)
    const none = rollupAvailableKpis([{ hoursUnavailable: true, kpis: k(0, 0) }])
    expect(none.excluded).toBe(1)
    expect(none.kpis.workedMins).toBe(0)
  })
})

describe('hoursUnavailableNote / unavailableTrendPoint', () => {
  it('words the count, and a single-SA view without a fraction; the page says reload, the PDF says re-export', () => {
    expect(hoursUnavailableNote(2, 5)).toBe('Couldn\'t load hours for 2 of 5 SAs — shown as "—" and left out of the totals. Reload the page.')
    expect(hoursUnavailableNote(1, 1)).toBe('Couldn\'t load hours for this period — shown as "—", not zero. Reload the page.')
    expect(hoursUnavailableNote(2, 5, 'pdf')).toBe('Couldn\'t load hours for 2 of 5 SAs — shown as "—" and left out of the totals. Re-export once it loads.')
    expect(hoursUnavailableNote(1, 1, 'pdf')).toContain('Re-export once it loads.')
  })
  it('a trend placeholder is flagged unavailable', () => {
    expect(unavailableTrendPoint('p1', 'JUN B2')).toEqual({ periodId: 'p1', periodCode: 'JUN B2', workedMins: 0, idleMins: 0, otMins: 0, openDutyCount: 0, unavailable: true })
  })
})
