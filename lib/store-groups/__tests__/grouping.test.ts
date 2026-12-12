import { describe, it, expect } from 'vitest'
import { buildSnapshot } from '../snapshot'
import { groupForManpower, relieverCarriers, summarizeGroups, groupAnchorOwners, groupAnchorId } from '../grouping'

type B = { id: string; name: string }
const b = (id: string, name = id): B => ({ id, name })
const row = (id: string, g: number | null, sa: string, status = 'operational', raw: string | null = null) =>
  ({ id, store_group: g, status, sa_key: sa, sa_name_raw: raw })

// e1 = Ana: groups 1 {a1,a2}, 2 {a3 hidden}, Ungrouped {a4}; e2 = Ben: group 3 {b1, b2 hidden}
// raw:dee lim: group 4 {r1}; unassigned: group 5 {u1}; a terminated branch t1 still holding 1
const snap = buildSnapshot({
  branches: [
    row('a1', 1, 'e1'), row('a2', 1, 'e1'), row('a3', 2, 'e1'), row('a4', null, 'e1'),
    row('b1', 3, 'e2'), row('b2', 3, 'e2'),
    row('r1', 4, 'raw:dee lim', 'operational', 'Dee Lim'), row('u1', 5, 'unassigned'),
    row('t1', 1, 'e1', 'terminated'),
  ],
  names: [{ store_group: 1, name: 'Iloilo' }],
})
const names = new Map([['e1', 'Ana Reyes'], ['e2', 'Ben Cruz']])
const visible = [b('a2', 'Bravo'), b('a1', 'Alpha'), b('a4'), b('b1'), b('r1'), b('u1'), b('t1')]

