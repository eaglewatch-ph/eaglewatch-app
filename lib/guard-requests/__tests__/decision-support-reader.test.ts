import { describe, it, expect, vi, beforeEach } from 'vitest'

// Minimal PostgREST stand-in. Honours .eq / .lte / .order / .limit, resolves the
// `detachments!detachment_id…(name, reliever_ratio)` embed from the detachments table,
// and records every call so a test can prove which reads were (not) issued.
type Row = Record<string, unknown>
type Call = { table: string; select: string; eq: Array<[string, unknown]>; lte: Array<[string, unknown]> }

let tables: { demand_snapshots: Row[]; detachments: Row[] }
let calls: Call[]
let failTable: string | null

function fakeDb() {
  return {
    from(table: 'demand_snapshots' | 'detachments') {
      const call: Call = { table, select: '', eq: [], lte: [] }
      calls.push(call)
      let order: { col: string; asc: boolean } | null = null
      const run = () => {
        let rows = [...tables[table]]
        for (const [c, v] of call.eq) rows = rows.filter((r) => r[c] === v)
        for (const [c, v] of call.lte) rows = rows.filter((r) => (r[c] as string) <= (v as string))
        if (order) {
          const o = order
          rows.sort((a, b) => (a[o.col] === b[o.col] ? 0 : (a[o.col] as string) < (b[o.col] as string) ? -1 : 1) * (o.asc ? 1 : -1))
        }
        const first = rows[0]
        if (!first) return null
        if (table === 'demand_snapshots' && call.select.includes('detachments!detachment_id')) {
          const d = tables.detachments.find((x) => x.id === first.detachment_id)
          return { ...first, detachments: d ? { name: d.name, reliever_ratio: d.reliever_ratio } : null }
        }
        return first
      }
      const q = {
        select(s: string) { call.select = s; return q },
        eq(c: string, v: unknown) { call.eq.push([c, v]); return q },
        lte(c: string, v: unknown) { call.lte.push([c, v]); return q },
        order(col: string, o?: { ascending?: boolean }) { order = { col, asc: o?.ascending !== false }; return q },
        limit() { return q },
        maybeSingle: () =>
          Promise.resolve(table === failTable ? { data: null, error: { message: 'boom' } } : { data: run(), error: null }),
      }
      return q
    },
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeDb() }))

import { getDetachmentSnapshot } from '../decision-support'

const DATE = '2026-10-12'
const det = (id: string, over: Row = {}): Row => ({
  id, name: `Det ${id}`, parent_detachment_id: null, status: 'operational', end_date: null, reliever_ratio: '4:1', ...over,
})

// Typed factory for a demand_snapshots row. Defaults: an UNSTAMPED legacy row with zero figures.
type SnapRow = {
  detachment_id: string; snapshot_date: string
  on_duty_count: number; regular_ds_count: number; regular_ns_count: number
  augment_ds_count: number; augment_ns_count: number; gd_dow_reductions: number
  pool_detachment_id: string | null
  pool_on_duty: number | null; pool_incoming: number | null
  pool_reg_ds: number | null; pool_reg_ns: number | null; pool_aug_ds: number | null; pool_aug_ns: number | null
  pool_week_peak_ds: number | null; pool_week_peak_ns: number | null; pool_week_red: number | null; pool_today_red: number | null
  pool_k: number | string | null; pool_reliever_demand_frac: number | string | null; pool_member_count: number | null
}
const snap = (detachment_id: string, snapshot_date: string, over: Partial<SnapRow> = {}): SnapRow => ({
  detachment_id, snapshot_date,
  on_duty_count: 0, regular_ds_count: 0, regular_ns_count: 0, augment_ds_count: 0, augment_ns_count: 0, gd_dow_reductions: 0,
  pool_detachment_id: null,
  pool_on_duty: null, pool_incoming: null, pool_reg_ds: null, pool_reg_ns: null, pool_aug_ds: null, pool_aug_ns: null,
  pool_week_peak_ds: null, pool_week_peak_ns: null, pool_week_red: null, pool_today_red: null,
  pool_k: null, pool_reliever_demand_frac: null, pool_member_count: null,
  ...over,
})
// A stamped MAIN row for M with 2 members: 12 on duty, needs 8 today, weekly peak 8, 4 weekly reductions at 4:1.
const stampedMain = (date: string, over: Partial<SnapRow> = {}): SnapRow =>
  snap('M', date, {
    pool_detachment_id: 'M', pool_on_duty: 12, pool_incoming: 0, pool_reg_ds: 8, pool_reg_ns: 0, pool_aug_ds: 0, pool_aug_ns: 0,
    pool_week_peak_ds: 8, pool_week_peak_ns: 0, pool_week_red: 4, pool_today_red: 0, pool_k: '4', pool_member_count: 2, ...over,
  })
const stampedSub = (id: string, date: string): SnapRow => snap(id, date, { pool_detachment_id: 'M', pool_member_count: 2 })

const figureReads = () => calls.filter((c) => c.table === 'demand_snapshots' && c.select.includes('on_duty_count'))

beforeEach(() => {
  calls = []
  failTable = null
  tables = { demand_snapshots: [], detachments: [det('M'), det('S', { parent_detachment_id: 'M' }), det('E', { parent_detachment_id: 'M' })] }
})

