// lib/awol/backfill-pure.test.ts
import { describe, it, expect } from 'vitest'
import {
  PIPELINE_BYPASS_STATUSES,
  isPipelineBypassStatus,
  shouldSkipConfirmMovement,
  selectStatusWithoutCaseCandidates,
  resolveRefreshedLastDuty,
  buildStatusWithoutCaseCandidates,
  validateBackfillDate,
} from './backfill-pure'

describe('isPipelineBypassStatus', () => {
  it('accepts exactly the three pipeline statuses', () => {
    expect(PIPELINE_BYPASS_STATUSES).toEqual(['awol_unverified', 'awol_confirmed', 'awol_notice_sent'])
    for (const s of PIPELINE_BYPASS_STATUSES) expect(isPipelineBypassStatus(s)).toBe(true)
  })
  it('rejects terminal/other statuses — awol_permanent is an endpoint, not a pipeline stage', () => {
    expect(isPipelineBypassStatus('awol_permanent')).toBe(false)
    expect(isPipelineBypassStatus('on_duty')).toBe(false)
    expect(isPipelineBypassStatus('dismissed')).toBe(false)
    expect(isPipelineBypassStatus(null)).toBe(false)
    expect(isPipelineBypassStatus(undefined)).toBe(false)
    expect(isPipelineBypassStatus('')).toBe(false)
  })
})

describe('shouldSkipConfirmMovement', () => {
  it('skips for statuses at/past awol_confirmed (post vacated long ago; filing would regress notice_sent)', () => {
    expect(shouldSkipConfirmMovement('awol_confirmed')).toBe(true)
    expect(shouldSkipConfirmMovement('awol_notice_sent')).toBe(true)
  })
  it('files normally for awol_unverified and everything else', () => {
    expect(shouldSkipConfirmMovement('awol_unverified')).toBe(false)
    expect(shouldSkipConfirmMovement('on_duty')).toBe(false)
    expect(shouldSkipConfirmMovement(null)).toBe(false)
    expect(shouldSkipConfirmMovement(undefined)).toBe(false)
  })
})

describe('selectStatusWithoutCaseCandidates', () => {
  const emp = (id: string, status: string, det: string | null = 'det-1') =>
    ({ id, status, detachment_id: det })

  it('adopts pipeline-status guards with no open case not already surfaced', () => {
    const out = selectStatusWithoutCaseCandidates({
      employees: [emp('a', 'awol_confirmed'), emp('b', 'awol_notice_sent', null), emp('c', 'awol_unverified')],
      openCaseEmployeeIds: new Set<string>(),
      alreadyCandidateIds: new Set<string>(),
    })
    expect(out).toEqual([
      { employeeId: 'a', detachmentId: 'det-1' },
      { employeeId: 'b', detachmentId: null },   // detachment-less guards ARE adopted (born needs_attention)
      { employeeId: 'c', detachmentId: 'det-1' },
    ])
  })

  it('skips guards who already have an open case', () => {
    const out = selectStatusWithoutCaseCandidates({
      employees: [emp('a', 'awol_confirmed'), emp('b', 'awol_confirmed')],
      openCaseEmployeeIds: new Set(['a']),
      alreadyCandidateIds: new Set<string>(),
    })
    expect(out.map((c) => c.employeeId)).toEqual(['b'])
  })

  it('Amendment 1 dedup: skips guards sources 1/2 already surfaced this run (source 3 is lowest priority)', () => {
    const out = selectStatusWithoutCaseCandidates({
      employees: [emp('a', 'awol_unverified'), emp('b', 'awol_unverified')],
      openCaseEmployeeIds: new Set<string>(),
      alreadyCandidateIds: new Set(['a']),
    })
    expect(out.map((c) => c.employeeId)).toEqual(['b'])
  })

  it('ignores non-pipeline statuses entirely (defense in depth over the DB filter)', () => {
    const out = selectStatusWithoutCaseCandidates({
      employees: [emp('a', 'awol_permanent'), emp('b', 'on_duty')],
      openCaseEmployeeIds: new Set<string>(),
      alreadyCandidateIds: new Set<string>(),
    })
    expect(out).toEqual([])
  })

  it('snooze: skips guards whose case was closed within the grace window (dismissed-but-not-corrected → no nightly re-nag)', () => {
    const out = selectStatusWithoutCaseCandidates({
      employees: [emp('a', 'awol_confirmed'), emp('b', 'awol_confirmed')],
      openCaseEmployeeIds: new Set<string>(),
      alreadyCandidateIds: new Set<string>(),
      recentlyClosedEmployeeIds: new Set(['a']), // 'a' was just dismissed → snoozed
    })
    expect(out.map((c) => c.employeeId)).toEqual(['b'])
  })

  it('snooze param is optional — omitting it re-adopts everyone (grace window off)', () => {
    const out = selectStatusWithoutCaseCandidates({
      employees: [emp('a', 'awol_confirmed')],
      openCaseEmployeeIds: new Set<string>(),
      alreadyCandidateIds: new Set<string>(),
    })
    expect(out.map((c) => c.employeeId)).toEqual(['a'])
  })
})

