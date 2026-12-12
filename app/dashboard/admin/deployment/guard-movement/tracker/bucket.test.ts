import { describe, it, expect } from 'vitest'
import type { Row } from '@/lib/movements/types'
import { bucketOutGuards, countNeedsAction, daysOverdue, overdueTier, daysUntil, isStaleAwolReport, showsAwolChip } from './bucket'

const TODAY = '2026-06-05'

// Minimal Row factory — only the fields bucketOutGuards reads matter; the rest
// get harmless defaults so each case stays a one-liner.
let seq = 0
function mk(partial: Partial<Row>): Row {
  seq += 1
  return {
    id: `m${seq}`,
    movement_type: 'on_sick_leave',
    guard_id: `g${seq}`,
    guard_name: `Guard ${seq}`,
    guard_code: `C${seq}`,
    guard_position: 'SG',
    detachment_id: 'd1',
    detachment_name: 'Det 1',
    effective_date: '2026-06-01',
    expected_return: '2026-06-30',
    notes: null,
    reviewer_notes: null,
    review_status: 'acknowledged',
    created_at: '2026-06-01T00:00:00Z',
    supervisor_name: 'Sup',
    reviewed_at: null,
    reviewer_name: null,
    ...partial,
  }
}

describe('bucketOutGuards', () => {
  it('routes a confirmed-discipline movement to discipline', () => {
    const row = mk({ movement_type: 'awol_confirmed' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.discipline.map((r) => r.id)).toEqual(['m' + seq])
    expect(b.overdue).toHaveLength(0)
  })

  it('routes approved_back_to_duty (a leave-type row) to discipline, not on-leave', () => {
    const row = mk({ movement_type: 'on_vacation_leave', review_status: 'approved_back_to_duty' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.discipline).toHaveLength(1)
    expect(b.onLeave).toHaveLength(0)
  })

  it('routes a derived-overdue leave (in overdueGuardIds) to overdue', () => {
    const row = mk({ movement_type: 'on_vacation_leave', guard_id: 'gOver', expected_return: '2026-06-01' })
    const b = bucketOutGuards([row], new Set(['gOver']), TODAY)
    expect(b.overdue.map((r) => r.guard_id)).toEqual(['gOver'])
    expect(b.onLeave).toHaveLength(0)
  })

  it('routes an explicit awol_unverified movement to overdue even when not in overdueGuardIds', () => {
    const row = mk({ movement_type: 'awol_unverified', expected_return: null })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.overdue).toHaveLength(1)
    expect(b.discipline).toHaveLength(0)
  })

  it('discipline wins precedence over overdue when a guard is both', () => {
    // Guard is in the overdue set AND has been cleared (approved_back_to_duty):
    // the confirmed/cleared state must win — they belong in discipline, not overdue.
    const row = mk({ movement_type: 'on_vacation_leave', guard_id: 'gBoth', review_status: 'approved_back_to_duty', expected_return: '2026-06-01' })
    const b = bucketOutGuards([row], new Set(['gBoth']), TODAY)
    expect(b.discipline.map((r) => r.guard_id)).toEqual(['gBoth'])
    expect(b.overdue).toHaveLength(0)
  })

  it('routes a leave ending today to returningToday and NOT on-leave (dedup)', () => {
    const row = mk({ movement_type: 'on_sick_leave', guard_id: 'gToday', expected_return: TODAY })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.returningToday.map((r) => r.guard_id)).toEqual(['gToday'])
    expect(b.onLeave.some((r) => r.guard_id === 'gToday')).toBe(false)
  })

  it('routes a future-dated leave to on-leave', () => {
    const row = mk({ movement_type: 'on_sick_leave', expected_return: '2026-06-30' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.onLeave).toHaveLength(1)
    expect(b.returningToday).toHaveLength(0)
  })

  // --- suspended behaviour change ---
  it('routes suspended to discipline (not on-leave)', () => {
    const row = mk({ movement_type: 'suspended' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.discipline).toHaveLength(1)
    expect(b.onLeave).toHaveLength(0)
  })

  // --- awol_notice_sent behaviour change ---
  it('routes awol_notice_sent to noticeSent (not discipline)', () => {
    const row = mk({ movement_type: 'awol_notice_sent' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.noticeSent).toHaveLength(1)
    expect(b.discipline).toHaveLength(0)
  })

  // --- status-only rows ---
  it('status-only awol_notice_sent row buckets into noticeSent', () => {
    const row = mk({ id: '', review_status: 'status_only', movement_type: 'awol_notice_sent' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.noticeSent).toHaveLength(1)
    expect(b.discipline).toHaveLength(0)
  })

  it('status-only on_sick_leave row buckets into onLeave', () => {
    const row = mk({ id: '', review_status: 'status_only', movement_type: 'on_sick_leave', expected_return: '2026-06-30' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.onLeave).toHaveLength(1)
    expect(b.noticeSent).toHaveLength(0)
  })

  it('status-only suspended row buckets into discipline', () => {
    const row = mk({ id: '', review_status: 'status_only', movement_type: 'suspended' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.discipline).toHaveLength(1)
    expect(b.onLeave).toHaveLength(0)
  })

  // --- current status beats the latest report's type (#2608) ---
  it('a sick-leave report whose guard is now awol_notice_sent lands in noticeSent', () => {
    const row = mk({ movement_type: 'on_sick_leave', current_status: 'awol_notice_sent' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.noticeSent).toHaveLength(1)
    expect(b.onLeave).toHaveLength(0)
  })

  it('an overdue leave report whose guard is now under_investigation lands in discipline, not overdue', () => {
    const row = mk({ movement_type: 'on_vacation_leave', guard_id: 'gInv', current_status: 'under_investigation', expected_return: '2026-06-01' })
    const b = bucketOutGuards([row], new Set(['gInv']), TODAY)
    expect(b.discipline.map((r) => r.guard_id)).toEqual(['gInv'])
    expect(b.overdue).toHaveLength(0)
  })

  it('a leave report whose guard status is awol_unverified lands in overdue even when not in the overdue view', () => {
    const row = mk({ movement_type: 'on_sick_leave', current_status: 'awol_unverified' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.overdue).toHaveLength(1)
    expect(b.onLeave).toHaveLength(0)
  })

  it('a discipline report whose guard status moved on to awol_notice_sent lands in noticeSent', () => {
    const row = mk({ movement_type: 'awol_confirmed', current_status: 'awol_notice_sent' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.noticeSent).toHaveLength(1)
    expect(b.discipline).toHaveLength(0)
  })

  // --- a stale awol_unverified report must not beat a leave status set since (#2626) ---
  it('an awol_unverified report whose guard is now on sick leave (not overdue) lands in onLeave, not overdue', () => {
    const row = mk({ movement_type: 'awol_unverified', current_status: 'on_sick_leave', guard_id: 'gStale', expected_return: '2026-06-30' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.onLeave.map((r) => r.guard_id)).toEqual(['gStale'])
    expect(b.overdue).toHaveLength(0)
    expect(countNeedsAction([{ id: 'gStale', status: 'on_sick_leave' }], new Set(), new Map([['gStale', { movement_type: 'awol_unverified', review_status: 'acknowledged' }]]))).toBe(0)
  })

  it('the same stale report lands in returningToday when the leave returns today', () => {
    const row = mk({ movement_type: 'awol_unverified', current_status: 'on_sick_leave', expected_return: TODAY })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.returningToday).toHaveLength(1)
    expect(b.overdue).toHaveLength(0)
  })

  it('the same stale report stays in overdue when the leave is genuinely overdue (in overdueGuardIds)', () => {
    const row = mk({ movement_type: 'awol_unverified', current_status: 'on_sick_leave', guard_id: 'gOver2', expected_return: '2026-06-01' })
    const b = bucketOutGuards([row], new Set(['gOver2']), TODAY)
    expect(b.overdue).toHaveLength(1)
    expect(b.onLeave).toHaveLength(0)
    expect(countNeedsAction([{ id: 'gOver2', status: 'on_sick_leave' }], new Set(['gOver2']), new Map([['gOver2', { movement_type: 'awol_unverified', review_status: 'acknowledged' }]]))).toBe(1)
  })

  it('an awol_unverified report whose guard status is still awol_unverified stays in overdue', () => {
    const row = mk({ movement_type: 'awol_unverified', current_status: 'awol_unverified', expected_return: null })
    expect(bucketOutGuards([row], new Set(), TODAY).overdue).toHaveLength(1)
  })

  it('a request_back_to_duty report on a leave status keeps landing in discipline', () => {
    const row = mk({ movement_type: 'request_back_to_duty', current_status: 'on_sick_leave' })
    const b = bucketOutGuards([row], new Set(), TODAY)
    expect(b.discipline).toHaveLength(1)
    expect(b.onLeave).toHaveLength(0)
  })

  it('isStaleAwolReport is true only for an awol_unverified report under a leave status', () => {
    expect(isStaleAwolReport({ movement_type: 'awol_unverified', current_status: 'on_vacation_leave' })).toBe(true)
    expect(isStaleAwolReport({ movement_type: 'awol_unverified', current_status: 'awol_unverified' })).toBe(false)
    expect(isStaleAwolReport({ movement_type: 'awol_unverified', current_status: undefined })).toBe(false)
    expect(isStaleAwolReport({ movement_type: 'on_sick_leave', current_status: 'on_sick_leave' })).toBe(false)
  })

  it('showsAwolChip: a stale report alone does not, an overdue leave or an awol_unverified status does (table and phone cards share it)', () => {
    expect(showsAwolChip({ movement_type: 'awol_unverified', current_status: 'on_sick_leave' })).toBe(false)
    expect(showsAwolChip({ movement_type: 'awol_unverified', current_status: 'on_sick_leave', is_awol_unverified: true })).toBe(true)
    expect(showsAwolChip({ movement_type: 'on_sick_leave', current_status: 'awol_unverified' })).toBe(true)
    expect(showsAwolChip({ movement_type: 'awol_unverified', current_status: undefined })).toBe(true)
  })

  it('partitions the input exactly — every row in one of the five buckets, none shared', () => {
    const rows = [
      mk({ movement_type: 'on_sick_leave', guard_id: 'a', expected_return: '2026-06-30' }),        // onLeave
      mk({ movement_type: 'on_sick_leave', guard_id: 'b', expected_return: TODAY }),                // returningToday
      mk({ movement_type: 'on_vacation_leave', guard_id: 'c', expected_return: '2026-06-01' }),     // overdue (derived)
      mk({ movement_type: 'awol_unverified', guard_id: 'd', expected_return: null }),               // overdue (explicit)
      mk({ movement_type: 'awol_confirmed', guard_id: 'e' }),                                        // discipline
      mk({ movement_type: 'request_back_to_duty', guard_id: 'f' }),                                  // discipline
      mk({ movement_type: 'on_vacation_leave', guard_id: 'g', review_status: 'approved_back_to_duty' }), // discipline
      mk({ movement_type: 'awol_notice_sent', guard_id: 'h' }),                                      // noticeSent
      mk({ id: '', review_status: 'status_only', movement_type: 'awol_notice_sent', guard_id: 'i' }), // noticeSent (status-only)
    ]
    const b = bucketOutGuards(rows, new Set(['c']), TODAY)

    const total = b.returningToday.length + b.onLeave.length + b.overdue.length + b.noticeSent.length + b.discipline.length
    expect(total).toBe(rows.length)

    const ids = [...b.returningToday, ...b.onLeave, ...b.overdue, ...b.noticeSent, ...b.discipline].map((r) => r.guard_id)
    expect(new Set(ids).size).toBe(ids.length) // no guard in two buckets
    expect(new Set(ids)).toEqual(new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']))
  })
})

describe('daysOverdue', () => {
  it('returns whole days when expected_return is before today', () => {
    expect(daysOverdue('2026-06-01', '2026-06-05')).toBe(4)
    expect(daysOverdue('2026-06-04', '2026-06-05')).toBe(1)
  })

  it('returns null when expected_return is today or in the future', () => {
    expect(daysOverdue('2026-06-05', '2026-06-05')).toBeNull()
    expect(daysOverdue('2026-06-10', '2026-06-05')).toBeNull()
  })

  it('returns null when expected_return is null', () => {
    expect(daysOverdue(null, '2026-06-05')).toBeNull()
  })
})

describe('overdueTier', () => {
  it('escalates by days overdue', () => {
    expect(overdueTier(1)).toBe('low')
    expect(overdueTier(2)).toBe('low')
    expect(overdueTier(3)).toBe('high')
    expect(overdueTier(6)).toBe('high')
    expect(overdueTier(7)).toBe('critical')
    expect(overdueTier(30)).toBe('critical')
  })
})

describe('daysUntil', () => {
  it('returns whole days when expected_return is after today', () => {
    expect(daysUntil('2026-06-08', '2026-06-05')).toBe(3)
    expect(daysUntil('2026-06-06', '2026-06-05')).toBe(1)
  })

  it('returns null when expected_return is today, in the past, or null', () => {
    expect(daysUntil('2026-06-05', '2026-06-05')).toBeNull()
    expect(daysUntil('2026-06-01', '2026-06-05')).toBeNull()
    expect(daysUntil(null, '2026-06-05')).toBeNull()
  })
})

describe('countNeedsAction (Out Guards tab badge)', () => {
  it('counts a leave-status guard in the overdue view and an awol_unverified one; not a notice-sent or on-time leave', () => {
    const employees = [
      { id: 'leaveOverdue', status: 'on_sick_leave' },
      { id: 'awol', status: 'awol_unverified' },
      { id: 'notice', status: 'awol_notice_sent' },
      { id: 'leaveOnTime', status: 'on_vacation_leave' },
      { id: 'noticeInView', status: 'awol_notice_sent' },
    ]
    // noticeInView is in the view too (stale movement) but its status moved on — the chip puts it in notice-sent.
    expect(countNeedsAction(employees, new Set(['leaveOverdue', 'noticeInView']))).toBe(2)
  })

  it('does not count an overdue leave whose return request was approved (the tracker puts it in Discipline)', () => {
    const employees = [{ id: 'cleared', status: 'on_sick_leave' }, { id: 'open', status: 'on_sick_leave' }]
    const latest = new Map([
      ['cleared', { movement_type: 'request_back_to_duty', review_status: 'approved_back_to_duty' }],
      ['open', { movement_type: 'on_sick_leave', review_status: 'acknowledged' }],
    ])
    expect(countNeedsAction(employees, new Set(['cleared', 'open']), latest)).toBe(1)
  })

  it('agrees with the Needs action group for the same rows', () => {
    const rows = [
      mk({ guard_id: 'a', movement_type: 'on_sick_leave', current_status: 'on_sick_leave' }),
      mk({ guard_id: 'b', movement_type: 'on_sick_leave', current_status: 'awol_unverified' }),
      mk({ guard_id: 'c', movement_type: 'on_sick_leave', current_status: 'awol_notice_sent' }),
    ]
    const overdue = new Set(['a', 'c'])
    const group = bucketOutGuards(rows, overdue, TODAY).overdue.length
    expect(countNeedsAction(rows.map((r) => ({ id: r.guard_id, status: r.current_status! })), overdue)).toBe(group)
  })
})
