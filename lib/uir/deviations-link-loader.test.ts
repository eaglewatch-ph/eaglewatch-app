import { describe, it, expect, vi, beforeEach } from 'vitest'

const getSaActionable = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dtr-scope', () => ({ getSaActionableDetachmentIds: getSaActionable }))

import { loadDeviationsLinkAccess } from './deviations-link-loader'
import { canOpenGuardDeviations } from './deviations-link'

// A recording fake: dtr_entries / guard_soundoffs probes return the rows the test seeds, honouring the .in() chunk.
function fake(rows: { dtr?: string[]; soundoffs?: string[]; dtrError?: boolean }) {
  const calls: Array<{ table: string; ids: string[] }> = []
  const from = (table: string) => {
    let ids: string[] = []
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'gte', 'lte', 'is']) q[m] = () => q
    q.in = (_c: string, v: string[]) => { ids = v; calls.push({ table, ids: v }); return q }
    q.limit = async () => {
      if (table === 'dtr_entries' && rows.dtrError) return { data: null, error: { code: 'X' } }
      const have = table === 'dtr_entries' ? rows.dtr ?? [] : rows.soundoffs ?? []
      return { data: ids.filter((i) => have.includes(i)).map((guard_id) => ({ guard_id })), error: null }
    }
    return q
  }
  return { from, calls }
}
const win = { from: '2026-10-01', to: '2026-10-15' }

beforeEach(() => { getSaActionable.mockReset(); getSaActionable.mockResolvedValue(['d1']) })

describe('loadDeviationsLinkAccess (mirrors canViewDutyPattern, batched)', () => {
  it('admin tier: all, no reads', async () => {
    const sb = fake({})
    expect((await loadDeviationsLinkAccess(sb, 'u', ['admin'], [{ guardId: 'g1', homeDetachmentId: 'd9' }], win)).all).toBe(true)
    expect(getSaActionable).not.toHaveBeenCalled()
    expect(sb.calls).toEqual([])
  })
  it('a supervisor is scoped: home in scope, a readable DTR row, a readable sound-off, else no', async () => {
    const sb = fake({ dtr: ['gB'], soundoffs: ['gC'] })
    const guards = [
      { guardId: 'gA', homeDetachmentId: 'd1' }, { guardId: 'gB', homeDetachmentId: 'd9' },
      { guardId: 'gC', homeDetachmentId: null }, { guardId: 'gD', homeDetachmentId: 'd9' },
    ]
    const a = await loadDeviationsLinkAccess(sb, 'u', ['supervisor'], guards, win)
    expect(a.all).toBe(false)
    expect(guards.map((g) => canOpenGuardDeviations(a, g.guardId, g.homeDetachmentId))).toEqual([true, true, true, false])
    // in-scope guard is never probed; the sound-off probe only sees guards the DTR probe did not settle
    expect(sb.calls.find((c) => c.table === 'dtr_entries')!.ids.sort()).toEqual(['gB', 'gC', 'gD'])
    expect(sb.calls.find((c) => c.table === 'guard_soundoffs')!.ids.sort()).toEqual(['gC', 'gD'])
  })
  it('batches: 45 guards are probed in chunks of at most 20 (never a call per guard, never 100+ ids)', async () => {
    const guards = Array.from({ length: 45 }, (_, i) => ({ guardId: `g${i}`, homeDetachmentId: 'dx' }))
    const sb = fake({})
    await loadDeviationsLinkAccess(sb, 'u', ['sa'], guards, win)
    const dtr = sb.calls.filter((c) => c.table === 'dtr_entries')
    expect(dtr.map((c) => c.ids.length)).toEqual([20, 20, 5])
  })
  it('a failed probe fails closed for those guards (no link), not a crash', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a = await loadDeviationsLinkAccess(fake({ dtrError: true }), 'u', ['sa'], [{ guardId: 'g1', homeDetachmentId: 'd9' }], win)
    expect(canOpenGuardDeviations(a, 'g1', 'd9')).toBe(false)
    spy.mockRestore()
  })
  it('a throwing scope read fails closed', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    getSaActionable.mockRejectedValue(new Error('x'))
    const a = await loadDeviationsLinkAccess(fake({}), 'u', ['sa'], [{ guardId: 'g1', homeDetachmentId: 'd1' }], win)
    expect(canOpenGuardDeviations(a, 'g1', 'd1')).toBe(false)
    spy.mockRestore()
  })
})
