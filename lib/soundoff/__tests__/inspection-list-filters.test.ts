import { describe, it, expect } from 'vitest'
import { phtDateOf } from '@/lib/datetime/pht'
import {
  baselineInspectionRange, describeInspectionRange, hasInspectionWindow, initialRangeFromFilters, inspectionFilterKey,
  inspectionRangeHref, inspectionRangeQuery, mergeSaRoster, NO_REPORTS_IN_PERIOD, NO_SA_ID, NO_SA_RECORDED, overdueStoreIds, resolveInspectionRange, saActivityKey, saSelectOptions,
  UNKNOWN_SA_NAME, validWindowBound,
} from '../inspection-list-filters'

const TODAY = '2026-10-05'

describe('initialRangeFromFilters', () => {
  it('no URL window → null (the dashboard keeps its 14-day default)', () => {
    expect(initialRangeFromFilters({}, TODAY)).toBeNull()
    expect(initialRangeFromFilters({ sa_id: 'x' }, TODAY)).toBeNull()
  })
  it('a historical duty window opens on the PHT days it covers', () => {
    expect(initialRangeFromFilters({ from: '2026-08-01T01:00:00Z', to: '2026-08-01T12:00:00Z' }, TODAY))
      .toEqual({ start: '2026-08-01', end: '2026-08-01' })
  })
  it('uses the Manila day, not the UTC day, at both ends', () => {
    // 16:30Z = 00:30 PHT the next day
    expect(initialRangeFromFilters({ from: '2026-08-01T16:30:00Z', to: '2026-08-02T16:30:00Z' }, TODAY))
      .toEqual({ start: '2026-08-02', end: '2026-08-03' })
  })
  it('an open duty (no "to") runs through today', () => {
    expect(initialRangeFromFilters({ from: '2026-10-04T23:00:00Z' }, TODAY)).toEqual({ start: '2026-10-05', end: TODAY })
  })
  it('a "to"-only window has an open lower bound (empty start = no lower bound in the dashboard)', () => {
    expect(initialRangeFromFilters({ to: '2026-08-01T12:00:00Z' }, TODAY)).toEqual({ start: '', end: '2026-08-01' })
  })
  it('ignores an unparseable bound rather than crashing the page', () => {
    expect(initialRangeFromFilters({ from: 'garbage' }, TODAY)).toBeNull()
    expect(initialRangeFromFilters({ to: 'garbage' }, TODAY)).toBeNull()
    expect(initialRangeFromFilters({ from: 'garbage', to: '2026-08-01T12:00:00Z' }, TODAY)).toEqual({ start: '', end: '2026-08-01' })
  })
})

describe('inspectionFilterKey', () => {
  it('changes whenever any URL filter changes, and is stable otherwise', () => {
    const a = inspectionFilterKey({ sa_id: 's', from: 'f', to: 't', store_id: 'x' })
    expect(inspectionFilterKey({ sa_id: 's', from: 'f', to: 't', store_id: 'x' })).toBe(a)
    expect(inspectionFilterKey({})).not.toBe(a)
    expect(inspectionFilterKey({ sa_id: 's', from: 'f', to: 't' })).not.toBe(a)
    expect(inspectionFilterKey({ sa_id: 's', from: 'f2', to: 't', store_id: 'x' })).not.toBe(a)
  })
})

describe('hasInspectionWindow (drives the duty-window banner)', () => {
  it('is false with no window at all', () => {
    expect(hasInspectionWindow({})).toBe(false)
    expect(hasInspectionWindow({ sa_id: 'x', store_id: 'y' })).toBe(false)
  })
  it('is true when at least one bound parses', () => {
    expect(hasInspectionWindow({ from: '2026-08-01T01:00:00Z' })).toBe(true)
    expect(hasInspectionWindow({ to: '2026-08-01T12:00:00Z' })).toBe(true)
    expect(hasInspectionWindow({ from: 'garbage', to: '2026-08-01T12:00:00Z' })).toBe(true)
  })
  it('is false when every supplied bound is unparseable (no banner for a window that is not applied)', () => {
    expect(hasInspectionWindow({ from: 'garbage' })).toBe(false)
    expect(hasInspectionWindow({ to: 'nope' })).toBe(false)
    expect(hasInspectionWindow({ from: 'garbage', to: 'nope' })).toBe(false)
    expect(hasInspectionWindow({ from: '' })).toBe(false)
  })
  it('agrees with initialRangeFromFilters for every combination', () => {
    for (const from of [undefined, '', 'garbage', '2026-08-01T01:00:00Z']) {
      for (const to of [undefined, '', 'nope', '2026-08-01T12:00:00Z']) {
        expect(hasInspectionWindow({ from, to })).toBe(initialRangeFromFilters({ from, to }, TODAY) !== null)
      }
    }
  })
})

