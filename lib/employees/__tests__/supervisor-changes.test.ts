import { describe, expect, it } from 'vitest'
import { supervisorChangeEvents, type ClassificationChangeRow, type ExitSnapshotRow } from '../supervisor-changes'
import type { PositionHistoryRow } from '../supervisor-periods'

// Each case is a way the "Promotions and changes" list could show a change twice, miss one, or invent one.

let nextId = 0
const period = (over: Partial<PositionHistoryRow>): PositionHistoryRow => ({
  id: ++nextId, employee_id: 'emp-1', detachment_id: 'site-a', detachment_name: 'Site A', position: 'Supervisor',
  started_on: '2026-02-01', ended_on: null, reason: null, end_reason: null, source: 'app', merged_away: false,
  evidence_order_id: null, created_at: '2026-02-01T02:00:00Z', created_by: null, closed_by: null, ...over,
})
/** A row that was there before the history began: no start date, recorded on the first day. */
const opening = (over: Partial<PositionHistoryRow>) =>
  period({ source: 'opening', started_on: null, created_at: '2026-01-01T02:00:00Z', ...over })
const promotion = (over: Partial<ClassificationChangeRow>): ClassificationChangeRow => ({
  id: 'chg-1', employee_id: 'emp-1', from_type: 'guard', to_type: 'supervisor', direction: 'promote', detachment_id: 'site-a',
  position: 'Supervisor', reason: 'Passed the exam', reason_added_by: null, reason_added_at: null,
  changed_at: '2026-02-10T02:00:00Z', changed_by: 'user-1', ...over,
})
const lines = (periods: PositionHistoryRow[], classifications: ClassificationChangeRow[] = []) =>
  supervisorChangeEvents({ periods, classifications })
    .map((e) => [e.kind, e.date, e.fromDetachmentId, e.detachmentId, e.fromPosition, e.toPosition])

describe('supervisorChangeEvents', () => {
  it('a removal and an addition at another site on the same day are one move, even when the new start is dated earlier', () => {
    expect(lines([
      opening({ ended_on: '2026-03-05' }),
      period({ detachment_id: 'site-b', started_on: '2026-03-01', created_at: '2026-03-04T17:00:00Z' }), // 5 March in Manila
    ])).toEqual([['moved', '2026-03-05', 'site-a', 'site-b', 'Supervisor', 'Supervisor']])
  })

  it('an end and a start at one site on the same day are one position change', () => {
    expect(lines([
      opening({ ended_on: '2026-03-05' }),
      period({ position: 'Detachment Commander', started_on: '2026-03-05', created_at: '2026-03-05T02:00:00Z', reason: 'Took over' }),
    ])).toEqual([['position', '2026-03-05', null, 'site-a', 'Supervisor', 'Detachment Commander']])
  })

  it('a promotion and the assignment recorded that day are one line, whatever start date the assignment was given', () => {
    expect(lines(
      [period({ position: 'Detachment Commander', started_on: '2026-01-15', created_at: '2026-02-10T02:00:05Z' })],
      [promotion({})],
    )).toEqual([['promotion', '2026-02-10', null, 'site-a', null, 'Detachment Commander']])
  })

  it('the end of a row that was there on day one is a removal', () => {
    expect(lines([opening({ ended_on: '2026-04-02' })])).toEqual([['removed', '2026-04-02', null, 'site-a', 'Supervisor', null]])
  })

  it('a store merge shows nothing: not the end it made, not the row it carried over', () => {
    expect(lines([
      opening({ detachment_id: 'site-b', ended_on: '2026-04-02', merged_away: true }),
      opening({ detachment_id: 'site-b' }),
    ])).toEqual([])
  })

  it('a corrected or paper-dated app row keeps its events; typed and paper periods give none', () => {
    expect(lines([
      period({ started_on: '2025-11-20', ended_on: '2026-05-01', evidence_order_id: 'order-1' }),
      period({ source: 'manual', started_on: '2024-01-01', ended_on: '2024-06-01' }),
      period({ source: 'paper', started_on: '2024-06-01', ended_on: '2025-01-01' }),
    ]).sort((a, b) => String(a[1]).localeCompare(String(b[1])))).toEqual([
      ['added', '2025-11-20', null, 'site-a', null, 'Supervisor'],
      ['removed', '2026-05-01', null, 'site-a', 'Supervisor', null],
    ])
  })

  // Caught: the removal a demotion or role change brings with it stood alone, with nothing to say why.
  it.each([
    { direction: 'demote' as const, to_type: 'guard', cause: 'Demoted' },
    { direction: 'lateral' as const, to_type: 'sa', cause: 'Role changed' },
  ])('a removal on the day of a change to $to_type, with no reason or exit of its own, names that change', ({ direction, to_type, cause }) => {
    const change = promotion({ direction, from_type: 'supervisor', to_type, detachment_id: null, changed_at: '2026-04-01T17:00:00Z' }) // 2 April in Manila
    const causeOf = (end: Partial<PositionHistoryRow>, exits: ExitSnapshotRow[] = []) =>
      supervisorChangeEvents({ periods: [opening({ ended_on: '2026-04-02', ...end })], classifications: [change], exits })
        .find((e) => e.kind === 'removed')?.cause
    expect(causeOf({})).toBe(cause)
    expect(causeOf({ end_reason: 'Moved to the office' })).toBeNull()
    expect(causeOf({ ended_on: '2026-04-03' })).toBeNull()
    expect(causeOf({}, [{ employee_id: 'emp-1', detachment_id: 'site-a', detachment_name: 'Site A', exit_status: 'resigned', exited_at: '2026-04-02T03:00:00Z' }])).toBe('Resigned')
  })
})