describe('getDetachmentSnapshot — pooled reader', () => {
  it('1. a stamped sub reads its main’s row on the same date', async () => {
    tables.demand_snapshots = [
      stampedSub('S', '2026-10-12'), stampedMain('2026-10-12'),
      // another date of the main must NOT be picked: membership is that date's
      stampedMain('2026-10-11', { pool_on_duty: 99 }),
    ]
    const s = await getDetachmentSnapshot('S', DATE, null)
    expect(s).toMatchObject({ kind: 'own', onDutyCount: 12, neededToday: 8, cushion: 4, relieversNeeded: 1, poolLabel: 'Pooled: Det M + 1 sub' })
  })

  it('2. a sub unlinked AFTER that snapshot still resolves to the main for that date', async () => {
    // S is no longer a sub today (parent null), yet its 10-10 row is stamped to M and M has a 10-10 row and a newer 10-12 row.
    tables.detachments = [det('M'), det('S', { parent_detachment_id: null })]
    tables.demand_snapshots = [stampedSub('S', '2026-10-10'), stampedMain('2026-10-10'), stampedMain('2026-10-12', { pool_on_duty: 99 })]
    const s = await getDetachmentSnapshot('S', DATE, null)
    expect(s).toMatchObject({ kind: 'own', onDutyCount: 12 })
    const mainRead = figureReads()[0]
    expect(mainRead.eq).toContainEqual(['detachment_id', 'M'])
    expect(mainRead.eq).toContainEqual(['snapshot_date', '2026-10-10'])
  })

  it('3. an empty sub with no row, admin viewer → the main’s figures labelled (current link)', async () => {
    tables.demand_snapshots = [stampedMain('2026-10-11')]
    const s = await getDetachmentSnapshot('E', DATE, null)
    expect(s).toMatchObject({ kind: 'own', onDutyCount: 12, poolLabel: 'Pooled: Det M + 1 sub (current link)' })
  })

  it('4. an empty sub with no row, sub-only viewer → pooled with the main’s name', async () => {
    tables.demand_snapshots = [stampedMain('2026-10-11')]
    const s = await getDetachmentSnapshot('E', DATE, new Set(['E']))
    expect(s).toEqual({ kind: 'pooled', mainName: 'Det M' })
    expect(figureReads()).toHaveLength(0)
  })

  it('5. stamped to a main whose same-date row is missing → unavailable (never zeros)', async () => {
    tables.demand_snapshots = [stampedSub('S', '2026-10-10'), stampedMain('2026-10-09')]
    expect(await getDetachmentSnapshot('S', DATE, null)).toEqual({ kind: 'unavailable' })
  })

  it('6. no row and no parent → unavailable', async () => {
    tables.detachments = [det('M'), det('E', { parent_detachment_id: null })]
    tables.demand_snapshots = [stampedMain('2026-10-11')]
    expect(await getDetachmentSnapshot('E', DATE, null)).toEqual({ kind: 'unavailable' })
  })

  it('6b. no row and a TERMINATED parent → unavailable', async () => {
    tables.detachments = [det('M', { status: 'terminated' }), det('E', { parent_detachment_id: 'M' })]
    tables.demand_snapshots = [stampedMain('2026-10-11')]
    expect(await getDetachmentSnapshot('E', DATE, null)).toEqual({ kind: 'unavailable' })
  })

  it('7. a legacy row (written before the pool columns) reads the legacy atom, no label', async () => {
    tables.demand_snapshots = [snap('M', '2026-10-12', {
      on_duty_count: 9, regular_ds_count: 8, regular_ns_count: 0, gd_dow_reductions: 2,
    })]
    const s = await getDetachmentSnapshot('M', DATE, new Set(['M']))
    // legacy atom: weekPeak = regular counts, week reductions = gd_dow_reductions, K from the detachment ratio (4:1)
    expect(s).toMatchObject({ kind: 'own', poolLabel: null, onDutyCount: 9, neededToday: 8, cushion: 1, relieversNeeded: 1, workRestRatio: 4 })
    for (const v of Object.values(s)) expect(Number.isNaN(v)).toBe(false)
  })

  it('7b. an unlinked detachment’s own stamped row is its own pool of one (no label)', async () => {
    tables.detachments = [det('M')]
    tables.demand_snapshots = [stampedMain('2026-10-12', { pool_member_count: 1 })]
    expect(await getDetachmentSnapshot('M', DATE, new Set(['M']))).toMatchObject({ kind: 'own', poolLabel: null, onDutyCount: 12 })
  })

  it('8. a supervisor without the main → pooled, and NO figure query is issued', async () => {
    tables.demand_snapshots = [stampedSub('S', '2026-10-12'), stampedMain('2026-10-12')]
    const s = await getDetachmentSnapshot('S', DATE, new Set(['S']))
    expect(s).toEqual({ kind: 'pooled', mainName: 'Det M' })
    expect(figureReads()).toHaveLength(0)
    // the main's demand_snapshots row was never touched at all
    expect(calls.filter((c) => c.table === 'demand_snapshots').every((c) => c.eq.some(([col, v]) => col === 'detachment_id' && v === 'S'))).toBe(true)
  })

  it('8b. a supervisor who DOES hold the main sees the sub’s pool figures', async () => {
    tables.demand_snapshots = [stampedSub('S', '2026-10-12'), stampedMain('2026-10-12')]
    expect(await getDetachmentSnapshot('S', DATE, new Set(['S', 'M']))).toMatchObject({ kind: 'own', onDutyCount: 12 })
  })

  it('a read error throws instead of rendering as an empty snapshot', async () => {
    failTable = 'demand_snapshots'
    await expect(getDetachmentSnapshot('M', DATE, null)).rejects.toThrow(/boom/)
  })
})
