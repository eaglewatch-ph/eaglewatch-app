import { describe, it, expect } from 'vitest'
import { groupPools, poolVisibility, isLiveDetachment, resolvePools, poolStandingWithParent, type PoolMemberRow } from './pools'

const T = '2026-10-12'
const r = (id: string, over: Partial<PoolMemberRow> = {}): PoolMemberRow => ({
  id, name: id.toUpperCase(), parent_detachment_id: null, status: 'operational', end_date: null, ds_count: null, ns_count: null, start_date: null, reliever_ratio: '4:1', ...over,
})

describe('groupPools', () => {
  it('a main and its live subs form one pool keyed by the main; the main’s ratio wins', () => {
    const { pools, poolOf } = groupPools([r('m'), r('a', { parent_detachment_id: 'm', reliever_ratio: '6:1' }), r('b', { parent_detachment_id: 'm' })], T)
    expect(poolOf.get('a')).toBe('m')
    expect(pools.get('m')).toEqual({ mainId: 'm', mainName: 'M', memberIds: ['m', 'a', 'b'], subIds: ['a', 'b'], relieverRatio: '4:1' })
  })
  it('an unlinked detachment is a pool of one', () => {
    expect(groupPools([r('x')], T).pools.get('x')?.memberIds).toEqual(['x'])
  })
  it('a terminated sub is not a member (and has no pool)', () => {
    const { pools, poolOf } = groupPools([r('m'), r('a', { parent_detachment_id: 'm', status: 'terminated', end_date: '2026-10-01' })], T)
    expect(pools.get('m')?.memberIds).toEqual(['m'])
    expect(poolOf.has('a')).toBe(false)
  })
  it('a live sub whose main is not live (or missing) is its own pool', () => {
    const { poolOf } = groupPools([r('m', { status: 'terminated', end_date: '2026-10-01' }), r('a', { parent_detachment_id: 'm' })], T)
    expect(poolOf.get('a')).toBe('a')
    expect(groupPools([r('a', { parent_detachment_id: 'gone' })], T).poolOf.get('a')).toBe('a')
  })
})

describe('isLiveDetachment', () => {
  it('end_date today is still live; yesterday is not', () => {
    expect(isLiveDetachment({ status: 'operational', end_date: T }, T)).toBe(true)
    expect(isLiveDetachment({ status: 'single_post', end_date: '2026-10-11' }, T)).toBe(false)
  })
})

describe('poolVisibility (§8)', () => {
  const pool = { mainId: 'm', mainName: 'M', memberIds: ['m', 'a'], subIds: ['a'], relieverRatio: '4:1' }
  it('admin (null) and anyone who can see the main → full', () => {
    expect(poolVisibility(pool, null)).toBe('full')
    expect(poolVisibility(pool, new Set(['m']))).toBe('full')
  })
  it('sub in reach, main not → sub-only', () => {
    expect(poolVisibility(pool, new Set(['a']))).toBe('sub-only')
  })
})

// Minimal PostgREST stand-in: from().select().in(col, ids).order().range() resolves { data, error }.
// `inCalls` records every .in() so a test can prove the chunk path ran.
function fakeClient(table: PoolMemberRow[], error: { message: string } | null = null) {
  const inCalls: Array<{ col: string; ids: string[] }> = []
  const client = {
    from: (_t: string) => ({
      select: (_cols: string) => {
        let rows = table
        const q = {
          in(col: keyof PoolMemberRow, ids: string[]) {
            inCalls.push({ col, ids })
            rows = rows.filter((x) => ids.includes(x[col] as string))
            return q
          },
          order() { return q },
          range(from: number, to: number) { return Promise.resolve({ data: error ? null : rows.slice(from, to + 1), error }) },
        }
        return q
      },
    }),
  }
  return { client, inCalls }
}

