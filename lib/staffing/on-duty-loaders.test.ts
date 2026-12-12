import { describe, it, expect } from 'vitest'
import { loadOverdueGuardIds, loadMainOfficeId, OVERDUE_RELEVANT_STATUSES } from './on-duty-loaders'

type Call = { table: string; select?: string; inCol?: string; inVals?: string[] }

/** A recording fake of the one query shape these loaders use. `overdue` is the whole v_overdue_movements view. */
function fakeClient(overdue: { id: string; guard_id: string | null }[], failWith?: string) {
  const calls: Call[] = []
  const client = {
    from(table: string) {
      const call: Call = { table }
      calls.push(call)
      const builder = {
        select(cols: string) { call.select = cols; return builder },
        in(col: string, vals: string[]) { call.inCol = col; call.inVals = vals; return builder },
        order() { return builder },
        range(from: number, to: number) {
          if (failWith) return Promise.resolve({ data: null, error: { message: failWith } })
          const rows = call.inVals ? overdue.filter((r) => r.guard_id !== null && call.inVals!.includes(r.guard_id)) : overdue
          return Promise.resolve({ data: rows.slice(from, to + 1), error: null })
        },
      }
      return builder
    },
  }
  return { client, calls }
}

describe('loadOverdueGuardIds', () => {
  it('3 ids → chunked .in(guard_id) read, only requested ids returned', async () => {
    const { client, calls } = fakeClient([
      { id: 'm1', guard_id: 'g1' }, { id: 'm2', guard_id: 'other' }, { id: 'm3', guard_id: null },
    ])
    const out = await loadOverdueGuardIds(client, ['g1', 'g2', 'g3'])
    expect([...out]).toEqual(['g1'])
    expect(calls).toHaveLength(1)
    expect(calls[0].table).toBe('v_overdue_movements')
    expect(calls[0].inCol).toBe('guard_id')
    expect(calls[0].inVals).toEqual(['g1', 'g2', 'g3'])
  })
  it('600 ids → ONE whole-view read (no .in), filtered to the requested ids', async () => {
    const ids = Array.from({ length: 600 }, (_, i) => `g${i}`)
    const { client, calls } = fakeClient([
      { id: 'm1', guard_id: 'g5' }, { id: 'm2', guard_id: 'g599' }, { id: 'm3', guard_id: 'not-asked' },
    ])
    const out = await loadOverdueGuardIds(client, ids)
    expect([...out].sort()).toEqual(['g5', 'g599'])
    expect(calls).toHaveLength(1)
    expect(calls[0].inCol).toBeUndefined()
  })
  it('threshold boundary: 500 ids still use the chunked .in() reads, 501 switch to one whole-view read', async () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `g${i}`)
    const at500 = fakeClient([{ id: 'm1', guard_id: 'g499' }])
    expect([...(await loadOverdueGuardIds(at500.client, ids(500)))]).toEqual(['g499'])
    expect(at500.calls).toHaveLength(10) // 500 ids / 50 per chunk
    expect(at500.calls.every((c) => c.inCol === 'guard_id')).toBe(true)
    const at501 = fakeClient([{ id: 'm1', guard_id: 'g500' }])
    expect([...(await loadOverdueGuardIds(at501.client, ids(501)))]).toEqual(['g500'])
    expect(at501.calls).toHaveLength(1)
    expect(at501.calls[0].inCol).toBeUndefined()
  })
  it('duplicate ids count once toward the threshold', async () => {
    const { client, calls } = fakeClient([])
    await loadOverdueGuardIds(client, Array.from({ length: 900 }, () => 'same'))
    expect(calls).toHaveLength(1)
    expect(calls[0].inCol).toBe('guard_id')
  })
  it('a failed read rejects (chunked path and whole-view path) instead of returning an empty set', async () => {
    await expect(loadOverdueGuardIds(fakeClient([], 'boom').client, ['g1'])).rejects.toThrow('boom')
    const many = Array.from({ length: 600 }, (_, i) => `g${i}`)
    await expect(loadOverdueGuardIds(fakeClient([], 'boom').client, many)).rejects.toThrow('boom')
  })
  it('an IAO guard id passed in is looked up like any other', async () => {
    const { client } = fakeClient([{ id: 'm1', guard_id: 'iao-guard' }])
    expect(OVERDUE_RELEVANT_STATUSES.has('issued_assignment_order')).toBe(true)
    const out = await loadOverdueGuardIds(client, ['iao-guard'])
    expect(out.has('iao-guard')).toBe(true)
  })
  it('no ids → no query', async () => {
    const { client, calls } = fakeClient([])
    expect((await loadOverdueGuardIds(client, [])).size).toBe(0)
    expect(calls).toHaveLength(0)
  })
})

describe('OVERDUE_RELEVANT_STATUSES', () => {
  it('is exactly on_duty, borrowed, issued_assignment_order', () => {
    expect([...OVERDUE_RELEVANT_STATUSES].sort()).toEqual(['borrowed', 'issued_assignment_order', 'on_duty'])
  })
})

describe('loadMainOfficeId', () => {
  const clientFor = (result: { data: { id: string } | null; error: { message: string } | null }) => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve(result) }) }) }),
  })
  it('returns the id, or null when unset', async () => {
    expect(await loadMainOfficeId(clientFor({ data: { id: 'HQ' }, error: null }))).toBe('HQ')
    expect(await loadMainOfficeId(clientFor({ data: null, error: null }))).toBeNull()
  })
  it('throws on a read error rather than silently counting no SAs', async () => {
    await expect(loadMainOfficeId(clientFor({ data: null, error: { message: 'boom' } }))).rejects.toThrow('main office lookup failed')
  })
})
