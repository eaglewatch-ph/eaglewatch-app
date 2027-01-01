import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchSinglePostReconData, submittedAtBounds } from '../single-post-recon-query'

type Row = Record<string, unknown>

// In-memory stand-in for the two single-post views: applies eq / gte / lte / lt / order / range exactly (ISO strings compare
// chronologically) so the coarse submitted_at bound and the paging are judged against real rows, and records the filters. Like
// PostgREST it returns at most 1,000 rows per response. `lose` drops one request, as a network failure does.
type Filter = { table: string; fn: string; col: string; val: unknown }
type Request = { table: string; offset: number; filters: Filter[] }

function fakeAdmin(tables: Record<string, Row[]>, opts: { lose?: (r: Request) => boolean } = {}) {
  const filters: Filter[] = []
  const client = {
    from: (table: string) => {
      const preds: Array<(r: Row) => boolean> = []
      const own: Filter[] = []
      const orders: string[] = []
      let window: [number, number] = [0, Number.MAX_SAFE_INTEGER]
      const add = (fn: string, col: string, val: unknown, pred: (r: Row) => boolean) => {
        const f = { table, fn, col, val }
        filters.push(f)
        own.push(f)
        preds.push(pred)
        return b
      }
      const answer = () => {
        if (opts.lose?.({ table, offset: window[0], filters: own })) {
          return { data: null, error: { message: 'TypeError: fetch failed' }, status: 0 }
        }
        const matched = (tables[table] ?? []).filter((r) => preds.every((p) => p(r)))
        matched.sort((x, y) => {
          for (const col of orders) {
            const c = String(x[col]).localeCompare(String(y[col]))
            if (c !== 0) return c
          }
          return 0
        })
        const to = Math.min(window[1] + 1, window[0] + 1000)
        return { data: matched.slice(window[0], to), error: null, status: 200 }
      }
      const b = {
        select: () => b,
        eq: (col: string, val: unknown) => add('eq', col, val, (r) => r[col] === val),
        gte: (col: string, val: string) => add('gte', col, val, (r) => String(r[col]) >= val),
        lte: (col: string, val: string) => add('lte', col, val, (r) => String(r[col]) <= val),
        lt: (col: string, val: string) => add('lt', col, val, (r) => String(r[col]) < val),
        order: (col: string) => { orders.push(col); return b },
        range: (from: number, to: number) => { window = [from, to]; return b },
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(answer()).then(res, rej),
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

describe('fetchSinglePostReconData — every site, past the 1,000-row response cap', () => {
  const FROM = '2026-10-01', TO = '2026-10-05'
  const day = (i: number) => `2026-10-0${1 + (i % 5)}`
  // Ids are zero-padded and handed out across the days, so work_date order differs from id order.
  const dtrRows = Array.from({ length: 2500 }, (_, i) => dtr(`d${String(i).padStart(4, '0')}`, day(i)))
  const soundoffRows = [
    // one PHT day alone holds more than a page
    ...Array.from({ length: 1200 }, (_, i) =>
      so(`busy-${String(i).padStart(4, '0')}`, '2026-10-02', 'start', `2026-10-02T00:${String(i % 60).padStart(2, '0')}:00.000Z`)),
    // and the other days spread out
    ...Array.from({ length: 500 }, (_, i) => so(`s-${String(i).padStart(4, '0')}`, day(i), 'start', `${day(i)}T03:00:00.000Z`)),
    // the PHT-midnight edges: the last instant of one day and the first of the next, and both sides of the midnight after `to`
    so('edge-first', '2026-10-01', 'start', '2026-09-30T16:00:00.000Z'),
    so('edge-last-ms', '2026-10-01', 'start', '2026-10-01T15:59:59.999Z'),
    so('edge-next', '2026-10-02', 'start', '2026-10-01T16:00:00.000Z'),
    so('edge-before-tail', '2026-10-05', 'end', '2026-10-05T15:59:59.999Z'),
    so('edge-tail', '2026-10-05', 'end', '2026-10-05T16:00:00.000Z'),
    // Ends filed weeks later: both sides of the first 30-day edge (2026-11-05 00:00 PHT), and one in the open last window
    so('late-before-edge', '2026-10-05', 'end', '2026-11-04T15:59:59.999Z'),
    so('late-on-edge', '2026-10-05', 'end', '2026-11-04T16:00:00.000Z'),
    so('late-open', '2026-10-05', 'end', '2026-12-20T03:00:00.000Z'),
  ]
  const tables = { v_single_post_dtr: dtrRows, v_single_post_soundoffs: soundoffRows }
  // "Today" decides how many late windows there are.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-20T04:00:00.000Z') }) })
  afterEach(() => { vi.useRealTimers() })
  const ids = (rows: unknown[]) => rows.map((r) => String((r as Row).id)).sort()

  // Catches: the overview and the Manhour home counting flags from only the first 1,000 time records / sound-offs.
  it('returns every time record and every sound-off exactly once', async () => {
    const res = await fetchSinglePostReconData(fakeAdmin(tables).admin, FROM, TO)
    expect({ dtr: res.dtrRows.length, soundoffs: res.soundoffRows.length })
      .toEqual({ dtr: dtrRows.length, soundoffs: soundoffRows.length })
    expect(ids(res.dtrRows)).toEqual(ids(dtrRows))
    expect(ids(res.soundoffRows)).toEqual(ids(soundoffRows))
  })

  // Catches: a dropped request turning into "no backing sound-off" flags (or missing flags) computed from a short read.
  it('throws when the second page of time records is lost', async () => {
    const { admin } = fakeAdmin(tables, { lose: (r) => r.table === 'v_single_post_dtr' && r.offset === 1000 })
    await expect(fetchSinglePostReconData(admin, FROM, TO)).rejects.toThrow(/^single-post dtr: /)
  })

  it('throws when the sound-offs of a later day are lost', async () => {
    const fourthDay = '2026-10-03T16:00:00.000Z' // 2026-10-04 00:00 PHT
    const { admin } = fakeAdmin(tables, {
      lose: (r) => r.table === 'v_single_post_soundoffs' && r.filters.some((f) => f.fn === 'gte' && f.val === fourthDay),
    })
    await expect(fetchSinglePostReconData(admin, FROM, TO)).rejects.toThrow(/^single-post soundoffs: /)
  })
})