describe('resolvePools', () => {
  const table = [
    r('m'),
    r('a', { parent_detachment_id: 'm' }),
    r('b', { parent_detachment_id: 'm' }),
    r('t', { parent_detachment_id: 'm', status: 'terminated', end_date: null }),
    r('e', { parent_detachment_id: 'm', end_date: '2026-10-11' }),
    r('z'),
  ]
  it('scope holds only a sub: still resolves the main and every live sibling (counts only)', async () => {
    const { pools, poolOf, rowsById } = await resolvePools(fakeClient(table).client, ['a'], T)
    expect(poolOf.get('a')).toBe('m')
    expect(pools.get('m')?.memberIds).toEqual(['m', 'a', 'b'])
    expect(rowsById.has('z')).toBe(false)
  })
  it('member order does not depend on which ids were in scope', async () => {
    const viaA = await resolvePools(fakeClient(table).client, ['a'], T)
    const viaB = await resolvePools(fakeClient(table).client, ['b'], T)
    const viaM = await resolvePools(fakeClient(table).client, ['m'], T)
    expect(viaA.pools.get('m')?.memberIds).toEqual(viaB.pools.get('m')?.memberIds)
    expect(viaM.pools.get('m')).toEqual(viaA.pools.get('m'))
  })
  it('scope holds only the main: subs outside the set are pulled in', async () => {
    const { pools, poolOf } = await resolvePools(fakeClient(table).client, ['m'], T)
    expect(pools.get('m')?.subIds).toEqual(['a', 'b'])
    expect(poolOf.get('b')).toBe('m')
  })
  it('a terminated sub (or one past its end date) is fetched but excluded from the pool', async () => {
    const { pools, poolOf, rowsById } = await resolvePools(fakeClient(table).client, ['m'], T)
    expect(rowsById.has('t')).toBe(true)
    expect(pools.get('m')?.memberIds).not.toContain('t')
    expect(poolOf.has('t')).toBe(false)
    expect(rowsById.has('e')).toBe(true)
    expect(pools.get('m')?.memberIds).not.toContain('e')
    expect(poolOf.has('e')).toBe(false)
  })
  it('more than 50 ids go through several .in() calls and the result is complete', async () => {
    const mains = Array.from({ length: 120 }, (_, i) => r(`m${String(i).padStart(3, '0')}`))
    const subs = mains.map((m, i) => r(`s${String(i).padStart(3, '0')}`, { parent_detachment_id: m.id }))
    const { client, inCalls } = fakeClient([...mains, ...subs])
    const { pools, poolOf } = await resolvePools(client, subs.map((s) => s.id), T)
    expect(inCalls.length).toBeGreaterThan(1)
    expect(Math.max(...inCalls.map((c) => c.ids.length))).toBeLessThanOrEqual(50)
    expect(pools.size).toBe(120)
    expect(poolOf.get('s119')).toBe('m119')
    expect(pools.get('m119')?.memberIds).toEqual(['m119', 's119'])
  })
  it('an empty id list resolves to nothing', async () => {
    const { pools } = await resolvePools(fakeClient(table).client, [], T)
    expect(pools.size).toBe(0)
  })
  it('a read error propagates instead of yielding a short pool', async () => {
    await expect(resolvePools(fakeClient(table, { message: 'boom' }).client, ['a'], T)).rejects.toThrow('boom')
  })
})

describe('poolStandingWithParent', () => {
  const sub = r('s', { parent_detachment_id: 'm' })
  it('a live sub of a live main is pooled', () => {
    expect(poolStandingWithParent(sub, r('m'), T)).toBe('pooled')
  })
  it('a live sub of a terminated or expired main counts on its own (groupPools makes it its own pool)', () => {
    expect(poolStandingWithParent(sub, r('m', { status: 'terminated' }), T)).toBe('main-ended')
    expect(poolStandingWithParent(sub, r('m', { end_date: '2026-10-11' }), T)).toBe('main-ended')
    expect(groupPools([sub, r('m', { status: 'terminated' })], T).poolOf.get('s')).toBe('s')
  })
  it('an ended sub is not counted with its main either', () => {
    expect(poolStandingWithParent(r('s', { parent_detachment_id: 'm', status: 'terminated' }), r('m'), T)).toBe('self-ended')
  })
  it('a main that ends today is still live (same boundary as groupPools)', () => {
    expect(poolStandingWithParent(sub, r('m', { end_date: T }), T)).toBe('pooled')
  })
})