describe('groupForManpower', () => {
  const out = groupForManpower(visible, snap, names, 'No SA Assigned')

  it('orders SAs by lowest group, unassigned last, with snapshot labels', () => {
    expect(out.map((s) => s.saLabel)).toEqual(['Ana Reyes', 'Ben Cruz', 'Dee Lim', 'No SA Assigned'])
  })
  it('stored numbers, names attached, branches by name, Ungrouped last (non-active shown as Ungrouped)', () => {
    const ana = out[0]
    expect(ana.buckets.map((x) => x.kind)).toEqual(['group', 'hidden', 'ungrouped'])
    const g1 = ana.buckets[0] as Extract<(typeof ana.buckets)[number], { kind: 'group' }>
    expect(g1.ref).toMatchObject({ storeGroup: 1, name: 'Iloilo', anchorId: 'a1', memberIds: ['a1', 'a2'], relieverId: null })
    expect(g1.branches.map((x) => x.id)).toEqual(['a1', 'a2'])
    const ung = ana.buckets[2] as Extract<(typeof ana.buckets)[number], { kind: 'ungrouped' }>
    expect(ung.branches.map((x) => x.id)).toEqual(['a4', 't1'])
  })
  it('a hidden member stays in memberIds (else every rename would be refused as stale)', () => {
    const ben = out[1]
    const g3 = ben.buckets[0] as Extract<(typeof ben.buckets)[number], { kind: 'group' }>
    expect(g3.branches.map((x) => x.id)).toEqual(['b1'])
    expect(g3.ref.memberIds).toEqual(['b1', 'b2'])
  })
  it('an all-hidden group is a slim row and a move target, but carries no reliever', () => {
    const ana = out[0]
    expect(ana.buckets[1]).toMatchObject({ kind: 'hidden', ref: { storeGroup: 2, name: null, anchorId: 'a3', memberIds: ['a3'] } })
    expect(ana.targets.map((t) => t.storeGroup)).toEqual([1, 2])
    expect(relieverCarriers(out).map((x) => x.id)).toEqual(['a1', 'a4', 'b1', 'r1', 'u1'])
  })
  it('includeHidden:false drops slim rows and SAs left empty', () => {
    const onlyBen = groupForManpower([b('b1')], snap, names, 'x', { includeHidden: false })
    expect(onlyBen.map((s) => s.saKey)).toEqual(['e2'])
    expect(onlyBen[0].targets.map((t) => t.storeGroup)).toEqual([3])
  })
  it('deploy window: a number shared by two SAs renders under both; each ref carries the FULL membership but anchors on its OWN SA', () => {
    const shared = buildSnapshot({ branches: [row('x1', 16, 'e1'), row('y1', 16, 'e2')], names: [] })
    const sas = groupForManpower([b('x1'), b('y1')], shared, names, 'x')
    const refs = sas.map((s) => (s.buckets[0] as { ref: object }).ref)
    expect(refs[0]).toMatchObject({ storeGroup: 16, name: null, anchorId: 'x1', memberIds: ['x1', 'y1'] })
    expect(refs[1]).toMatchObject({ storeGroup: 16, name: null, anchorId: 'y1', memberIds: ['x1', 'y1'] })
    // the pill a second-SA mover clicks sends y1 (its own SA) + both members, which is what the RPC accepts
    expect(sas[1].targets[0].anchorId).toBe('y1')
  })
  it('reliever pointer (extra E4): its branch is listed first and carries the reliever; a stale pointer is ignored', () => {
    const withPtr = buildSnapshot({
      branches: [row('a1', 1, 'e1'), row('a2', 1, 'e1'), row('z9', 2, 'e1')],
      names: [], relievers: [{ store_group: 1, detachment_id: 'a2' }, { store_group: 2, detachment_id: 'a1' }],
    })
    const [sa] = groupForManpower([b('a1', 'Alpha'), b('a2', 'Bravo'), b('z9')], withPtr, names, 'x')
    const g1 = sa.buckets[0] as Extract<(typeof sa.buckets)[number], { kind: 'group' }>
    expect(g1.ref.relieverId).toBe('a2')
    expect(g1.branches.map((x) => x.id)).toEqual(['a2', 'a1'])
    expect(relieverCarriers([sa]).map((x) => x.id)).toEqual(['a2', 'z9'])
    expect((sa.buckets[1] as { ref: { relieverId: string | null } }).ref.relieverId).toBeNull()   // a1 is not in group 2
  })
  it('summary for the Groups strip (extra E5): counts agree with relieverCarriers', () => {
    const vacant = new Set(['a1', 'u1', 'a4'])   // a4 is an Ungrouped carrier (D1)
    const sum = summarizeGroups(out, (first) => vacant.has(first.id))
    expect(sum.groups).toBe(5)                          // 1, 2 (hidden), 3, 4, 5
    expect(sum.unnamed).toBe(4)                         // only 1 is named
    expect(sum.hiddenGroups).toBe(1)
    expect(sum.vacantRelievers).toBe(relieverCarriers(out).filter((x) => vacant.has(x.id)).length)
    expect(sum.vacantRelievers).toBe(3)                 // a1, a4 (Ungrouped), u1
    expect(sum.chips.map((c) => [c.storeGroup, c.label, c.vacant, c.hidden])).toEqual([
      [1, 'Group 1 · Iloilo', true, false], [2, 'Group 2', false, true], [3, 'Group 3', false, false],
      [4, 'Group 4', false, false], [5, 'Group 5', true, false],
    ])
  })

  it('SA order: unassigned last even with the LOWEST group; an Ungrouped-only SA sits after SAs with groups, before unassigned', () => {
    const order = buildSnapshot({
      branches: [row('u1', 1, 'unassigned'), row('a1', 2, 'e1'), row('b1', 3, 'e2'), row('c1', null, 'e3')],
      names: [],
    })
    const labels = new Map([['e1', 'Ana Reyes'], ['e2', 'Ben Cruz'], ['e3', 'Abe Only']])
    const sas = groupForManpower([b('u1'), b('a1'), b('b1'), b('c1')], order, labels, 'No SA Assigned')
    expect(sas.map((s) => s.saLabel)).toEqual(['Ana Reyes', 'Ben Cruz', 'Abe Only', 'No SA Assigned'])
  })
})

