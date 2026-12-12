// __tests__/lib/biometrics/reconcile-dar.test.ts
import { describe, it, expect } from 'vitest'
import { reconcileDAR, planReconcileMerge, naturalKey } from '@/lib/biometrics/reconcile-dar'
import { phtAt } from '@/lib/biometrics/violations'

describe('reconcileDAR', () => {
  it('runs all detectors and only over eligible inputs (smoke: a ghost shift -> no_time_in)', () => {
    const v = reconcileDAR({
      events: [{ guardCode: 'G1', workDate: '2026-02-05', shift: 'DS', eventType: 'orphan_out', inAt: null, outAt: new Date('2026-02-05T11:00:00Z'), clusterSizeIn: 0, clusterSizeOut: 1, sourceScanCsvRows: [1] }],
      dar: [{ id: 'd1', guard_id: 'emp-1', work_date: '2026-02-05', shift: 'DS', time_in: null, time_out: null, status_code: 'present' }],
      reliefCoverages: [], darByEntryId: new Map(), rosterSnapshots: [],
      employeeIdByCode: new Map([['G1', 'emp-1']]),
      shiftTimes: { duty_ds_start: '07:00', duty_ds_end: '19:00', duty_ns_start: '19:00', duty_ns_end: '07:00' },
      prescribedHours: { DS: 12, NS: 12 },
      mountingCutoffMinutes: 15, reliefThresholdMinutes: 60,
      darPresentStatusCodes: new Set(['present']),
      periodStart: '2026-02-05', periodEnd: '2026-02-11',
    })
    expect(v.some((x) => x.violationType === 'no_time_in')).toBe(true)
  })

  it('fires at least three distinct detectors across a mixed fixture (no_time_in + wrong_io_setting + undertime)', () => {
    // Guard A: orphan_out (inAt=null, outAt set) → no_time_in
    // Guard B: paired but flipped (inAt=19:00 PHT, outAt=07:00 PHT same workDate) → wrong_io_setting
    //          (also triggers tardiness_duty since DS starts 07:00 — acceptable, assertion only checks presence)
    // Guard C: paired short (inAt=07:00 PHT, outAt=13:00 PHT = 6h < 12h prescribed) → undertime
    //          (inAt exactly on DS start → no tardiness)
    const workDate = '2026-02-05'
    const shiftTimes = { duty_ds_start: '07:00', duty_ds_end: '19:00', duty_ns_start: '19:00', duty_ns_end: '07:00' }
    const v = reconcileDAR({
      events: [
        // Guard A: orphan_out
        { guardCode: 'GA', workDate, shift: 'DS', eventType: 'orphan_out', inAt: null, outAt: phtAt(workDate, '11:00'), clusterSizeIn: 0, clusterSizeOut: 1, sourceScanCsvRows: [1] },
        // Guard B: flipped pair — outAt PHT 07:00 maps to prior UTC day → outAt < inAt
        { guardCode: 'GB', workDate, shift: 'DS', eventType: 'paired', inAt: phtAt(workDate, '19:00'), outAt: phtAt(workDate, '07:00'), clusterSizeIn: 1, clusterSizeOut: 1, sourceScanCsvRows: [2, 3] },
        // Guard C: short paired — exactly on time in, only 6h → undertime
        { guardCode: 'GC', workDate, shift: 'DS', eventType: 'paired', inAt: phtAt(workDate, '07:00'), outAt: phtAt(workDate, '13:00'), clusterSizeIn: 1, clusterSizeOut: 1, sourceScanCsvRows: [4, 5] },
      ],
      dar: [
        { id: 'dA', guard_id: 'emp-A', work_date: workDate, shift: 'DS', time_in: null, time_out: null, status_code: 'present' },
        { id: 'dB', guard_id: 'emp-B', work_date: workDate, shift: 'DS', time_in: null, time_out: null, status_code: 'present' },
        { id: 'dC', guard_id: 'emp-C', work_date: workDate, shift: 'DS', time_in: null, time_out: null, status_code: 'present' },
      ],
      reliefCoverages: [], darByEntryId: new Map(), rosterSnapshots: [],
      employeeIdByCode: new Map([['GA', 'emp-A'], ['GB', 'emp-B'], ['GC', 'emp-C']]),
      shiftTimes,
      prescribedHours: { DS: 12, NS: 12 },
      mountingCutoffMinutes: 15, reliefThresholdMinutes: 60,
      darPresentStatusCodes: new Set(['present']),
      periodStart: workDate, periodEnd: workDate,
    })
    const types = new Set(v.map((x) => x.violationType))
    expect(types.has('no_time_in')).toBe(true)
    expect(types.has('wrong_io_setting')).toBe(true)
    expect(types.has('undertime')).toBe(true)
  })
})

