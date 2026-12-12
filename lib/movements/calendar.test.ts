import { describe, it, expect } from 'vitest'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import {
  MOVEMENT_TYPE_GROUPS,
  ALL_CALENDAR_TYPES,
  addDaysISO,
  listDays,
  buildCalendarBars,
  groupDayMovements,
  summarizeMovements,
  countStartsPerDay,
  encodeTypesParam,
  decodeTypesParam,
  type CalendarMovementRow,
} from '@/lib/movements/calendar'

const row = (over: Partial<CalendarMovementRow>): CalendarMovementRow => ({
  id: 'm1',
  guard_id: 'g1',
  guard_name: 'Cruz, Juan',
  movement_type: 'on_sick_leave',
  effective_date: '2026-07-05',
  expected_return: null,
  detachment_name: 'Store 126',
  ...over,
})

describe('MOVEMENT_TYPE_GROUPS', () => {
  it('flat union exactly equals the MOVEMENT_LABEL key set (24 types, no dupes)', () => {
    const flat = MOVEMENT_TYPE_GROUPS.flatMap((g) => [...g.types])
    expect(flat.length).toBe(new Set(flat).size)
    expect([...flat].sort()).toEqual(Object.keys(MOVEMENT_LABEL).sort())
    expect(ALL_CALENDAR_TYPES.length).toBe(24)
  })
})

describe('addDaysISO / listDays', () => {
  it('adds days across month boundaries', () => {
    expect(addDaysISO('2026-06-29', 3)).toBe('2026-07-02')
    expect(addDaysISO('2026-07-01', -1)).toBe('2026-06-30')
  })
  it('lists inclusive days', () => {
    expect(listDays('2026-07-08', '2026-07-10')).toEqual(['2026-07-08', '2026-07-09', '2026-07-10'])
  })
  it('returns [] when end < start and caps runaway ranges at 400', () => {
    expect(listDays('2026-07-10', '2026-07-08')).toEqual([])
    expect(listDays('2020-01-01', '2026-01-01').length).toBe(400)
  })
})

describe('buildCalendarBars', () => {
  const win = { start: '2026-07-01', end: '2026-07-14' }

  it('renders a REQUIRES_END type with expected_return as a duration bar', () => {
    const bars = buildCalendarBars(
      [row({ effective_date: '2026-07-05', expected_return: '2026-07-09' })],
      win.start, win.end,
    )
    expect(bars).toHaveLength(1)
    expect(bars[0]).toMatchObject({ rowId: 'g1', startIso: '2026-07-05', endIso: '2026-07-09', priority: 0 })
  })

  it('clamps bars to the visible window on both sides', () => {
    const bars = buildCalendarBars(
      [row({ effective_date: '2026-06-20', expected_return: '2026-08-01' })],
      win.start, win.end,
    )
    expect(bars[0].startIso).toBe('2026-07-01')
    expect(bars[0].endIso).toBe('2026-07-14')
  })

  it('renders single-day when expected_return is null', () => {
    const bars = buildCalendarBars([row({ expected_return: null })], win.start, win.end)
    expect(bars[0].startIso).toBe('2026-07-05')
    expect(bars[0].endIso).toBe('2026-07-05')
    expect(bars[0].priority).toBe(1)
  })

  it('renders single-day for non-REQUIRES_END types even if expected_return is set', () => {
    const bars = buildCalendarBars(
      [row({ movement_type: 'assignment_order', expected_return: '2026-07-09' })],
      win.start, win.end,
    )
    expect(bars[0].endIso).toBe('2026-07-05')
  })

  it('treats expected_return before effective_date (bad data) as single-day', () => {
    const bars = buildCalendarBars(
      [row({ effective_date: '2026-07-05', expected_return: '2026-07-01' })],
      win.start, win.end,
    )
    expect(bars[0].endIso).toBe('2026-07-05')
  })

  it('skips rows entirely outside the window', () => {
    expect(buildCalendarBars([row({ effective_date: '2026-06-01', expected_return: '2026-06-10' })], win.start, win.end)).toHaveLength(0)
    expect(buildCalendarBars([row({ effective_date: '2026-08-01', expected_return: null })], win.start, win.end)).toHaveLength(0)
  })

  it('builds a guard · label · dates tooltip', () => {
    const bars = buildCalendarBars(
      [row({ effective_date: '2026-07-05', expected_return: '2026-07-09' })],
      win.start, win.end,
    )
    expect(bars[0].tooltip).toContain('Cruz, Juan')
    expect(bars[0].tooltip).toContain('Sick Leave')
    expect(bars[0].tooltip).toContain('→')
  })
})

