// __tests__/lib/biometrics/violations/dar-blind.test.ts
import { describe, it, expect } from 'vitest'
import { detectExcessiveIO, detectSuccessiveDO, detectWorkdayPattern } from '@/lib/biometrics/violations/dar-blind'
import type { DerivedEvent } from '@/lib/biometrics/types'

function ev(opts: Partial<DerivedEvent> & { workDate: string; shift: 'DS'|'NS'; clusterSizeIn?: number; clusterSizeOut?: number }): DerivedEvent {
  return {
    guardCode: 'G1',
    eventType: 'paired',
    inAt: new Date(`${opts.workDate}T07:00:00+08:00`),
    outAt: new Date(`${opts.workDate}T19:00:00+08:00`),
    clusterSizeIn: opts.clusterSizeIn ?? 1,
    clusterSizeOut: opts.clusterSizeOut ?? 1,
    sourceScanCsvRows: [],
    ...opts,
  } as DerivedEvent
}

describe('detectExcessiveIO', () => {
  it('flags when cluster_size_in or cluster_size_out >= 5', () => {
    const e = ev({ workDate: '2026-02-05', shift: 'DS', clusterSizeIn: 7 })
    const out = detectExcessiveIO([e])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ violationType: 'excessive_io', workDate: '2026-02-05', shift: 'DS' })
    expect(out[0].violationData).toMatchObject({ clusterSizeIn: 7, clusterSizeOut: 1, threshold: 5 })
  })

  it('does not flag normal-sized clusters (size < 5 on both sides)', () => {
    const e = ev({ workDate: '2026-02-05', shift: 'DS', clusterSizeIn: 3, clusterSizeOut: 2 })
    expect(detectExcessiveIO([e])).toHaveLength(0)
  })

  it('flags both sides when both exceed threshold', () => {
    const e = ev({ workDate: '2026-02-05', shift: 'DS', clusterSizeIn: 8, clusterSizeOut: 6 })
    const out = detectExcessiveIO([e])
    expect(out).toHaveLength(1) // one violation, both sides recorded
    expect(out[0].violationData).toMatchObject({ clusterSizeIn: 8, clusterSizeOut: 6 })
  })

  it('skips ambiguous events', () => {
    const e = ev({ workDate: '2026-02-05', shift: 'DS', eventType: 'ambiguous', clusterSizeIn: 10 })
    expect(detectExcessiveIO([e])).toHaveLength(0)
  })
})

describe('detectSuccessiveDO', () => {
  // Detects 2+ consecutive calendar days with NO scan events on the same shift,
  // within an expected work-day schedule. The MD-BDO pattern from detachments
  // tells us the expected work-days/day-off rotation (e.g. 6:1 = 6 work + 1 off).
  // 2 consecutive day-offs in a 6:1 pattern = violation.
  it('flags 2-consecutive no-scan days when MD-BDO pattern is 6:1', () => {
    // Period: Feb 1-7. Guard "G1" scanned every day except Feb 3 and Feb 4.
    const events = [
      makeEv('G1', '2026-02-01', 'DS'),
      makeEv('G1', '2026-02-02', 'DS'),
      // Feb 3, 4 missing
      makeEv('G1', '2026-02-05', 'DS'),
      makeEv('G1', '2026-02-06', 'DS'),
      makeEv('G1', '2026-02-07', 'DS'),
    ]
    const periodStart = '2026-02-01'
    const periodEnd   = '2026-02-07'
    const out = detectSuccessiveDO(events, { mdBdoPattern: '6:1', periodStart, periodEnd })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      guardCode: 'G1',
      violationType: 'successive_do',
      violationData: { missingDates: ['2026-02-03', '2026-02-04'], pattern: '6:1' },
    })
  })

  it('does not flag a single isolated day-off', () => {
    const events = [
      makeEv('G1', '2026-02-01', 'DS'),
      makeEv('G1', '2026-02-02', 'DS'),
      // Feb 3 missing (1-day DO is allowed)
      makeEv('G1', '2026-02-04', 'DS'),
    ]
    const out = detectSuccessiveDO(events, { mdBdoPattern: '6:1', periodStart: '2026-02-01', periodEnd: '2026-02-04' })
    expect(out).toHaveLength(0)
  })

  it('does not flag when MD-BDO pattern is null (no rotation defined)', () => {
    const events = [makeEv('G1', '2026-02-01', 'DS')]
    expect(detectSuccessiveDO(events, { mdBdoPattern: null, periodStart: '2026-02-01', periodEnd: '2026-02-07' })).toHaveLength(0)
  })
})

describe('detectWorkdayPattern', () => {
  it('flags when work-day:day-off ratio falls below pattern (6:1 means ≥6 work days per 7)', () => {
    // 7-day period, pattern 6:1 = expect ≥6 work days. Guard scanned only 4.
    const events = ['2026-02-01', '2026-02-02', '2026-02-04', '2026-02-06']
      .map(d => makeEv('G1', d, 'DS'))
    const out = detectWorkdayPattern(events, { mdBdoPattern: '6:1', periodStart: '2026-02-01', periodEnd: '2026-02-07' })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      guardCode: 'G1',
      violationType: 'workday_pattern',
      violationData: { workDaysScanned: 4, expectedMin: 6, pattern: '6:1' },
    })
  })

  it('does not flag when guard meets the expected work-day count', () => {
    const events = ['2026-02-01', '2026-02-02', '2026-02-03', '2026-02-04', '2026-02-05', '2026-02-06']
      .map(d => makeEv('G1', d, 'DS'))
    expect(detectWorkdayPattern(events, { mdBdoPattern: '6:1', periodStart: '2026-02-01', periodEnd: '2026-02-07' })).toHaveLength(0)
  })

  it('does not flag when pattern is null', () => {
    expect(detectWorkdayPattern([], { mdBdoPattern: null, periodStart: '2026-02-01', periodEnd: '2026-02-07' })).toHaveLength(0)
  })
})

function makeEv(guardCode: string, date: string, shift: 'DS'|'NS') {
  return {
    guardCode, workDate: date, shift,
    eventType: 'paired' as const,
    inAt: new Date(`${date}T07:00:00+08:00`),
    outAt: new Date(`${date}T19:00:00+08:00`),
    clusterSizeIn: 1, clusterSizeOut: 1,
    sourceScanCsvRows: [],
  }
}