describe('validWindowBound (the server query filters on the same bounds)', () => {
  it('passes a canonical ISO instant through and drops anything else', () => {
    expect(validWindowBound('2026-08-01T01:00:00.000Z')).toBe('2026-08-01T01:00:00.000Z')
    expect(validWindowBound('2026-08-01T01:00:00Z')).toBe('2026-08-01T01:00:00Z')
    expect(validWindowBound('garbage')).toBeUndefined()
    expect(validWindowBound('')).toBeUndefined()
    expect(validWindowBound(undefined)).toBeUndefined()
  })
  it('normalises a parseable but non-ISO value to an ISO instant for PostgREST', () => {
    // Date.parse accepts these; Postgres may not, which silently empties the list.
    for (const raw of ['2026', 'Oct 1 2026', 'Aug 1 2026 10:00', '2026-08-01']) {
      const out = validWindowBound(raw)
      expect(out).toBe(new Date(raw).toISOString())
      expect(out).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    }
  })
  it('passes a full ISO value through byte-identical, keeping Postgres microseconds', () => {
    // sa_soundoffs.submitted_at is timestamptz (microseconds). Truncating to ms
    // would put a report at …00.123400Z outside an upper bound of …00.123Z.
    for (const iso of [
      '2026-08-01T01:00:00.123456Z',
      '2026-08-01T09:00:00.123456+08:00',
      '2026-08-01T01:00:00.1234Z',
      '2026-08-01T01:00:00Z',
      '2026-08-01T09:00:00+08:00',
      '2026-08-01T01:00:00.000Z',
    ]) {
      expect(validWindowBound(iso)).toBe(iso)
    }
  })
  it('still normalises a non-full-ISO value (date only, no zone, free text)', () => {
    expect(validWindowBound('Oct 1 2026')).toBe(new Date('Oct 1 2026').toISOString())
    expect(validWindowBound('2026-08-01')).toBe('2026-08-01T00:00:00.000Z')
    expect(validWindowBound('2026-08-01T01:00:00.123456')).toBe(new Date('2026-08-01T01:00:00.123456').toISOString())
  })
  it('rejects an ISO-shaped value that does not parse (month 13)', () => {
    expect(validWindowBound('2026-13-01T01:00:00.123456Z')).toBeUndefined()
  })
  it('the duty-window links round-trip through the URL to the identical bound', () => {
    // Exactly what inspection-links.ts does: URLSearchParams({ from: fromIso }) → page reads searchParams.
    for (const iso of ['2026-08-01T01:00:00.123456Z', '2026-08-01T09:00:00.123456+08:00']) {
      const qs = new URLSearchParams({ sa_id: 'x', from: iso, to: iso }).toString()
      const back = new URLSearchParams(qs)
      expect(validWindowBound(back.get('from') ?? undefined)).toBe(iso)
      expect(validWindowBound(back.get('to') ?? undefined)).toBe(iso)
    }
  })
  it('normalises an ISO value with an offset to the same instant in UTC (non-full-ISO shape)', () => {
    // 2026-08-01 09:00 +0800 (no colon) is not a full ISO offset → normalised
    expect(validWindowBound('2026-08-01T09:00:00+0800')).toBe('2026-08-01T01:00:00.000Z')
  })
  it('treats a repeated query param (string[]) as invalid, never as a joined string', () => {
    // searchParams hands back string[] for ?from=a&from=b. Array.toString() would
    // make a one-element array look valid and a longer one NaN — be explicit.
    expect(validWindowBound(['2026-08-01T01:00:00Z', '2026-08-02T01:00:00Z'] as unknown as string)).toBeUndefined()
    expect(validWindowBound(['2026-08-01T01:00:00Z'] as unknown as string)).toBeUndefined()
    expect(hasInspectionWindow({ from: ['2026-08-01T01:00:00Z'] as unknown as string })).toBe(false)
    expect(initialRangeFromFilters({ from: ['2026-08-01T01:00:00Z'] as unknown as string }, TODAY)).toBeNull()
  })
  it('the seeded client range and the server bound name the same PHT day for a non-ISO input', () => {
    const raw = '2026-08-01T09:00:00+08:00'
    const bound = validWindowBound(raw)!
    expect(initialRangeFromFilters({ from: raw }, TODAY)).toEqual({ start: phtDateOf(bound), end: TODAY })
    expect(initialRangeFromFilters({ from: raw }, TODAY)!.start).toBe('2026-08-01')
  })
})