describe('summarizeGroups in the deploy window (shared number)', () => {
  const shared = buildSnapshot({ branches: [row('x1', 16, 'e1'), row('y1', 16, 'e2')], names: [] })
  const sa = (visibleIds: string[]) => groupForManpower(visibleIds.map((id) => b(id)), shared, names, 'x')

  it('a number shared by two SAs is ONE chip', () => {
    const sum = summarizeGroups(sa(['x1', 'y1']), () => false)
    expect(sum.groups).toBe(1)
    expect(sum.chips.map((c) => c.storeGroup)).toEqual([16])
  })
  it('the chip is vacant if ANY SA\'s bucket is, so it agrees with vacantRelievers; saLabel stays the first SA\'s', () => {
    const sum = summarizeGroups(sa(['x1', 'y1']), (c) => c.id === 'y1')
    expect(sum.vacantRelievers).toBe(1)
    expect(sum.chips).toMatchObject([{ storeGroup: 16, vacant: true, hidden: false, saLabel: 'Ana Reyes' }])
  })
  it('the chip is hidden only when EVERY SA\'s bucket is hidden', () => {
    const one = summarizeGroups(sa(['y1']), () => false)       // e1's bucket is a slim row, e2's is drawn
    expect(one.chips[0].hidden).toBe(false)
    expect(one.hiddenGroups).toBe(0)
    const all = summarizeGroups(sa([]), () => false)               // both slim rows
    expect(all.chips.map((c) => [c.storeGroup, c.hidden])).toEqual([[16, true]])
    expect(all.hiddenGroups).toBe(1)
  })
})

describe('groupAnchorOwners / groupAnchorId (unique DOM ids in the deploy window)', () => {
  const shared = buildSnapshot({ branches: [row('x1', 16, 'e1'), row('y1', 16, 'e2'), row('z1', 17, 'e2'), row('w1', null, 'e2')], names: [] })
  const sas = groupForManpower(['x1', 'y1', 'z1', 'w1'].map((id) => b(id)), shared, names, 'x')
  const owners = groupAnchorOwners(sas)

  it('a shared number is owned by the FIRST SA in display order (the one the chip jumps to)', () => {
    expect(sas.map((s) => s.saKey)).toEqual(['e1', 'e2'])
    expect(owners.get(16)).toBe('e1')
    expect(owners.get(17)).toBe('e2')
  })
  it('only the owner gets an id; Ungrouped never does; the suffix is applied', () => {
    expect(groupAnchorId(owners, 'e1', 16, '')).toBe('group-16')
    expect(groupAnchorId(owners, 'e2', 16, '')).toBeUndefined()
    expect(groupAnchorId(owners, 'e2', 17, '-m')).toBe('group-17-m')
  })
  it('every id the page would render is unique', () => {
    const ids = sas.flatMap((sa) => sa.buckets.flatMap((bk) =>
      bk.kind === 'ungrouped' ? [] : [groupAnchorId(owners, sa.saKey, bk.ref.storeGroup, '')]))
      .filter((x): x is string => !!x)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.sort()).toEqual(['group-16', 'group-17'])
  })
  it('the owner can be a hidden slim row; the chip names the owner SA (saKey + saLabel) and its id lands on that row', () => {
    const hiddenOwner = groupForManpower([b('y1')], shared, names, 'x') // e1's bucket for 16 is a slim row, e2's is drawn
    expect(hiddenOwner.find((sa) => sa.saKey === 'e1')!.buckets.map((bk) => bk.kind)).toEqual(['hidden'])
    const o = groupAnchorOwners(hiddenOwner)
    expect(o.get(16)).toBe('e1')
    expect(groupAnchorId(o, 'e1', 16, '-m')).toBe('group-16-m')
    expect(groupAnchorId(o, 'e2', 16, '-m')).toBeUndefined()
    const chip = summarizeGroups(hiddenOwner, () => false).chips.find((c) => c.storeGroup === 16)!
    expect(chip).toMatchObject({ saKey: 'e1', saLabel: names.get('e1') })
    expect(chip.saLabel).toBe(hiddenOwner.find((sa) => sa.saKey === o.get(16))!.saLabel)
  })
})
