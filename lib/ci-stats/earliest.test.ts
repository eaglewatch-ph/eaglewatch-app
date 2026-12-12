import { describe, it, expect, vi, afterEach } from 'vitest'
import { loadCiEarliestDate } from './earliest'

type Op = [string, ...unknown[]]
function fakeDb(byCol: Record<string, { data: Record<string, string>[] | null; error: { message: string } | null }>) {
  const calls: Op[][] = []
  const client = {
    from: (table: string) => {
      const ops: Op[] = [['from', table]]
      calls.push(ops)
      let col = ''
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'is', 'not', 'eq', 'order', 'limit']) b[m] = (...a: unknown[]) => { ops.push([m, ...a]); if (m === 'select') col = String(a[0]).split(',')[0]; return b }
      b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(byCol[col] ?? { data: [], error: null }).then(res, rej)
      return b
    },
  }
  return { client, calls }
}
const has = (ops: Op[], ...want: unknown[]) => ops.some((o) => JSON.stringify(o) === JSON.stringify(want))

afterEach(() => { vi.restoreAllMocks() })

describe('loadCiEarliestDate', () => {
  it('is the earlier of the incident date and the filing date, as a PHT date', async () => {
    const { client, calls } = fakeDb({
      incident_date: { data: [{ incident_date: '2026-03-10T02:00:00Z' }], error: null },
      created_at: { data: [{ created_at: '2026-05-05T02:00:00Z' }], error: null },
    })
    expect(await loadCiEarliestDate(client, '2026-11-06')).toBe('2026-03-10')
    // Both dates a basis can use are read, live rows only, oldest first.
    expect(calls).toHaveLength(2)
    for (const ops of calls) {
      expect(has(ops, 'from', 'sa_critical_incidents')).toBe(true)
      expect(has(ops, 'is', 'deleted_at', null)).toBe(true)
      expect(has(ops, 'limit', 1)).toBe(true)
    }
    expect(calls.some((o) => has(o, 'order', 'incident_date', { ascending: true }))).toBe(true)
    expect(calls.some((o) => has(o, 'order', 'created_at', { ascending: true }))).toBe(true)
  })

  it('the filing date wins when it is the earlier one', async () => {
    const { client } = fakeDb({
      incident_date: { data: [{ incident_date: '2026-06-01T00:00:00Z' }], error: null },
      created_at: { data: [{ created_at: '2026-05-05T02:00:00Z' }], error: null },
    })
    expect(await loadCiEarliestDate(client, '2026-11-06')).toBe('2026-05-05')
  })

  it("with a client, both reads are limited to that client's detachments, not every visible incident", async () => {
    const { client, calls } = fakeDb({
      incident_date: { data: [{ incident_date: '2026-03-10T02:00:00Z' }], error: null },
      created_at: { data: [{ created_at: '2026-05-05T02:00:00Z' }], error: null },
    })
    expect(await loadCiEarliestDate(client, '2026-11-06', 'client-1')).toBe('2026-03-10')
    expect(calls).toHaveLength(2)
    // The same predicate ci_stats_base applies: the incident's detachment belongs to the client.
    for (const ops of calls) {
      expect(ops.some((o) => o[0] === 'select' && String(o[1]).includes('detachments!detachment_id!inner(client_id)'))).toBe(true)
      expect(has(ops, 'eq', 'detachments.client_id', 'client-1')).toBe(true)
    }
  })

  it('without a client no client filter is applied (every visible incident)', async () => {
    const { client, calls } = fakeDb({})
    await loadCiEarliestDate(client, '2026-11-06')
    for (const ops of calls) expect(ops.some((o) => o[0] === 'eq' || String(o[1]).includes('detachments'))).toBe(false)
  })

  it('is null when no incident is visible', async () => {
    const { client } = fakeDb({})
    expect(await loadCiEarliestDate(client, '2026-11-06')).toBeNull()
  })

  it('a failed read gives null (no All chip), never a throw', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = fakeDb({ created_at: { data: null, error: { message: 'boom' } } })
    expect(await loadCiEarliestDate(client, '2026-11-06')).toBeNull()
  })
})
