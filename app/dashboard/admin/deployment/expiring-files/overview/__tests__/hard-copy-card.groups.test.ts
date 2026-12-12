import { describe, expect, it } from 'vitest'
import { aggregateHardCopyRows, compareHardCopyRows, sortHardCopyRows, type HardCopyDetachmentRow } from '../hard-copy-card'

const row = (id: string, name: string, c: [number, number, number, number]): HardCopyDetachmentRow => ({
  detachmentId: id, detachmentName: name, hardMissing: c[0], promised: c[1], overdue: c[2], withSupervisor: c[3],
})

describe('aggregateHardCopyRows', () => {
  it('sums every count column and takes the group key / label as id / name', () => {
    const g = aggregateHardCopyRows([row('a', 'A', [5, 1, 2, 0]), row('b', 'B', [9, 0, 0, 3])], { key: 'sa:c:x', label: 'McDonalds · Xena' })
    expect(g).toEqual({ detachmentId: 'sa:c:x', detachmentName: 'McDonalds · Xena', hardMissing: 14, promised: 1, overdue: 2, withSupervisor: 3 })
  })
})

describe('compareHardCopyRows', () => {
  it('is the order sortHardCopyRows uses (column, then name, then id), so groups sort like flat rows', () => {
    const rows = [row('b', 'Same', [3, 0, 0, 0]), row('a', 'Same', [3, 0, 0, 0]), row('c', 'Zed', [9, 0, 0, 0])]
    const sort = { key: 'hard_missing', dir: 'desc' } as const
    expect([...rows].sort((x, y) => compareHardCopyRows(x, y, sort)).map((r) => r.detachmentId)).toEqual(['c', 'a', 'b'])
    expect(sortHardCopyRows(rows, sort).map((r) => r.detachmentId)).toEqual(['c', 'a', 'b'])
  })
})