describe('buildStatusWithoutCaseCandidates (sweep source 3, #3369)', () => {
  const adopt = [
    { employeeId: 'failed', detachmentId: 'd1' },
    { employeeId: 'no-row', detachmentId: null },
    { employeeId: 'dated', detachmentId: 'd2' },
  ]
  const latest = { dates: new Map([['dated', '2026-11-30']]), failedIds: ['failed'] }

  it('a guard whose attendance read failed is not a candidate, so it is never opened with no last-duty date', () => {
    const { candidates, skippedIds } = buildStatusWithoutCaseCandidates(adopt, latest)
    expect(candidates.map((c) => c.employeeId)).not.toContain('failed')
    expect(skippedIds).toEqual(['failed'])
  })
  it('a guard whose read succeeded with no present row is still adopted with lastDuty null', () => {
    const { candidates } = buildStatusWithoutCaseCandidates(adopt, latest)
    expect(candidates.find((c) => c.employeeId === 'no-row')).toEqual({
      employeeId: 'no-row', detachmentId: null, lastDuty: null, detectionReason: 'status_without_case',
    })
  })
  it('a guard with a present date gets that date', () => {
    const { candidates } = buildStatusWithoutCaseCandidates(adopt, latest)
    expect(candidates.find((c) => c.employeeId === 'dated')?.lastDuty).toBe('2026-11-30')
  })
})

describe('resolveRefreshedLastDuty (refresh clobber guard)', () => {
  it('a null-deriving candidate can no longer wipe an owner-entered date', () => {
    expect(resolveRefreshedLastDuty(null, '2026-05-01')).toBe('2026-05-01')
  })
  it('a non-null candidate date still wins (sources 1/2 unchanged; documented residual)', () => {
    expect(resolveRefreshedLastDuty('2026-06-15', '2026-05-01')).toBe('2026-06-15')
  })
  it('both null stays null', () => {
    expect(resolveRefreshedLastDuty(null, null)).toBeNull()
  })
})

describe('validateBackfillDate', () => {
  const today = '2026-07-03'
  it('null is allowed (case born no_attendance — honest and visible)', () => {
    expect(validateBackfillDate(null, today)).toEqual({ ok: true })
  })
  it('a valid past-or-today date passes', () => {
    expect(validateBackfillDate('2026-05-10', today)).toEqual({ ok: true })
    expect(validateBackfillDate(today, today)).toEqual({ ok: true })
  })
  it('rejects the future', () => {
    expect(validateBackfillDate('2026-07-04', today).ok).toBe(false)
  })
  it('rejects malformed input', () => {
    expect(validateBackfillDate('05/10/2026', today).ok).toBe(false)
    expect(validateBackfillDate('2026-13-40', today).ok).toBe(false)
    expect(validateBackfillDate('', today).ok).toBe(false)
  })
})
