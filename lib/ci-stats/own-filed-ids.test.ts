import { describe, it, expect, vi, afterEach } from 'vitest'
import { loadOwnFiledIds } from './own-filed-ids'

type Op = [string, ...unknown[]]
function fakeDb(pages: Array<{ data: { id: string }[] | null; error: { message: string } | null }>) {
  const calls: Op[][] = []
  let page = 0
  const client = {
    from: (table: string) => {
      const ops: Op[] = [['from', table]]
      calls.push(ops)
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'order', 'range']) b[m] = (...a: unknown[]) => { ops.push([m, ...a]); return b }
      b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(pages[page++] ?? { data: [], error: null }).then(res, rej)
      return b
    },
  }
  return { client, calls }
}
const has = (ops: Op[], ...want: unknown[]) => ops.some((o) => JSON.stringify(o) === JSON.stringify(want))

afterEach(() => { vi.restoreAllMocks() })

describe('loadOwnFiledIds', () => {
  it('an SA (non-admin) gets every live incident they filed, paged past the 1000-row ceiling', async () => {
    const first = Array.from({ length: 1000 }, (_, i) => ({ id: `c${i}` }))
    const { client, calls } = fakeDb([{ data: first, error: null }, { data: [{ id: 'c1000' }], error: null }])
    const ids = await loadOwnFiledIds(client, { isAdmin: false, isSa: true, userId: 'u1' })
    expect(ids).toHaveLength(1001)
    expect(ids.at(-1)).toBe('c1000')
    expect(has(calls[0], 'from', 'sa_critical_incidents')).toBe(true)
    expect(has(calls[0], 'eq', 'submitted_by', 'u1')).toBe(true)
    expect(has(calls[0], 'is', 'deleted_at', null)).toBe(true)
  })

  it('admins and non-SA viewers need no list — no read at all', async () => {
    const { client, calls } = fakeDb([])
    expect(await loadOwnFiledIds(client, { isAdmin: true, isSa: true, userId: 'u1' })).toEqual([])
    expect(await loadOwnFiledIds(client, { isAdmin: false, isSa: false, userId: 'u1' })).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('a read error fails CLOSED ([] → no Take button) and logs [ci-stats]', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = fakeDb([{ data: null, error: { message: 'boom' } }])
    expect(await loadOwnFiledIds(client, { isAdmin: false, isSa: true, userId: 'u1' })).toEqual([])
    expect(err).toHaveBeenCalledWith('[ci-stats] own-filed incident ids read failed', { error: expect.objectContaining({ message: 'boom' }) })
  })
})
