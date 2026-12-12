// components/stats/__tests__/list-row-key.test.ts
// The drawer lists on both statistics dashboards were keyed by their LABEL TEXT. The
// cases below are the ones that were already reachable in the app.
import { describe, it, expect } from 'vitest'
import { withRowKeys, listRowIdentity, type KeyableListRow } from '../list-row-key'

const keys = (rows: KeyableListRow[]) => withRowKeys(rows).map((r) => r.rowKey)

describe('withRowKeys', () => {
  it('separates two rows that share a label but open different cohorts', () => {
    // Two detachments with the same display name — the `sites` list draws both, and the
    // drill is the only thing that tells them apart.
    const k = keys([
      { label: 'Store 149', n: 4, drill: { key: 'det', value: 'd1' } } as KeyableListRow,
      { label: 'Store 149', n: 2, drill: { key: 'det', value: 'd2' } } as KeyableListRow,
    ])
    expect(new Set(k).size).toBe(2)
  })

  it('separates two periods that print the same label', () => {
    // `bucketLabel` prints "15 Jul" for 15 July of every year.
    const k = keys([
      { label: '15 Jul', drill: [{ key: 'bar', value: 'new' }, { key: 'bucket', value: '2025-07-15' }] } as KeyableListRow,
      { label: '15 Jul', drill: [{ key: 'bar', value: 'new' }, { key: 'bucket', value: '2026-07-15' }] } as KeyableListRow,
    ])
    expect(new Set(k).size).toBe(2)
  })

  it('separates the same period under two different series', () => {
    const k = keys([
      { label: 'New · 17 Aug', drill: [{ key: 'bar', value: 'new' }, { key: 'bucket', value: '2026-08-17' }] } as KeyableListRow,
      { label: 'Resolved · 17 Aug', drill: [{ key: 'bar', value: 'resolved' }, { key: 'bucket', value: '2026-08-17' }] } as KeyableListRow,
    ])
    expect(new Set(k).size).toBe(2)
  })

  it('falls back to the label for a row that opens nothing', () => {
    expect(keys([{ label: 'Under 7 days' }, { label: '7 to 14 days' }])).toEqual([
      'label:Under 7 days', 'label:7 to 14 days',
    ])
  })

  it('still makes a key unique when BOTH the label and the drill repeat', () => {
    // Nothing produces this today; the ordinal is what stops a future list from ever
    // handing React a duplicate.
    const k = keys([
      { label: 'No site' },
      { label: 'No site' },
      { label: 'No site' },
    ])
    expect(new Set(k).size).toBe(3)
    expect(k[0]).toBe('label:No site')
  })

  it('assigns keys in source order, so filtering and sorting cannot move them', () => {
    const rows: KeyableListRow[] = [
      { label: 'Alpha', drill: { key: 'det', value: 'a' } },
      { label: 'Beta', drill: { key: 'det', value: 'b' } },
      { label: 'Gamma', drill: { key: 'det', value: 'c' } },
    ]
    const keyed = withRowKeys(rows)
    const byKey = Object.fromEntries(keyed.map((r) => [r.label, r.rowKey]))
    const resorted = [...keyed].sort((x, y) => y.label.localeCompare(x.label))
    const searched = resorted.filter((r) => r.label !== 'Beta')
    for (const r of searched) expect(r.rowKey).toBe(byKey[r.label])
  })

  it('leaves every other field on the row untouched', () => {
    const [r] = withRowKeys([{ label: 'Alpha', n: 7, risk: 'red', drill: { key: 'det', value: 'a' } } as KeyableListRow & { n: number; risk: string }])
    expect(r).toMatchObject({ label: 'Alpha', n: 7, risk: 'red', rowKey: 'det=a' })
  })
})

describe('listRowIdentity', () => {
  it('reads a single drill and an array of drills the same way', () => {
    expect(listRowIdentity({ label: 'x', drill: { key: 'det', value: 'a' } })).toBe('det=a')
    expect(listRowIdentity({ label: 'x', drill: [{ key: 'det', value: 'a' }] })).toBe('det=a')
  })

  it('treats an empty drill array as no drill at all', () => {
    expect(listRowIdentity({ label: 'x', drill: [] })).toBe('label:x')
  })

  it('keeps the ORDER of a multi-step trail — two steps swapped are not the same drill', () => {
    const a = listRowIdentity({ label: 'x', drill: [{ key: 'bar', value: 'new' }, { key: 'bucket', value: 'b' }] })
    const b = listRowIdentity({ label: 'x', drill: [{ key: 'bucket', value: 'b' }, { key: 'bar', value: 'new' }] })
    expect(a).not.toBe(b)
  })
})
