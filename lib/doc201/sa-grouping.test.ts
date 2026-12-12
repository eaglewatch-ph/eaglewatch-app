import { describe, expect, it } from 'vitest'
import {
  entryIndexOf, flattenEntries, groupKeysHolding, groupRows, groupTickState, hasAnyGroup, pageEntries, sortEntries, storeCountLabel,
  toggleGroupTicks, type SaGroupMap,
} from './sa-grouping'

type Row = { id: string | null; name: string; n: number }
const R = (id: string | null, name: string, n: number): Row => ({ id, name, n })
const sum = (children: Row[], info: { key: string; label: string }): Row => ({ id: null, name: info.label, n: children.reduce((t, c) => t + c.n, 0) })

const GROUPS: SaGroupMap = {
  a1: { key: 'sa:mcd:x', label: 'McDonalds · Xena' },
  a2: { key: 'sa:mcd:x', label: 'McDonalds · Xena' },
  b1: { key: 'sa:mcd:unassigned', label: 'McDonalds · Unassigned' },
  p1: { key: 'sa:ps:x', label: 'Planet Sports · Xena' },
}
const ROWS = [R('a1', 'MCD A1', 5), R('flat', 'Plain Site', 20), R('b1', 'MCD B1', 1), R('a2', 'MCD A2', 7), R('p1', 'PS 1', 3), R(null, 'Unassigned', 2)]
const opts = (enabled = true, groups: SaGroupMap | null = GROUPS) => ({ idOf: (r: Row) => r.id, groups, enabled, aggregate: sum })
const byN = (a: { row: Row }, b: { row: Row }) => b.row.n - a.row.n

describe('groupRows', () => {
  it('one entry per (client, SA) for mapped detachments; everything else stays flat; a group sits where its first member was', () => {
    const e = groupRows(ROWS, opts())
    expect(e.map((x) => x.key)).toEqual(['sa:mcd:x', 'row:flat', 'sa:mcd:unassigned', 'sa:ps:x', 'row:i5'])
    const g = e[0]
    expect(g.label).toBe('McDonalds · Xena')
    expect(g.children?.map((c) => c.id)).toEqual(['a1', 'a2'])
    expect(g.row.n).toBe(12) // aggregate of the children
    expect(e[1].children).toBeNull() // a non-chain detachment is untouched
    expect(e[1].row).toBe(ROWS[1])
  })

  it('an Unassigned SA is its own group, and a one-store SA is still a group of one', () => {
    const e = groupRows(ROWS, opts())
    const unassigned = e.find((x) => x.key === 'sa:mcd:unassigned')!
    expect(unassigned.label).toBe('McDonalds · Unassigned')
    expect(unassigned.children).toHaveLength(1)
  })

  it('switch OFF, no map or an empty map = the flat list, identity on every row', () => {
    for (const o of [opts(false), opts(true, null), opts(true, {})]) {
      const e = groupRows(ROWS, o)
      expect(e).toHaveLength(ROWS.length)
      expect(e.every((x) => x.children === null)).toBe(true)
      expect(flattenEntries(e)).toEqual(ROWS)
      expect(e.map((x) => x.row)).toEqual(ROWS)
    }
  })

  it('keys stay unique even for repeated null ids', () => {
    const e = groupRows([R(null, 'u1', 1), R(null, 'u2', 2)], opts())
    expect(new Set(e.map((x) => x.key)).size).toBe(2)
  })
})

describe('sortEntries', () => {
  it('orders groups and flat rows together on the aggregate, and children by the same key', () => {
    const sorted = sortEntries(groupRows(ROWS, opts()), byN)
    // 20 flat, 12 McDonalds · Xena, 3 Planet Sports, 2 the null-id row, 1 McDonalds · Unassigned
    expect(sorted.map((x) => x.key)).toEqual(['row:flat', 'sa:mcd:x', 'sa:ps:x', 'row:i5', 'sa:mcd:unassigned'])
    expect(sorted.map((x) => x.row.n)).toEqual([20, 12, 3, 2, 1])
    expect(sorted[1].children?.map((c) => c.id)).toEqual(['a2', 'a1']) // 7 before 5
  })

  it('a tie keeps the input position (never reverses with the direction)', () => {
    const rows = [R('a1', 'x', 5), R('flat', 'y', 5)]
    const e = groupRows(rows, opts())
    expect(sortEntries(e, byN).map((x) => x.key)).toEqual(['sa:mcd:x', 'row:flat'])
    expect(sortEntries(e, (a, b) => byN(b, a)).map((x) => x.key)).toEqual(['sa:mcd:x', 'row:flat'])
  })

  it('gives the comparator the label of a group and null for a store', () => {
    const seen: Array<string | null> = []
    sortEntries(groupRows(ROWS, opts()), (a, b) => { seen.push(a.label, b.label); return 0 })
    expect(seen).toContain('McDonalds · Xena')
    expect(seen).toContain(null)
  })
})

describe('pageEntries', () => {
  it('pages the top-level entries only: an expanded group never uses page slots', () => {
    const e = groupRows(ROWS, opts()) // 5 top-level entries holding 6 stores + the unassigned row
    expect(pageEntries(e, 1, 2).map((x) => x.key)).toEqual(['sa:mcd:x', 'row:flat'])
    expect(pageEntries(e, 3, 2).map((x) => x.key)).toEqual(['row:i5'])
    expect(flattenEntries(pageEntries(e, 1, 2)).map((r) => r.id)).toEqual(['a1', 'a2', 'flat'])
  })
  it('clamps a page past the end', () => {
    const e = groupRows(ROWS, opts())
    expect(pageEntries(e, 99, 2).map((x) => x.key)).toEqual(['row:i5'])
    expect(pageEntries(e, 0, 2)).toHaveLength(2)
  })
})

describe('lookups and ticks', () => {
  it('finds the entry / group that holds a pre-selected store', () => {
    const e = groupRows(ROWS, opts())
    expect(entryIndexOf(e, (r) => r.id === 'a2')).toBe(0)
    expect(entryIndexOf(e, (r) => r.id === 'p1')).toBe(3)
    expect(entryIndexOf(e, (r) => r.id === 'nope')).toBe(-1)
    expect(groupKeysHolding(e, (r) => r.id === 'a2')).toEqual(['sa:mcd:x'])
    expect(groupKeysHolding(e, (r) => r.id === 'flat')).toEqual([]) // a flat row has no group to open
  })

  it('group tick: all / some / none, and the toggle selects all unless all were already ticked', () => {
    const ids = ['a1', 'a2']
    expect(groupTickState(ids, new Set())).toEqual({ all: false, some: false })
    expect(groupTickState(ids, new Set(['a1']))).toEqual({ all: false, some: true })
    expect(groupTickState(ids, new Set(['a1', 'a2', 'z']))).toEqual({ all: true, some: false })
    expect([...toggleGroupTicks(ids, new Set(['a1', 'z']))].sort()).toEqual(['a1', 'a2', 'z'])
    expect([...toggleGroupTicks(ids, new Set(['a1', 'a2', 'z']))]).toEqual(['z'])
  })

  it('hasAnyGroup is false without a map or a mapped row', () => {
    expect(hasAnyGroup(ROWS, (r) => r.id, GROUPS)).toBe(true)
    expect(hasAnyGroup([R('flat', 'x', 1)], (r) => r.id, GROUPS)).toBe(false)
    expect(hasAnyGroup(ROWS, (r) => r.id, null)).toBe(false)
  })

  it('storeCountLabel pluralises', () => {
    expect(storeCountLabel(1)).toBe('1 store')
    expect(storeCountLabel(17)).toBe('17 stores')
  })
})