describe('planReconcileMerge (I1)', () => {
  const computed = [
    { detachment_id: 'det-1', guard_id: 'emp-1', work_date: '2026-02-05', shift: 'DS' as const, violation_type: 'undertime', violation_data: { shortfallHours: 4 }, source_event_id: null },
  ]
  it('inserts a brand-new discrepancy', () => {
    const plan = planReconcileMerge({ computed, existingLive: [] })
    expect(plan.inserts).toHaveLength(1)
    expect(plan.updates).toHaveLength(0)
    expect(plan.obsoletes).toHaveLength(0)
  })
  it('updates violation_data in place, preserving the existing row id + disposition', () => {
    const existingLive = [{ id: 'v1', detachment_id: 'det-1', guard_id: 'emp-1', work_date: '2026-02-05', shift: 'DS' as const, violation_type: 'undertime', status: 'acknowledged' }]
    const plan = planReconcileMerge({ computed, existingLive })
    expect(plan.inserts).toHaveLength(0)
    expect(plan.updates).toEqual([{ id: 'v1', violation_data: { shortfallHours: 4 }, source_event_id: null }])
    expect(plan.obsoletes).toHaveLength(0)
  })
  it('marks a no-longer-computed PENDING row obsolete', () => {
    const existingLive = [{ id: 'v2', detachment_id: 'det-1', guard_id: 'emp-1', work_date: '2026-02-06', shift: 'DS' as const, violation_type: 'undertime', status: 'pending' }]
    const plan = planReconcileMerge({ computed, existingLive })
    expect(plan.inserts).toHaveLength(1) // the computed 02-05 row is new
    expect(plan.obsoletes).toEqual(['v2'])
  })
  it('self-defends: an auto_resolved row in existingLive is never double-obsoleted or re-keyed', () => {
    // Same key as computed — if not filtered, it would appear in updates; if absent from computed and not filtered, would be obsoleted
    const sameKeyAsComputed = { id: 'v-ar1', detachment_id: 'det-1', guard_id: 'emp-1', work_date: '2026-02-05', shift: 'DS' as const, violation_type: 'undertime', status: 'auto_resolved' }
    const plan = planReconcileMerge({ computed, existingLive: [sameKeyAsComputed] })
    // auto_resolved row must not appear in updates (re-touched) or obsoletes (double-obsoleted)
    expect(plan.updates.map((u) => u.id)).not.toContain('v-ar1')
    expect(plan.obsoletes).not.toContain('v-ar1')
    // computed row has no matching live row → should be inserted
    expect(plan.inserts).toHaveLength(1)
  })
  it.each(['acknowledged', 'exempt', 'escalated', 'resolved'] as const)(
    'does NOT obsolete a dispositioned (%s) row that disappeared from computed',
    (status) => {
      const existingLive = [{ id: 'v3', detachment_id: 'det-1', guard_id: 'emp-1', work_date: '2026-02-06', shift: 'DS' as const, violation_type: 'undertime', status }]
      const plan = planReconcileMerge({ computed, existingLive })
      expect(plan.obsoletes).toHaveLength(0)
    }
  )
})

describe('naturalKey', () => {
  it('produces a pipe-delimited key from the 5 natural-key fields', () => {
    expect(naturalKey({ detachment_id: 'det-1', guard_id: 'emp-1', work_date: '2026-02-05', shift: 'DS', violation_type: 'undertime' }))
      .toBe('det-1|emp-1|2026-02-05|DS|undertime')
  })
})
