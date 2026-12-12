import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ coverage: vi.fn(), rows: [] as unknown[], resolveFails: false }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/detachments/coverage', () => ({ getCoverageForDetachments: m.coverage }))
// resolvePools reads the database; its grouping (who is live, who is in which pool) is the REAL groupPools.
vi.mock('@/lib/detachments/pools', async (orig) => {
  const actual = await orig<typeof import('@/lib/detachments/pools')>()
  return {
    ...actual,
    resolvePools: async (_s: unknown, _ids: string[], today: string) => {
      if (m.resolveFails) throw new Error('db down')
      return actual.groupPools(m.rows as never, today)
    },
  }
})
import {
  applyOnDuty, loadPooledRosterHref, loadSubOnDuty, ownStaffOf, pooledRosterHref, rosterHrefForPool, shouldResolveRoster,
} from '../sub-on-duty'

const pooled = (id: string, onDuty: number, incoming: number) => ({
  kind: 'pooled', detachmentId: id, mainId: 'main', mainName: 'Main',
  own: { authorized: 9, onDuty, incoming }, pool: { authorized: 30, onDuty: 99, incoming: 9 },
})

beforeEach(() => { vi.clearAllMocks(); m.rows = []; m.resolveFails = false })

describe('ownStaffOf', () => {
  it('a pooled sub reports its OWN staff, never the pool figures', () => {
    expect(ownStaffOf(pooled('s1', 4, 1) as never)).toEqual({ onDuty: 4, incoming: 1 })
  })
  it('an unpooled entry (terminated or unlinked) reports its own figures', () => {
    expect(ownStaffOf({ kind: 'own', onDuty: 2, incoming: 0, authorized: 5 } as never)).toEqual({ onDuty: 2, incoming: 0 })
  })
})

describe('loadSubOnDuty', () => {
  it('one hub call for all ids, returned as a plain object', async () => {
    m.coverage.mockResolvedValue(new Map([['s1', pooled('s1', 4, 1)], ['s2', pooled('s2', 0, 0)]]))
    const res = await loadSubOnDuty({} as never, ['s1', 's2', 's1'], '2026-10-14')
    expect(m.coverage).toHaveBeenCalledTimes(1)
    expect(m.coverage).toHaveBeenCalledWith({}, ['s1', 's2'], '2026-10-14')
    expect(res).toEqual({ byId: { s1: { onDuty: 4, incoming: 1 }, s2: { onDuty: 0, incoming: 0 } }, failed: false })
  })
  it('no ids: no call', async () => {
    expect(await loadSubOnDuty({} as never, [], '2026-10-14')).toEqual({ byId: {}, failed: false })
    expect(m.coverage).not.toHaveBeenCalled()
  })
  it('a failed read degrades to failed:true (no zeros) and logs a constant message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.coverage.mockRejectedValue(new Error('x'))
    expect(await loadSubOnDuty({} as never, ['s1'], '2026-10-14')).toEqual({ byId: {}, failed: true })
    expect(spy).toHaveBeenCalledWith('[sub on-duty] load failed', expect.any(Object))
    spy.mockRestore()
  })
})

describe('pooledRosterHref', () => {
  it('several detachments open the combined roster; one opens the single roster; none is null', () => {
    expect(pooledRosterHref(['m', 's1', 's2'])).toBe('/dashboard/supervisors-portal/roster?dets=m,s1,s2')
    expect(pooledRosterHref(['m'])).toBe('/dashboard/supervisors-portal/roster?det=m')
    expect(pooledRosterHref([])).toBeNull()
  })
})

const TODAY = '2026-10-14'
const row = (id: string, parent: string | null, over: Record<string, unknown> = {}) =>
  ({ id, name: id, parent_detachment_id: parent, status: 'operational', end_date: null, reliever_ratio: null, ...over })

describe('loadPooledRosterHref (canonical live pool)', () => {
  it('from a sub: main + live subs, without an expired or a terminated child that kept its parent link', async () => {
    m.rows = [
      row('main', null), row('s1', 'main'), row('s2', 'main'),
      row('exp', 'main', { end_date: '2026-10-01' }), row('term', 'main', { status: 'terminated' }),
    ]
    const href = await loadPooledRosterHref({} as never, 's1', TODAY, 'sub')
    expect(href).toBe('/dashboard/supervisors-portal/roster?dets=main,s1,s2')
    expect(href).not.toMatch(/exp|term/)
  })
  it('a sub whose main has expired is its own pool: single-detachment href', async () => {
    m.rows = [row('main', null, { end_date: '2026-10-01' }), row('s1', 'main')]
    expect(await loadPooledRosterHref({} as never, 's1', TODAY, 'sub')).toBe('/dashboard/supervisors-portal/roster?det=s1')
  })
  it('a terminated current sub has no pool: no link, no crash', async () => {
    m.rows = [row('main', null), row('s1', 'main', { status: 'terminated' })]
    expect(await loadPooledRosterHref({} as never, 's1', TODAY, 'sub')).toBeNull()
  })
  it('an expired current detachment has no pool: no link', async () => {
    m.rows = [row('d1', null, { end_date: '2026-10-01' })]
    expect(await loadPooledRosterHref({} as never, 'd1', TODAY, 'sub')).toBeNull()
  })
  it('a failed pool read degrades to no link and logs a constant message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.resolveFails = true
    expect(await loadPooledRosterHref({} as never, 's1', TODAY, 'sub')).toBeNull()
    expect(spy).toHaveBeenCalledWith('[sub on-duty] pool resolve failed', expect.any(Object))
    spy.mockRestore()
  })
})

