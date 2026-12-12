// The saved time entries shown in each "Guards on two reports" row: one batched read, grouped per (guard, day).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ calls: [] as Array<{ table: string; filters: Array<[string, unknown]> }>, rows: [] as unknown[], error: null as unknown, rowsFor: null as null | ((filters: Array<[string, unknown]>) => unknown[]) }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const call = { table, filters: [] as Array<[string, unknown]> }
      h.calls.push(call)
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.in = (col: string, v: unknown) => { call.filters.push([col, v]); return q }
      q.order = () => q
      q.range = async () => ({ data: h.error ? null : h.rowsFor ? h.rowsFor(call.filters) : h.rows, error: h.error, status: 200 })
      return q
    },
  }),
}))

import { groupClashDayEntries, loadClashDayEntries, type ClashDayEntryRow } from '../claim-clashes'

const row = (over: Partial<ClashDayEntryRow>): ClashDayEntryRow => ({
  id: 'e1', guard_id: 'g1', work_date: '2026-12-01', time_in: '2026-12-01T00:00:00Z', time_out: '2026-12-01T10:00:00Z', status: 'present',
  manually_edited_at: null, detachments: { name: 'Site A' }, ...over,
})
const c1 = { id: 'c1', guardId: 'g1', workDate: '2026-12-01' }
const c2 = { id: 'c2', guardId: 'g2', workDate: '2026-12-02' }

beforeEach(() => { h.calls = []; h.rows = []; h.error = null; h.rowsFor = null })

describe('claim clash day entries', () => {
  // FAILS IF the box of one row shows another guard's, or the same guard's other day's, time (the read is guards x dates, a superset).
  it('keeps only the exact guard + day of each row, all sites, hand edits flagged', () => {
    const rows = [
      row({ id: 'a', detachments: { name: 'Site A' } }),
      row({ id: 'b', detachments: [{ name: 'Site C' }], manually_edited_at: '2026-12-02T01:00:00Z' }),
      row({ id: 'other-guard', guard_id: 'g2', work_date: '2026-12-01' }),
      row({ id: 'other-day', guard_id: 'g1', work_date: '2026-12-02' }),
      row({ id: 'mine2', guard_id: 'g2', work_date: '2026-12-02', detachments: null }),
    ]
    const out = groupClashDayEntries([c1, c2], rows)
    expect(out.c1.map(e => e.id)).toEqual(['a', 'b'])
    expect(out.c1.map(e => [e.siteName, e.handEdited])).toEqual([['Site A', false], ['Site C', true]])
    expect(out.c2.map(e => [e.id, e.siteName])).toEqual([['mine2', null]])
  })

  // FAILS IF a guard-day with no saved entry is missing from the result (the box would not know to say "none") or the page does one read per row.
  it('reads once for all rows and gives a row without entries an empty list', async () => {
    h.rows = [row({ id: 'a' })]
    const res = await loadClashDayEntries([c1, c2, { id: 'c3', guardId: 'g1', workDate: '2026-12-01' }])
    expect(res.failed).toBe(false)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].table).toBe('dtr_entries')
    expect(h.calls[0].filters).toEqual([['guard_id', ['g1', 'g2']], ['work_date', ['2026-12-01', '2026-12-02']]])
    expect(res.entries.c1.map(e => e.id)).toEqual(['a'])
    expect(res.entries.c2).toEqual([])
    expect(res.entries.c3.map(e => e.id)).toEqual(['a'])
  })

  // FAILS IF one request carries every distinct date (an oversized URL fails the read and every row shows the error), or a pair covered by two batches lists its entry twice.
  it('bounds both filter lists per request and still merges every guard-day once', async () => {
    const dates = Array.from({ length: 60 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
    const clashes = [
      ...dates.map((d, i) => ({ id: `a${i}`, guardId: 'g1', workDate: d })),
      ...dates.slice(0, 40).map((d, i) => ({ id: `b${i}`, guardId: 'g2', workDate: d })),
    ]
    // Mimic PostgREST: every row of the guards x dates the request asks for.
    h.rowsFor = filters => {
      const guards = filters.find(f => f[0] === 'guard_id')![1] as string[]
      const days = filters.find(f => f[0] === 'work_date')![1] as string[]
      return clashes.filter(c => guards.includes(c.guardId) && days.includes(c.workDate)).map(c => row({ id: `e-${c.id}`, guard_id: c.guardId, work_date: c.workDate }))
    }
    const res = await loadClashDayEntries(clashes)
    expect(res.failed).toBe(false)
    expect(h.calls.length).toBeGreaterThan(1)
    for (const call of h.calls) for (const [, list] of call.filters) expect((list as string[]).length).toBeLessThanOrEqual(50)
    for (const c of clashes) expect(res.entries[c.id].map(e => e.id)).toEqual([`e-${c.id}`])
  })

  // FAILS IF the guard ids of a request come from the full clash list instead of the batch's own pairs (51+ guards then overflow the 50-id bound).
  it('bounds the guard list too when more than 50 distinct guards share one date', async () => {
    const clashes = Array.from({ length: 51 }, (_, i) => ({ id: `k${i}`, guardId: `guard-${i}`, workDate: '2026-12-01' }))
    h.rowsFor = filters => {
      const guards = filters.find(f => f[0] === 'guard_id')![1] as string[]
      return clashes.filter(c => guards.includes(c.guardId)).map(c => row({ id: `e-${c.id}`, guard_id: c.guardId, work_date: c.workDate }))
    }
    const res = await loadClashDayEntries(clashes)
    expect(res.failed).toBe(false)
    expect(h.calls.length).toBe(2)
    for (const call of h.calls) for (const [, list] of call.filters) expect((list as string[]).length).toBeLessThanOrEqual(50)
    for (const c of clashes) expect(res.entries[c.id].map(e => e.id)).toEqual([`e-${c.id}`])
  })

  // FAILS IF a failed read crashes the page instead of showing the box's error.
  it('a failed read returns failed, never throws', async () => {
    h.error = { message: 'boom', code: 'XX000' }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await loadClashDayEntries([c1])
    expect(res).toEqual({ entries: {}, failed: true })
  })
})