describe('inspectionFilterKey ignores the day range (a range change must not remount the dashboard)', () => {
  it('start and end do not change the key', () => {
    expect(inspectionFilterKey({ sa_id: 's', start: '2026-01-01', end: '2026-01-31' })).toBe(inspectionFilterKey({ sa_id: 's' }))
  })
})

describe('resolveInspectionRange', () => {
  it('absent: the last 14 days through today', () => {
    const r = resolveInspectionRange({}, TODAY)
    expect(r.start).toBe('2026-09-21')
    expect(r.end).toBe(TODAY)
  })
  it('absent with a duty window: the duty window\'s PHT days', () => {
    const r = resolveInspectionRange({ from: '2026-08-01T01:00:00Z', to: '2026-08-03T12:00:00Z' }, TODAY)
    expect([r.start, r.end]).toEqual(['2026-08-01', '2026-08-03'])
  })
  it('both given: those days', () => {
    const r = resolveInspectionRange({ start: '2026-07-01', end: '2026-07-31' }, TODAY)
    expect([r.start, r.end]).toEqual(['2026-07-01', '2026-07-31'])
  })
  it('an explicit range beats the duty window\'s days (the window itself is still applied by the page)', () => {
    const r = resolveInspectionRange({ from: '2026-08-01T01:00:00Z', start: '2026-07-01', end: '2026-07-31' }, TODAY)
    expect([r.start, r.end]).toEqual(['2026-07-01', '2026-07-31'])
  })
  // Failure it catches: an open start (old "All" chip / bookmark) resolving to no lower bound, so the page reads every inspection ever filed.
  it('an open END stays open; an open START is floored at 12 months before the end (today when the end is open)', () => {
    const none = resolveInspectionRange({ start: '', end: '' }, TODAY)
    expect([none.start, none.end]).toEqual(['2025-10-05', ''])
    expect(none.gteUtc).toBe('2025-10-04T16:00:00.000Z')
    expect(none.ltUtc).toBeUndefined()
    const startOnly = resolveInspectionRange({ start: '2026-07-01', end: '' }, TODAY)
    expect(startOnly.gteUtc).toBe('2026-06-30T16:00:00.000Z')
    expect(startOnly.ltUtc).toBeUndefined()
    const endOnly = resolveInspectionRange({ start: '', end: '2026-07-01' }, TODAY)
    expect([endOnly.start, endOnly.end]).toEqual(['2025-07-01', '2026-07-01'])
    expect(endOnly.gteUtc).toBe('2025-06-30T16:00:00.000Z')
    expect(endOnly.ltUtc).toBe('2026-07-01T16:00:00.000Z')
  })
  it('a duty window with only a "to" (no start) is floored too; an explicit older start is still honoured', () => {
    expect(resolveInspectionRange({ to: '2026-08-03T12:00:00Z' }, TODAY).start).toBe('2025-08-03')
    expect(resolveInspectionRange({ start: '2019-01-01', end: '2019-02-01' }, TODAY).gteUtc).toBe('2018-12-31T16:00:00.000Z')
  })
  // Failure it catches: a to-only duty window plus an earlier ?end= took the start floored from the WINDOW's end (2025-08-03), which lands after the
  // requested end, so the range is inverted and the list is empty.
  it('a to-only duty window with an earlier ?end= floors the missing start from that end, never after it', () => {
    const r = resolveInspectionRange({ to: '2026-08-03T12:00:00Z', end: '2025-07-31' }, TODAY)
    expect([r.start, r.end]).toEqual(['2024-07-31', '2025-07-31'])
  })
  it('each bound falls back on its own: only start given keeps the default end', () => {
    const r = resolveInspectionRange({ start: '2026-07-01' }, TODAY)
    expect([r.start, r.end]).toEqual(['2026-07-01', TODAY])
    const e = resolveInspectionRange({ end: '2026-07-01' }, TODAY)
    expect([e.start, e.end]).toEqual(['2026-09-21', '2026-07-01'])
  })
  it('invalid or repeated values are treated as absent', () => {
    for (const bad of ['garbage', '2026-02-30', '2026-13-01', '20260101', '2026-1-1', ['2026-07-01', '2026-07-02'], ['2026-07-01']]) {
      const r = resolveInspectionRange({ start: bad as unknown as string, end: bad as unknown as string }, TODAY)
      expect([r.start, r.end]).toEqual(['2026-09-21', TODAY])
    }
  })
  it('bounds are PHT days: [00:00 PHT of start, 00:00 PHT of the day AFTER end)', () => {
    const r = resolveInspectionRange({ start: '2026-07-01', end: '2026-07-31' }, TODAY)
    expect(r.gteUtc).toBe('2026-06-30T16:00:00.000Z') // 2026-07-01 00:00 PHT
    expect(r.ltUtc).toBe('2026-07-31T16:00:00.000Z')  // 2026-08-01 00:00 PHT
  })
  it('the final microsecond of the end day is inside the range, the following midnight is outside', () => {
    const r = resolveInspectionRange({ start: '2026-07-31', end: '2026-07-31' }, TODAY)
    // Postgres compares instants: lastMicro < ltUtc < midnight-or-later.
    const lastMicroMs = Date.parse('2026-07-31T15:59:59.999Z')        // + 0.999 ms more of fraction
    expect(lastMicroMs).toBeLessThan(Date.parse(r.ltUtc!))
    expect(Date.parse(r.ltUtc!) - lastMicroMs).toBe(1)                 // the next ms is already the next PHT day
    expect(r.ltUtc).toBe('2026-07-31T16:00:00.000Z')
  })
  it('month and year ends roll over correctly', () => {
    expect(resolveInspectionRange({ start: '2026-12-31', end: '2026-12-31' }, TODAY).ltUtc).toBe('2026-12-31T16:00:00.000Z')
    expect(resolveInspectionRange({ start: '2026-02-28', end: '2026-02-28' }, TODAY).ltUtc).toBe('2026-02-28T16:00:00.000Z')
  })
})

