import { describe, it, expect, vi, afterEach } from 'vitest'
import { loadUirEarliestDate } from './earliest'

type Op = [string, ...unknown[]]
type Reply = { data: Record<string, string>[] | null; error: { message: string } | null }
function fakeDb(reply: (ops: Op[], col: string) => Reply) {
  const calls: Op[][] = []
  const client = {
    from: (table: string) => {
      const ops: Op[] = [['from', table]]
      calls.push(ops)
      let col = ''
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'is', 'not', 'in', 'order', 'limit']) b[m] = (...a: unknown[]) => { ops.push([m, ...a]); if (m === 'select') col = String(a[0]); return b }
      b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(reply(ops, col)).then(res, rej)
      return b
    },
  }
  return { client, calls }
}
const has = (ops: Op[], ...want: unknown[]) => ops.some((o) => JSON.stringify(o) === JSON.stringify(want))
const ids = (n: number, p: string) => Array.from({ length: n }, (_, i) => `${p}${i}`)
const ok = (col: string, v: string): Reply => ({ data: [{ [col]: v }], error: null })

afterEach(() => { vi.restoreAllMocks() })

describe('loadUirEarliestDate', () => {
  it('an admin (unscoped) reads both dates of live UIRs with no id filter', async () => {
    const { client, calls } = fakeDb((_o, col) => (col === 'incident_date' ? ok(col, '2026-04-01T00:00:00Z') : ok(col, '2026-04-29T01:00:00Z')))
    expect(await loadUirEarliestDate(client, { storeIds: null, detachmentIds: null }, '2026-11-06')).toBe('2026-04-01')
    expect(calls).toHaveLength(2)
    for (const ops of calls) {
      expect(has(ops, 'from', 'guard_uirs')).toBe(true)
      expect(has(ops, 'is', 'deleted_at', null)).toBe(true)
      expect(ops.some((o) => o[0] === 'in')).toBe(false)
    }
  })

  it('an SA is limited to their stores and detachments, in chunks of at most 50 ids', async () => {
    const { client, calls } = fakeDb((_o, col) => ok(col, '2026-05-05T00:00:00Z'))
    await loadUirEarliestDate(client, { storeIds: ids(120, 's'), detachmentIds: ids(3, 'd') }, '2026-11-06')
    // 3 store chunks + 1 detachment chunk, two columns each.
    expect(calls).toHaveLength(8)
    const inOps = calls.map((c) => c.find((o) => o[0] === 'in') as [string, string, string[]])
    expect(inOps.every(Boolean)).toBe(true)
    expect(Math.max(...inOps.map((o) => o[2].length))).toBeLessThanOrEqual(50)
    expect(inOps.filter((o) => o[1] === 'store_id').flatMap((o) => o[2])).toHaveLength(240) // 120 ids x 2 columns
    expect(inOps.filter((o) => o[1] === 'detachment_id').flatMap((o) => o[2])).toHaveLength(6)
  })

  it('takes the minimum across chunks, so the earliest UIR in any chunk wins', async () => {
    const { client } = fakeDb((ops, col) => {
      const inOp = ops.find((o) => o[0] === 'in') as [string, string, string[]]
      return ok(col, inOp[2].includes('s60') ? '2026-02-02T00:00:00Z' : '2026-06-06T00:00:00Z')
    })
    expect(await loadUirEarliestDate(client, { storeIds: ids(120, 's'), detachmentIds: [] }, '2026-11-06')).toBe('2026-02-02')
  })

  it('an SA with no stores or detachments sees nothing: no read, no chip', async () => {
    const { client, calls } = fakeDb(() => ok('x', '2026-01-01T00:00:00Z'))
    expect(await loadUirEarliestDate(client, { storeIds: [], detachmentIds: [] }, '2026-11-06')).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('a failed read gives null (no All chip), never a throw', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = fakeDb(() => ({ data: null, error: { message: 'boom' } }))
    expect(await loadUirEarliestDate(client, { storeIds: null, detachmentIds: null }, '2026-11-06')).toBeNull()
  })
})
