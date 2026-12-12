import { describe, it, expect } from 'vitest'
import { groupByReturnDate, upcomingReturns } from './return-groups'
import type { Row } from '@/lib/movements/types'

// Minimal Row factory — only the fields groupByReturnDate reads, cast to Row.
function mk(over: Partial<Row>): Row {
  return {
    id: 'm1',
    movement_type: 'on_sick_leave',
    guard_id: 'g1',
    guard_name: 'DELA CRUZ, JUAN',
    guard_code: 'GC-001',
    guard_position: '',
    detachment_id: 'd1',
    detachment_name: 'Det A',
    effective_date: '2026-07-01',
    expected_return: null,
    notes: null,
    reviewer_notes: null,
    review_status: 'acknowledged',
    created_at: '',
    supervisor_name: '—',
    reviewed_at: null,
    reviewer_name: null,
    ...over,
  } as Row
}

const TODAY = '2026-07-13' // Monday

describe('groupByReturnDate', () => {
  it('groups by expected_return relative to today (PHT date strings)', () => {
    const rows = [
      mk({ guard_id: 'a', expected_return: '2026-07-12' }), // overdue (< today)
      mk({ guard_id: 'b', expected_return: '2026-07-13' }), // today
      mk({ guard_id: 'c', expected_return: '2026-07-14' }), // tomorrow
      mk({ guard_id: 'd', expected_return: '2026-07-15' }), // thisWeek (today+2)
      mk({ guard_id: 'e', expected_return: '2026-07-20' }), // thisWeek (today+7, boundary)
      mk({ guard_id: 'f', expected_return: '2026-07-21' }), // later (today+8)
      mk({ guard_id: 'g', expected_return: null }),          // noDate
    ]
    const g = groupByReturnDate(rows, TODAY)
    expect(g.overdue.map((r) => r.guard_id)).toEqual(['a'])
    expect(g.today.map((r) => r.guard_id)).toEqual(['b'])
    expect(g.tomorrow.map((r) => r.guard_id)).toEqual(['c'])
    expect(g.thisWeek.map((r) => r.guard_id)).toEqual(['d', 'e'])
    expect(g.later.map((r) => r.guard_id)).toEqual(['f'])
    expect(g.noDate.map((r) => r.guard_id)).toEqual(['g'])
  })

  it('every row lands in exactly one group (counts sum to total)', () => {
    const rows = [
      mk({ guard_id: 'a', expected_return: '2026-07-10' }),
      mk({ guard_id: 'b', expected_return: '2026-07-13' }),
      mk({ guard_id: 'c', expected_return: null }),
    ]
    const g = groupByReturnDate(rows, TODAY)
    const total =
      g.overdue.length + g.today.length + g.tomorrow.length +
      g.thisWeek.length + g.later.length + g.noDate.length
    expect(total).toBe(rows.length)
  })

  it('status-only rows (null expected_return) land in noDate', () => {
    const g = groupByReturnDate(
      [mk({ id: '', review_status: 'status_only', expected_return: null })],
      TODAY,
    )
    expect(g.noDate).toHaveLength(1)
  })

  it('sorts each dated group by expected_return asc then guard_name; noDate by name', () => {
    const rows = [
      mk({ guard_id: 'a', guard_name: 'ZORVANEK, B', expected_return: '2026-07-16' }),
      mk({ guard_id: 'b', guard_name: 'ABRENKO, A', expected_return: '2026-07-16' }),
      mk({ guard_id: 'c', guard_name: 'CRUZ, C', expected_return: '2026-07-15' }),
      mk({ guard_id: 'x', guard_name: 'ZZZ', expected_return: null }),
      mk({ guard_id: 'y', guard_name: 'AAA', expected_return: null }),
    ]
    const g = groupByReturnDate(rows, TODAY)
    expect(g.thisWeek.map((r) => r.guard_id)).toEqual(['c', 'b', 'a'])
    expect(g.noDate.map((r) => r.guard_id)).toEqual(['y', 'x'])
  })
})

describe('upcomingReturns', () => {
  it('concatenates today → tomorrow → thisWeek → later (excludes overdue + noDate)', () => {
    const rows = [
      mk({ guard_id: 'later', expected_return: '2026-07-25' }),
      mk({ guard_id: 'today', expected_return: '2026-07-13' }),
      mk({ guard_id: 'over', expected_return: '2026-07-01' }),
      mk({ guard_id: 'none', expected_return: null }),
      mk({ guard_id: 'tmrw', expected_return: '2026-07-14' }),
    ]
    const up = upcomingReturns(groupByReturnDate(rows, TODAY))
    expect(up.map((r) => r.guard_id)).toEqual(['today', 'tmrw', 'later'])
  })
})