describe('loadPooledRosterHref by panel mode', () => {
  it('pool mode: a main with live subs gets the combined roster', async () => {
    m.rows = [row('main', null), row('s1', 'main'), row('dead', 'main', { status: 'terminated' })]
    expect(await loadPooledRosterHref({} as never, 'main', TODAY, 'pool'))
      .toBe('/dashboard/supervisors-portal/roster?dets=main,s1')
  })
  it('pool mode: a main whose only subs are terminated or expired pools nothing: no link', async () => {
    m.rows = [row('main', null), row('dead', 'main', { status: 'terminated' }), row('exp', 'main', { end_date: '2026-10-01' })]
    expect(await loadPooledRosterHref({} as never, 'main', TODAY, 'pool')).toBeNull()
  })
  it('pool mode: a standalone with no subs: no link', async () => {
    m.rows = [row('d1', null)]
    expect(await loadPooledRosterHref({} as never, 'd1', TODAY, 'pool')).toBeNull()
  })
})

describe('rosterHrefForPool', () => {
  const pool = (memberIds: string[]) => ({ mainId: memberIds[0], mainName: 'M', memberIds, subIds: memberIds.slice(1), relieverRatio: null })
  it('no pool is no link in both modes', () => {
    expect(rosterHrefForPool(undefined, 'pool')).toBeNull()
    expect(rosterHrefForPool(undefined, 'sub')).toBeNull()
  })
  it('a pool of one: hidden in pool mode, single-detachment href in sub mode', () => {
    expect(rosterHrefForPool(pool(['a']), 'pool')).toBeNull()
    expect(rosterHrefForPool(pool(['a']), 'sub')).toBe('/dashboard/supervisors-portal/roster?det=a')
  })
  it('a pool of several opens the combined roster', () => {
    expect(rosterHrefForPool(pool(['a', 'b']), 'pool')).toBe('/dashboard/supervisors-portal/roster?dets=a,b')
  })
})

describe('shouldResolveRoster (skip reads that cannot change the answer)', () => {
  const base = { mode: 'pool' as const, self: { status: 'operational', end_date: null }, subs: [{ status: 'operational' }], subsFailed: false, today: TODAY }
  it('resolves for a live detachment with a live sub', () => {
    expect(shouldResolveRoster(base)).toBe(true)
  })
  it('skips when this detachment is terminated or expired (it has no pool)', () => {
    expect(shouldResolveRoster({ ...base, self: { status: 'terminated', end_date: null } })).toBe(false)
    expect(shouldResolveRoster({ ...base, self: { status: 'operational', end_date: '2026-10-01' } })).toBe(false)
    expect(shouldResolveRoster({ ...base, mode: 'sub', self: { status: 'terminated' } })).toBe(false)
  })
  it('pool mode: skips when the subs read succeeded and none is live-capable (none, or all terminated)', () => {
    expect(shouldResolveRoster({ ...base, subs: [] })).toBe(false)
    expect(shouldResolveRoster({ ...base, subs: [{ status: 'terminated' }] })).toBe(false)
  })
  it('pool mode: a FAILED subs read still resolves (the empty list is not evidence)', () => {
    expect(shouldResolveRoster({ ...base, subs: [], subsFailed: true })).toBe(true)
  })
  it('sub mode resolves whatever the (unused) subs list says', () => {
    expect(shouldResolveRoster({ ...base, mode: 'sub', subs: [] })).toBe(true)
  })
})

describe('applyOnDuty', () => {
  const rows = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]
  it('merges counts by id and leaves a row the hub did not return undefined (hidden, not 0)', () => {
    const out = applyOnDuty(rows, { byId: { a: { onDuty: 3, incoming: 1 } }, failed: false })
    expect(out[0]).toEqual({ id: 'a', name: 'A', onDuty: 3, incoming: 1 })
    expect(out[1]).toEqual({ id: 'b', name: 'B' })
    expect('onDuty' in out[1]).toBe(false)
  })
  it('a failed read marks EVERY row null, never 0', () => {
    expect(applyOnDuty(rows, { byId: {}, failed: true })).toEqual([
      { id: 'a', name: 'A', onDuty: null, incoming: null },
      { id: 'b', name: 'B', onDuty: null, incoming: null },
    ])
  })
  it('a real zero stays 0', () => {
    expect(applyOnDuty(rows, { byId: { a: { onDuty: 0, incoming: 0 } }, failed: false })[0]).toMatchObject({ onDuty: 0, incoming: 0 })
  })
})