describe('baselineInspectionRange', () => {
  it('is the default or the duty window, ignoring start/end', () => {
    expect(baselineInspectionRange({ start: '2020-01-01' }, TODAY)).toEqual({ start: '2026-09-21', end: TODAY })
    expect(baselineInspectionRange({ from: '2026-08-01T01:00:00Z', to: '2026-08-01T12:00:00Z' }, TODAY)).toEqual({ start: '2026-08-01', end: '2026-08-01' })
    // A "to"-only duty window has no start: the baseline floors it, so it is never an unbounded read either.
    expect(baselineInspectionRange({ to: '2026-08-03T12:00:00Z' }, TODAY)).toEqual({ start: '2025-08-03', end: '2026-08-03' })
  })
})

describe('inspectionRangeQuery / inspectionRangeHref', () => {
  const FROM = '2026-08-01T01:00:00.123456Z'
  const TO = '2026-08-01T09:00:00.654321+08:00'
  const filters = { sa_id: 'sa-1', from: FROM, to: TO, store_id: 'st-1', start: '2020-01-01', end: '2020-02-01' }

  it('keeps sa_id, from, to and store_id byte-for-byte (decoded) and replaces start/end', () => {
    const back = new URLSearchParams(inspectionRangeQuery(filters, { start: '2026-07-01', end: '2026-07-31' }))
    expect(back.get('sa_id')).toBe('sa-1')
    expect(back.get('from')).toBe(FROM)
    expect(back.get('to')).toBe(TO)
    expect(back.get('store_id')).toBe('st-1')
    expect(back.getAll('start')).toEqual(['2026-07-01'])
    expect(back.getAll('end')).toEqual(['2026-07-31'])
  })
  it('an open bound is written as an empty value (distinct from absent); read back, the open start is floored', () => {
    const back = new URLSearchParams(inspectionRangeQuery({}, { start: '', end: '2026-07-31' }))
    expect(back.get('start')).toBe('')
    expect(back.has('start')).toBe(true)
    expect(resolveInspectionRange({ start: back.get('start')!, end: back.get('end')! }, TODAY).gteUtc).toBe('2025-07-30T16:00:00.000Z')
  })
  it('null range (Clear all) drops start/end but keeps the rest; the href has no stray "?"', () => {
    const back = new URLSearchParams(inspectionRangeQuery(filters, null))
    expect(back.has('start')).toBe(false)
    expect(back.has('end')).toBe(false)
    expect(back.get('from')).toBe(FROM)
    expect(inspectionRangeHref('/x/y', {}, null)).toBe('/x/y')
    expect(inspectionRangeHref('/x/y', { sa_id: 'a' }, { start: '', end: '' })).toBe('/x/y?sa_id=a&start=&end=')
  })
  it('a repeated (array) filter value is dropped, never joined', () => {
    expect(inspectionRangeQuery({ sa_id: ['a', 'b'] as unknown as string }, null)).toBe('')
  })
})