describe('groupDayMovements', () => {
  const rows = [
    row({ id: 'a', guard_name: 'Zumbeko, Ana', effective_date: '2026-07-08', expected_return: null }),
    row({ id: 'b', guard_name: 'Cruz, Juan', effective_date: '2026-07-08', expected_return: '2026-07-12' }),
    row({ id: 'c', guard_name: 'Rodel, Ben', effective_date: '2026-07-05', expected_return: '2026-07-10' }),
    row({ id: 'd', guard_name: 'Old, Guy', effective_date: '2026-07-01', expected_return: '2026-07-06' }), // ended before the day
    row({ id: 'e', guard_name: 'Ao, Guy', movement_type: 'assignment_order', effective_date: '2026-07-05', expected_return: '2026-07-10' }), // non-duration type: never "ongoing"
  ]

  it('splits starts vs ongoing and sorts each by guard name', () => {
    const { starts, ongoing } = groupDayMovements(rows, '2026-07-08')
    expect(starts.map((r) => r.id)).toEqual(['b', 'a'])   // Cruz before Zumbeko
    expect(ongoing.map((r) => r.id)).toEqual(['c'])
  })

  it('counts a movement ending exactly on the selected day as ongoing', () => {
    const { ongoing } = groupDayMovements(rows, '2026-07-10')
    expect(ongoing.map((r) => r.id)).toContain('c')
  })
})

describe('summarizeMovements', () => {
  it('returns total + top 3 types with labels, count desc then label A–Z', () => {
    const rows = [
      ...Array(5).fill(0).map((_, i) => row({ id: `s${i}` })),                                     // 5× sick leave
      ...Array(3).fill(0).map((_, i) => row({ id: `a${i}`, movement_type: 'assignment_order' })),  // 3× AO
      ...Array(3).fill(0).map((_, i) => row({ id: `w${i}`, movement_type: 'awol_unverified' })),   // 3× AWOL (Unverified)
      row({ id: 'x', movement_type: 'suspended' }),
    ]
    const s = summarizeMovements(rows)
    expect(s.total).toBe(12)
    expect(s.top).toHaveLength(3)
    expect(s.top[0]).toMatchObject({ type: 'on_sick_leave', count: 5 })
    // tie at 3: "AWOL (Unverified)" sorts before "Assignment Order"
    expect(s.top[1].type).toBe('awol_unverified')
    expect(s.top[2].type).toBe('assignment_order')
  })
})

describe('countStartsPerDay', () => {
  it('counts movements starting each day', () => {
    const rows = [row({}), row({ id: 'm2' }), row({ id: 'm3', effective_date: '2026-07-06' })]
    expect(countStartsPerDay(rows)).toEqual({ '2026-07-05': 2, '2026-07-06': 1 })
  })
})

describe('types param codec', () => {
  const DEFAULT_OFF = ['dismissed', 'resigned', 'backout', 'deceased']

  it('encodes the default off-set as null (param omitted)', () => {
    expect(encodeTypesParam(['backout', 'deceased', 'dismissed', 'resigned'], DEFAULT_OFF)).toBeNull()
  })
  it('encodes empty off-set (all types on) as the "none" sentinel', () => {
    expect(encodeTypesParam([], DEFAULT_OFF)).toBe('none')
  })
  it('encodes a custom off-set as sorted csv', () => {
    expect(encodeTypesParam(['suspended', 'backout'], DEFAULT_OFF)).toBe('backout,suspended')
  })
  it('decodes absent/empty param to the default off-set', () => {
    expect([...decodeTypesParam(undefined, DEFAULT_OFF)].sort()).toEqual([...DEFAULT_OFF].sort())
    expect([...decodeTypesParam('', DEFAULT_OFF)].sort()).toEqual([...DEFAULT_OFF].sort())
  })
  it('decodes "none" to an empty off-set', () => {
    expect(decodeTypesParam('none', DEFAULT_OFF).size).toBe(0)
  })
  it('round-trips and drops unknown types on decode', () => {
    const off = decodeTypesParam('backout,not_a_type,suspended', DEFAULT_OFF)
    expect([...off].sort()).toEqual(['backout', 'suspended'])
    expect(encodeTypesParam(off, DEFAULT_OFF)).toBe('backout,suspended')
  })
})
