import { describe, it, expect } from 'vitest'
import { clusterWithPools, clusterDetachments, makePoolOf } from '../grouping'
import type { DetachmentRef, SupervisorAssignment } from '../types'

const det = (id: string, name: string, ratio: DetachmentRef['reliever_ratio'] = '6:1', client = 'Acme'): DetachmentRef =>
  ({ id, name, area: 'NCR', reliever_ratio: ratio, client_id: 'c1', client_name: client })
const sa = (detachment_id: string, employee_id: string): SupervisorAssignment =>
  ({ detachment_id, employee_id, employee_type: 'sa', position: 'Security Assistant' })

const M = det('m', 'Main', '4:1')
const S1 = det('s1', 'Sub One', '6:1')
const S2 = det('s2', 'Sub Two', '6:1')
const X = det('x', 'Xray', '6:1', 'Other')

describe('clusterWithPools', () => {
  it('with every id its own pool it equals clusterDetachments', () => {
    const dets = [M, X]
    expect(clusterWithPools(dets, [], (id) => id)).toEqual(clusterDetachments(dets, []))
  })

  it('subs join their main\'s cluster right after the main, and the label gains (+N sub)', () => {
    const poolOf = (id: string) => (id === 's1' || id === 's2' ? 'm' : id)
    const cl = clusterWithPools([X, S2, M, S1], [], poolOf)
    const mainCluster = cl.find((c) => c.detachmentIds.includes('m'))!
    expect(mainCluster.detachmentIds).toEqual(['m', 's1', 's2'])
    expect(mainCluster.label).toBe('Main (+2 sub)')
    expect(mainCluster.workRestRatio).toBe('4:1')   // the main's ratio, not the alphabetically-first member's
    expect(cl).toHaveLength(2)
    expect(cl.find((c) => c.detachmentIds.includes('x'))!.label).toBe('Xray')
  })

  it('a sub is not clustered by its own SA; it follows its main', () => {
    const poolOf = (id: string) => (id === 's1' ? 'm' : id)
    const cl = clusterWithPools([M, S1, X], [sa('m', 'sa1'), sa('s1', 'sa2'), sa('x', 'sa1')], poolOf)
    // m and x share SA sa1 (same area) -> one cluster; s1 rides along with m, sa2 anchors nothing
    expect(cl).toHaveLength(1)
    expect(cl[0].detachmentIds).toEqual(['m', 's1', 'x'])
    expect(cl[0].saEmployeeId).toBe('sa1')
    expect(cl[0].label).toBe('Main / Xray (+1 sub)')
  })

  it('a sub whose main is not in the list stands alone (never dropped)', () => {
    const cl = clusterWithPools([S1, X], [], (id) => (id === 's1' ? 'gone-main' : id))
    expect(cl.flatMap((c) => c.detachmentIds).sort()).toEqual(['s1', 'x'])
    expect(cl.find((c) => c.detachmentIds.includes('s1'))!.label).toBe('Sub One')
  })

  it('a self-referencing or chained pool id cannot orphan a detachment', () => {
    // 's1' -> 'm' but 'm' itself reports pool 's2' (inconsistent stamps): m is not a pool main, so s1 stands alone too
    const cl = clusterWithPools([M, S1, S2], [], (id) => ({ s1: 'm', m: 's2' } as Record<string, string>)[id] ?? id)
    expect(cl.flatMap((c) => c.detachmentIds).sort()).toEqual(['m', 's1', 's2'])
  })
})

describe('makePoolOf', () => {
  const parents = new Map<string, string | null>([['s1', 'm'], ['m', null], ['x', null]])
  const live = new Set(['m', 's1', 'x'])

  it('a stamped row wins, for any date (stamp = the pool at compute time)', () => {
    const f = makePoolOf({ stamps: new Map([['s1', 'old-main'], ['m', 'm']]), isToday: false, parentOf: parents, loadedIds: new Set([...live, 'old-main']) })
    expect(f('s1')).toBe('old-main')
    expect(f('m')).toBe('m')
  })
  it('a past date with no stamp (legacy row, or no row) is its own pool — today\'s links never rewrite history', () => {
    const f = makePoolOf({ stamps: new Map([['s1', null]]), isToday: false, parentOf: parents, loadedIds: live })
    expect(f('s1')).toBe('s1')
    expect(f('x')).toBe('x')
  })
  it('today with no stamp follows the live parent when that main is loaded', () => {
    const f = makePoolOf({ stamps: new Map(), isToday: true, parentOf: parents, loadedIds: live })
    expect(f('s1')).toBe('m')
  })
  it('today with no stamp ignores a parent that is not loaded (terminated main)', () => {
    const f = makePoolOf({ stamps: new Map(), isToday: true, parentOf: parents, loadedIds: new Set(['s1', 'x']) })
    expect(f('s1')).toBe('s1')
  })
})
