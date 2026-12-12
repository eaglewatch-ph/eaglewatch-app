import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchSinglePostReconData, submittedAtBounds } from '../single-post-recon-query'

type Row = Record<string, unknown>

// In-memory stand-in for the two single-post views: applies eq / gte / lte exactly (ISO strings compare chronologically) so the coarse
// submitted_at bound is judged against real rows, and records the filters.
function fakeAdmin(tables: Record<string, Row[]>) {
  const filters: Array<{ table: string; fn: string; col: string; val: unknown }> = []
  const client = {
    from: (table: string) => {
      const preds: Array<(r: Row) => boolean> = []
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (col: string, val: unknown) => { filters.push({ table, fn: 'eq', col, val }); preds.push((r) => r[col] === val); return b },
        gte: (col: string, val: string) => { filters.push({ table, fn: 'gte', col, val }); preds.push((r) => String(r[col]) >= val); return b },
        lte: (col: string, val: string) => { filters.push({ table, fn: 'lte', col, val }); preds.push((r) => String(r[col]) <= val); return b },
        then: (res: (v: unknown) => unknown) =>
          Promise.resolve({ data: (tables[table] ?? []).filter((r) => preds.every((p) => p(r))), error: null }).then(res),
      }
      return b
    },
  }
  return { admin: client as unknown as SupabaseClient, filters }
}

const so = (id: string, wd: string, type: string, submitted_at: string): Row => ({ id, detachment_id: 'closed', work_date: wd, type, submitted_at })
const dtr = (id: string, wd: string): Row => ({ id, detachment_id: 'closed', work_date: wd })

describe('submittedAtBounds', () => {
  it('is PHT midnight one day before `from`, with no upper bound', () => {
    expect(submittedAtBounds('2026-10-10')).toEqual({
      gteUtc: '2026-10-08T16:00:00.000Z', // 2026-10-09 00:00 PHT
    })
  })
})

describe('fetchSinglePostReconData — a closed single-post store', () => {
  // Served 2026-10-01 .. 2026-10-05 (end_date). Range asked: the whole of it.
  const FROM = '2026-10-01', TO = '2026-10-05'
  const rows = {
    v_single_post_dtr: [dtr('d1', '2026-10-01'), dtr('d5', '2026-10-05'), dtr('d6', '2026-10-06')],
    v_single_post_soundoffs: [
      so('s-start-1', '2026-10-01', 'start', '2026-10-01T00:30:00.000Z'),
      // NS Start at 18:00 PHT on the last day; its End lands 06:05 PHT the NEXT day yet belongs to the Start's day (the margin case)
      so('s-ns-start', '2026-10-05', 'start', '2026-10-05T10:00:00.000Z'),
      so('s-ns-end', '2026-10-05', 'end', '2026-10-05T22:05:00.000Z'),
      // A Start filed at 01:30 PHT after midnight for the previous evening: work_date is the day BEFORE its submitted_at date
      so('s-early', '2026-10-01', 'start', '2026-09-30T17:30:00.000Z'),
      // outside the range by work_date, and well outside the bound
      so('s-after', '2026-10-06', 'start', '2026-10-06T02:00:00.000Z'),
      so('s-far', '2026-09-20', 'start', '2026-09-20T02:00:00.000Z'),
    ],
  }

  it('returns the rows of its served range, including an NS End that lands the morning after the last day', async () => {
    const { admin } = fakeAdmin(rows)
    const res = await fetchSinglePostReconData(admin, FROM, TO, 'closed')
    expect(res.dtrRows.map((r) => (r as unknown as Row).id)).toEqual(['d1', 'd5'])
    expect(res.soundoffRows.map((r) => (r as unknown as Row).id).sort()).toEqual(['s-early', 's-ns-end', 's-ns-start', 's-start-1'])
  })

  it('bounds the sound-off view below by submitted_at (the index) and leaves the DTR view on work_date only', async () => {
    const { admin, filters } = fakeAdmin(rows)
    await fetchSinglePostReconData(admin, FROM, TO)
    const b = submittedAtBounds(FROM)
    const soF = filters.filter((f) => f.table === 'v_single_post_soundoffs')
    expect(soF).toContainEqual({ table: 'v_single_post_soundoffs', fn: 'gte', col: 'submitted_at', val: b.gteUtc })
    expect(soF.filter((f) => f.col === 'submitted_at' && f.fn === 'lte')).toEqual([])
    expect(filters.filter((f) => f.table === 'v_single_post_dtr' && f.col === 'submitted_at')).toEqual([])
  })

  it('the lower bound never cuts a legitimate row: an End filed a week after its in-range Start still comes back', async () => {
    const lateEnd = so('s-late-end', '2026-10-05', 'end', '2026-10-12T14:00:00.000Z') // 22:00 PHT on 10-12, a week after `to`
    const { admin } = fakeAdmin({ ...rows, v_single_post_soundoffs: [lateEnd] })
    expect((await fetchSinglePostReconData(admin, FROM, TO)).soundoffRows).toHaveLength(1)
  })
})