describe('describeInspectionRange', () => {
  it('both empty: all dates', () => expect(describeInspectionRange('', '', TODAY)).toBe('all dates'))
  it('start only: since <date>', () => expect(describeInspectionRange('2026-10-05', '', TODAY)).toBe('since Oct 5, 2026'))
  it('end only: until <date>', () => expect(describeInspectionRange('', '2026-10-05', TODAY)).toBe('until Oct 5, 2026'))
  it('ends today: last Nd, the same day count the period chips use (the default range reads last 14d, like its 14d chip)', () => {
    expect(describeInspectionRange('2026-09-21', TODAY, TODAY)).toBe('last 14d')
    expect(describeInspectionRange('2026-10-04', TODAY, TODAY)).toBe('last 1d')
  })
  it('exactly the 12-month window ending today reads "last 12 months", the chip\'s own label', () => {
    expect(describeInspectionRange('2025-10-05', TODAY, TODAY)).toBe('last 12 months')
  })
  it('a single day (start = end = today) reads "today", never "last 0d"', () => {
    expect(describeInspectionRange(TODAY, TODAY, TODAY)).toBe('today')
  })
  it('ends on another day: selected period', () => {
    expect(describeInspectionRange('2026-08-01', '2026-08-31', TODAY)).toBe('selected period')
  })
})

describe('mergeSaRoster', () => {
  const emps = [{ id: 'a', full_name: 'Ana' }, { id: 'b', full_name: 'Ben' }]
  it('returns the employees untouched when every row\'s SA is in them', () => {
    expect(mergeSaRoster(emps, [{ sa_id: 'a' }, { sa_id: 'b' }, { sa_id: null }])).toEqual(emps)
  })
  it('adds a resigned SA seen only in the rows, named from the row; one entry however many rows', () => {
    const rows = [
      { sa_id: 'z', security_assistants: { full_name: 'Zed' } },
      { sa_id: 'z', security_assistants: { full_name: 'Zed' } },
    ]
    expect(mergeSaRoster(emps, rows)).toEqual([...emps, { id: 'z', full_name: 'Zed' }])
  })
  it('uses the fixed text when the row has no name', () => {
    expect(mergeSaRoster(emps, [{ sa_id: 'q', security_assistants: null }, { sa_id: 'r', security_assistants: { full_name: '  ' } }]))
      .toEqual([...emps, { id: 'q', full_name: UNKNOWN_SA_NAME }, { id: 'r', full_name: UNKNOWN_SA_NAME }])
  })
  it('a later row with a name upgrades an earlier nameless one', () => {
    expect(mergeSaRoster([], [{ sa_id: 'q' }, { sa_id: 'q', security_assistants: { full_name: 'Quin' } }])).toEqual([{ id: 'q', full_name: 'Quin' }])
  })
})

