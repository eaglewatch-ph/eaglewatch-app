import { describe, it, expect } from 'vitest'
import { groupSplitLines, type SplitLinePart } from '../split-lines'

type Part = SplitLinePart & { id: string }
const part = (id: string, start_date: string, end_date: string | null, extra: Partial<Part> = {}): Part => ({
  id, start_date, end_date,
  detachment_id: 'd1', created_at: '2026-10-01T00:00:00+00:00', request_type: 'increase',
  post_assignment: 'General', idof_number: null, import_row_ref: null, augmentation_report_id: null,
  ...extra,
})
const ids = (rows: Part[]) => groupSplitLines(rows).map((line) => line.map((p) => p.id))

describe('groupSplitLines', () => {
  it('rejoins a line split twice, in date order, so it is not chased three times', () => {
    // fetched newest part first; the touching dates cross a month end
    expect(ids([
      part('c', '2026-11-10', null),
      part('x', '2026-10-01', null, { detachment_id: 'd2' }),
      part('b', '2026-11-01', '2026-11-09'),
      part('a', '2026-10-01', '2026-10-31', { import_row_ref: 'row-1' }),
    ])).toEqual([['a', 'b', 'c'], ['x']])
  })

  it('keeps two lines imported together apart, so one is not dropped', () => {
    expect(ids([
      part('a', '2026-10-01', '2026-10-31', { import_row_ref: 'row-1' }),
      part('b', '2026-11-01', null, { import_row_ref: 'row-2' }),
    ])).toEqual([['a'], ['b']])
  })

  it('keeps two lines of one augmentation report apart, so one is not dropped', () => {
    expect(ids([
      part('a', '2026-10-01', '2026-10-31', { augmentation_report_id: 'r1' }),
      part('b', '2026-11-01', '2026-11-05', { augmentation_report_id: 'r1' }),
    ])).toEqual([['a'], ['b']])
  })

  it('two look-alike lines split the same day stay two, not one', () => {
    expect(ids([
      part('a1', '2026-10-01', '2026-10-31'),
      part('a2', '2026-10-01', '2026-10-31'),
      part('b1', '2026-11-01', null),
      part('b2', '2026-11-01', null),
    ])).toEqual([['a1', 'b1'], ['a2', 'b2']])
  })

  it('a line that ends before it starts is still listed', () => {
    expect(ids([part('a', '2026-10-05', '2026-10-04')])).toEqual([['a']])
  })
})
