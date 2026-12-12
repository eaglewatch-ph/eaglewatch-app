import { describe, it, expect } from 'vitest'
import { deriveMissedRounds, type MissedRoundInput } from './missed-round'
import type { AssignmentCoverage } from './coverage'
import type { InspectionRoundWindow } from './types'

// 4 DS windows: 06-09, 09-12, 12-15, 15-18 (round_no 1..4).
const dsWindows: InspectionRoundWindow[] = [
  ['1', '06:00:00', '09:00:00'], ['2', '09:00:00', '12:00:00'],
  ['3', '12:00:00', '15:00:00'], ['4', '15:00:00', '18:00:00'],
].map(([r, s, e]) => ({ id: `w${r}`, detachment_id: 'd', shift: 'DS', round_no: Number(r),
  start_time: s, end_time: e, created_at: '', updated_at: '' } as InspectionRoundWindow))

const cov = (over: Partial<AssignmentCoverage> = {}): AssignmentCoverage => ({
  assignmentId: 'a1', supervisoryPostId: 'sup1', shift: 'DS', roundsPerShift: 4,
  areaLabel: 'Tower 1', coveredPostIds: new Set(['p1', 'p2']), ...over,
})

// nowMs at 2026-07-07 15:30 PHT = 07:30 UTC -> 3 DS windows closed (1,2,3).
const now1530PHT = Date.parse('2026-07-07T07:30:00Z')
const base: Omit<MissedRoundInput, 'assignments' | 'submissions' | 'darFiledAssignmentIds'> = {
  detId: 'd', shift: 'DS', windows: dsWindows, effDate: '2026-07-07', nowMs: now1530PHT,
}
const sub = (post_id: string, round_no: number | null) => ({ post_id, round_no })

describe('deriveMissedRounds', () => {
  it('flags an assignment behind on rounds (3 windows closed, only 1 round filed)', () => {
    const out = deriveMissedRounds({ ...base, assignments: [cov()], submissions: [sub('p1', 1)],
      darFiledAssignmentIds: new Set(['a1']) })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ assignmentId: 'a1', shift: 'DS', expectedByNow: 3, filedRounds: 1, behindBy: 2 })
    expect(out[0].dedupeKey).toBe('missed:d:a1:DS:2026-07-07:3')
  })
  it('does not flag when caught up (distinct filed rounds >= expected)', () => {
    const out = deriveMissedRounds({ ...base, assignments: [cov()],
      submissions: [sub('p1', 1), sub('p2', 2), sub('p1', 3)], darFiledAssignmentIds: new Set(['a1']) })
    expect(out).toHaveLength(0)
  })
  it('caps expected by the assignment rounds_per_shift (DC = 1 round, never behind after round 1)', () => {
    const out = deriveMissedRounds({ ...base, assignments: [cov({ assignmentId: 'dc', roundsPerShift: 1 })],
      submissions: [sub('p1', 1)], darFiledAssignmentIds: new Set(['dc']) })
    expect(out).toHaveLength(0) // expected = min(3,1) = 1, filed = 1
  })
  it('ignores submissions on posts the assignment does not cover, and null-round filings', () => {
    const out = deriveMissedRounds({ ...base, assignments: [cov()],
      submissions: [sub('other', 1), sub('other', 2), sub('p1', null)], darFiledAssignmentIds: new Set(['a1']) })
    expect(out[0]).toMatchObject({ expectedByNow: 3, filedRounds: 0, behindBy: 3 })
  })
  it('flags nothing before any window has closed', () => {
    const before6 = Date.parse('2026-07-06T21:30:00Z') // 05:30 PHT next-day; 0 DS windows closed
    const out = deriveMissedRounds({ ...base, nowMs: before6, assignments: [cov()], submissions: [],
      darFiledAssignmentIds: new Set(['a1']) })
    expect(out).toHaveLength(0)
  })
})

// 4 NS windows: 18-21, 21-00, 00-03, 03-06 (round_no 1..4). Ends at 21:00/00:00/03:00/06:00.
const nsWindows: InspectionRoundWindow[] = [
  ['1', '18:00:00', '21:00:00'], ['2', '21:00:00', '00:00:00'],
  ['3', '00:00:00', '03:00:00'], ['4', '03:00:00', '06:00:00'],
].map(([r, s, e]) => ({ id: `n${r}`, detachment_id: 'd', shift: 'NS', round_no: Number(r),
  start_time: s, end_time: e, created_at: '', updated_at: '' } as InspectionRoundWindow))

describe('deriveMissedRounds — DAR gate', () => {
  // "now" = 2026-09-02 17:00 PHT = 09:00Z -> 3 DS windows closed (1,2,3).
  const now1700PHT = Date.parse('2026-09-02T09:00:00Z')
  const gateBase: Omit<MissedRoundInput, 'assignments' | 'submissions' | 'darFiledAssignmentIds'> = {
    detId: 'd', shift: 'DS', windows: dsWindows, effDate: '2026-09-02', nowMs: now1700PHT,
  }
  const a1 = cov({ assignmentId: 'a1', supervisoryPostId: 'sp1', areaLabel: 'Tower 1', coveredPostIds: new Set(['p1']) })

  it('fires when a DAR was submitted and no rounds were filed', () => {
    const out = deriveMissedRounds({
      ...gateBase, assignments: [a1], submissions: [], darFiledAssignmentIds: new Set(['a1']),
    })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ assignmentId: 'a1', expectedByNow: 3, filedRounds: 0 })
  })

  it('is SILENT when no DAR was submitted — nobody was on duty to miss a round', () => {
    const out = deriveMissedRounds({
      ...gateBase, assignments: [a1], submissions: [], darFiledAssignmentIds: new Set(),
    })
    expect(out).toEqual([])
  })

  it('gates per assignment, not per detachment', () => {
    const a2 = cov({ assignmentId: 'a2', supervisoryPostId: 'sp2', areaLabel: 'Tower 2', coveredPostIds: new Set(['p2']) })
    const out = deriveMissedRounds({
      ...gateBase, assignments: [a1, a2], submissions: [], darFiledAssignmentIds: new Set(['a2']),
    })
    expect(out).toHaveLength(1)
    expect(out[0].assignmentId).toBe('a2')
  })

  it('gates the NS midnight-crossing case the same way', () => {
    // "now" = 2026-09-03 02:00 PHT = 2026-09-02T18:00Z -> windows ending 21:00 and 00:00 closed (2).
    const now0200PHT = Date.parse('2026-09-02T18:00:00Z')
    const nsInput: Omit<MissedRoundInput, 'darFiledAssignmentIds'> = {
      detId: 'd', shift: 'NS', windows: nsWindows, effDate: '2026-09-02', nowMs: now0200PHT,
      assignments: [cov({ shift: 'NS', assignmentId: 'a1', supervisoryPostId: 'sp1', coveredPostIds: new Set(['p1']) })],
      submissions: [],
    }
    const withDar = deriveMissedRounds({ ...nsInput, darFiledAssignmentIds: new Set(['a1']) })
    expect(withDar.length).toBeGreaterThan(0)

    const withoutDar = deriveMissedRounds({ ...nsInput, darFiledAssignmentIds: new Set() })
    expect(withoutDar).toEqual([])
  })
})