describe('saSelectOptions', () => {
  const roster = [{ id: 'a', full_name: 'Ana' }]
  it('plain roster when nothing (or a listed SA) is selected', () => {
    expect(saSelectOptions(roster, '')).toEqual([{ id: 'a', label: 'Ana' }])
    expect(saSelectOptions(roster, 'a', 'Ana')).toEqual([{ id: 'a', label: 'Ana' }])
  })
  it('keeps a selected SA who left the roster, with the remembered name and the suffix', () => {
    expect(saSelectOptions(roster, 'gone', 'Gil')).toEqual([{ id: 'a', label: 'Ana' }, { id: 'gone', label: `Gil ${NO_REPORTS_IN_PERIOD}` }])
    expect(saSelectOptions(roster, 'gone')[1].label).toBe(`${UNKNOWN_SA_NAME} ${NO_REPORTS_IN_PERIOD}`)
  })
})

describe('overdueStoreIds', () => {
  const all = ['s1', 's2', 's3']
  const rows = (...ids: (string | null)[]) => ids.map((store_id) => ({ store_id }))
  it('no selection: every store of the page with no row in the scope', () => {
    expect(overdueStoreIds({ scopedStoreIds: all, rows: rows('s1') })).toEqual(['s2', 's3'])
    expect(overdueStoreIds({ scopedStoreIds: all, rows: [] })).toEqual(all)
    expect(overdueStoreIds({ scopedStoreIds: all, rows: rows('s1', 's2', 's3', null) })).toEqual([])
  })
  it('Store selected: the base set is that store only', () => {
    expect(overdueStoreIds({ scopedStoreIds: ['s2'], rows: rows('s1') })).toEqual(['s2'])
    expect(overdueStoreIds({ scopedStoreIds: ['s2'], rows: rows('s2') })).toEqual([])
  })
  it('SA selected: narrowed to that SA assignments', () => {
    expect(overdueStoreIds({ scopedStoreIds: all, assignedStoreIds: ['s1', 's3'], rows: rows('s1') })).toEqual(['s3'])
  })
  it('SA with zero assignments: zero eligible stores, nothing overdue', () => {
    expect(overdueStoreIds({ scopedStoreIds: all, assignedStoreIds: [], rows: [] })).toEqual([])
    expect(overdueStoreIds({ scopedStoreIds: all, assignedStoreIds: new Set<string>(), rows: [] })).toEqual([])
  })
  it('Store + SA: the intersection (an assignment outside the Store is ignored)', () => {
    expect(overdueStoreIds({ scopedStoreIds: ['s2'], assignedStoreIds: ['s1', 's2'], rows: [] })).toEqual(['s2'])
    expect(overdueStoreIds({ scopedStoreIds: ['s2'], assignedStoreIds: ['s1'], rows: [] })).toEqual([])
  })
  it('a repeated id counts once', () => {
    expect(overdueStoreIds({ scopedStoreIds: ['s1', 's1'], rows: [] })).toEqual(['s1'])
  })
})

describe('saActivityKey', () => {
  it('a null / empty sa_id gets the sentinel, which is not a UUID; a real id is kept', () => {
    expect(saActivityKey(null)).toBe(NO_SA_ID)
    expect(saActivityKey(undefined)).toBe(NO_SA_ID)
    expect(saActivityKey('sa1')).toBe('sa1')
    expect(NO_SA_ID).not.toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(NO_SA_RECORDED).toBe('No SA recorded')
  })
})
