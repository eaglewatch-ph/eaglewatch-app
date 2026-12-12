import { describe, expect, it, vi } from 'vitest'

// The loader reads through the service-role client (server-only calculation); the test swaps in an in-memory one.
const holder = vi.hoisted(() => ({ client: null as unknown, created: 0 }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { holder.created++; return holder.client } }))

import { loadSoundoffAnchorRows as load } from './load-soundoff-anchor-rows'
import { groupSoundoffsByGuardDate, type DmcSoundoffLike } from './soundoffs-by-guard-date'

type Row = DmcSoundoffLike & { deleted_at?: string | null }

// Production calls loadSoundoffAnchorRows(guardIds, window) with the admin client; route the fake through the mock.
async function loadSoundoffAnchorRows(client: unknown, guardIds: string[], window: { fromTs: string; toTs: string }) {
  holder.client = client
  return load(guardIds, window)
}
type Call = { cols: string; guardIds: string[]; types: string[]; filters: string[]; bounds: string[]; limit: number | null }

// In-memory guard_soundoffs: applies the filters the loader sends and records every query.
function fakeSupabase(store: Row[], failOn?: (c: Call) => boolean) {
  const calls: Call[] = []
  const client = {
    from(table: string) {
      expect(table).toBe('guard_soundoffs')
      const call: Call = { cols: '', guardIds: [], types: [], filters: [], bounds: [], limit: null }
      calls.push(call)
      const preds: ((r: Row) => boolean)[] = []
      let desc = false
      let range: [number, number] | null = null
      const b: any = {
        select(c: string) { call.cols = c; return b },
        in(col: string, v: string[]) {
          if (col === 'type') { call.types = v } else { expect(col).toBe('guard_id'); call.guardIds = v }
          preds.push((r) => v.includes(col === 'type' ? r.type : r.guard_id))
          return b
        },
        eq(col: string, v: string) {
          if (col === 'guard_id') call.guardIds = [v]
          if (col === 'type') call.types = [v]
          call.filters.push(`eq:${col}`)
          preds.push((r) => (r as any)[col] === v)
          return b
        },
        is(col: string) { call.filters.push(`is:${col}`); preds.push((r) => (r.deleted_at ?? null) === null); return b },
        gte(col: string, v: string) { call.filters.push(`gte:${col}`); call.bounds.push(`gte ${v}`); preds.push((r) => Date.parse(r.submitted_at) >= Date.parse(v)); return b },
        lte(col: string, v: string) { call.filters.push(`lte:${col}`); call.bounds.push(`lte ${v}`); preds.push((r) => Date.parse(r.submitted_at) <= Date.parse(v)); return b },
        lt(col: string, v: string) { call.filters.push(`lt:${col}`); call.bounds.push(`lt ${v}`); preds.push((r) => Date.parse(r.submitted_at) < Date.parse(v)); return b },
        order(_col: string, o?: { ascending?: boolean }) { if (_col === 'submitted_at') desc = o?.ascending === false; return b },
        limit(n: number) { call.limit = n; return b },
        range(from: number, to: number) { range = [from, to]; return b },
        then(res: (v: unknown) => unknown) {
          if (failOn?.(call)) return Promise.resolve({ data: null, error: { message: 'boom' } }).then(res)
          let rows = store.filter((r) => preds.every((p) => p(r)))
          rows = rows.sort((x, y) => (Date.parse(x.submitted_at) - Date.parse(y.submitted_at)) * (desc ? -1 : 1))
          if (call.limit !== null) rows = rows.slice(0, call.limit)
          if (range) rows = rows.slice(range[0], range[1] + 1)
          const cols = call.cols.split(',').map((c) => c.trim())
          const projected = rows.map((r) => Object.fromEntries(cols.map((c) => [c, (r as any)[c]])))
          return Promise.resolve({ data: projected, error: null }).then(res)
        },
      }
      return b
    },
  }
  return { client, calls }
}

const row = (id: string, guard_id: string, type: Row['type'], submitted_at: string, detachment_id = 'det-X'): Row =>
  ({ id, guard_id, detachment_id, type, submitted_at })

describe('loadSoundoffAnchorRows', () => {
  // Sep 1-15 period: window 2026-08-31T00:00+08 .. 2026-09-16T23:59:59+08; lookback starts 31 days before fromTs.
  const win = { fromTs: '2026-08-31T00:00:00+08:00', toTs: '2026-09-16T23:59:59+08:00' }

  it('chunks the guard ids (never 100+ in one .in), reads every detachment, keeps columns minimal (no site column)', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `g-${i}`)
    // every guard's earliest start/end row is a Start, so no per-guard "before the lookback" reads happen
    const store = ids.map((g) => row(`r-${g}`, g, 'start', '2026-09-10T18:00:00+08:00'))
    const { client, calls } = fakeSupabase(store)
    const rows = await loadSoundoffAnchorRows(client, [...ids, ...ids], win)
    // 120 guards -> 3 chunks, each read twice (the window, and the lookback before it)
    expect(calls).toHaveLength(6)
    expect(rows).toHaveLength(120)
    expect(Math.max(...calls.map((c) => c.guardIds.length))).toBeLessThanOrEqual(50)
    for (const c of calls) {
      expect(c.cols).toBe('id, guard_id, type, submitted_at')
      expect(c.filters).toContain('is:deleted_at')
    }
  })

  it('reads the lookback before the window as bounded, live, start/end-only chunks', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `g-${i}`)
    const { client, calls } = fakeSupabase(ids.map((g) => row(`r-${g}`, g, 'start', '2026-09-10T18:00:00+08:00')))
    await loadSoundoffAnchorRows(client, ids, win)
    const look = calls.filter((c) => c.types.length > 0)
    expect(look).toHaveLength(3)
    for (const c of look) {
      expect(c.types.slice().sort()).toEqual(['end', 'start'])
      expect(c.filters).toEqual(expect.arrayContaining(['is:deleted_at', 'gte:submitted_at', 'lt:submitted_at']))
      // 2026-08-31T00:00+08:00 is 2026-08-30T16:00Z; 31 days earlier is 2026-07-30T16:00Z
      expect(c.bounds).toEqual(['gte 2026-07-30T16:00:00.000Z', 'lt 2026-08-31T00:00:00+08:00'])
    }
    const window = calls.filter((c) => c.types.length === 0)
    expect(window).toHaveLength(3)
    for (const c of window) expect(c.filters).toEqual(expect.arrayContaining(['gte:submitted_at', 'lte:submitted_at']))
  })

  it('does not query at all for no guards', async () => {
    const { client, calls } = fakeSupabase([])
    expect(await loadSoundoffAnchorRows(client, [], win)).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('a guard whose earliest start/end row is a Start gets no extra per-guard query', async () => {
    const store = [
      row('s', 'g1', 'start', '2026-09-02T18:00:00+08:00'),
      row('e', 'g1', 'end', '2026-09-03T06:00:00+08:00'),
      row('o', 'g2', 'day_off', '2026-09-04T07:00:00+08:00'), // no start/end rows at all
    ]
    const { client, calls } = fakeSupabase(store)
    await loadSoundoffAnchorRows(client, ['g1', 'g2'], win)
    expect(calls.filter((c) => c.limit !== null)).toHaveLength(0)
    expect(calls).toHaveLength(2)
  })

  it('a Start tied with the earliest End does not anchor it: the older reads still run (R4-B1)', async () => {
    // Start 2026-07-01 left open; a backfilled Start/End pair at the same instant on 2026-09-03.
    const start = row('sOld', 'g1', 'start', '2026-07-01T20:00:00+08:00')
    const tiedStart = row('sTie', 'g1', 'start', '2026-09-03T06:00:00+08:00')
    const end = row('eTie', 'g1', 'end', '2026-09-03T06:00:00+08:00')
    const { client, calls } = fakeSupabase([start, tiedStart, end])
    const anchors = await loadSoundoffAnchorRows(client, ['g1'], win)
    expect(calls.filter((c) => c.limit === 1).map((c) => c.types[0]).sort()).toEqual(['end', 'start'])
    expect(anchors.map((r) => r.id)).toContain('sOld')
    const m = groupSoundoffsByGuardDate([tiedStart, end], anchors)
    expect(m.get('g1|2026-07-01')?.end).toEqual(end)
  })

  it('anchors an End to a Start left open for more than 31 days before the window', async () => {
    // Start 2026-07-01, nothing after it, End 2026-09-03: the Start is before the 31-day lookback (2026-07-30).
    const start = row('sOld', 'g1', 'start', '2026-07-01T20:00:00+08:00', 'det-B')
    const end = row('eNew', 'g1', 'end', '2026-09-03T06:00:00+08:00', 'det-A')
    const { client, calls } = fakeSupabase([start, end])
    const anchors = await loadSoundoffAnchorRows(client, ['g1'], win)
    expect(anchors.map((r) => r.id).sort()).toEqual(['eNew', 'sOld'])
    // exactly the two per-guard reads: latest Start and latest End before the lookback, newest first, one row
    const extra = calls.filter((c) => c.limit === 1)
    expect(extra.map((c) => c.types[0]).sort()).toEqual(['end', 'start'])
    for (const c of extra) {
      expect(c.guardIds).toEqual(['g1'])
      expect(c.filters).toEqual(expect.arrayContaining(['eq:guard_id', 'eq:type', 'is:deleted_at', 'lt:submitted_at']))
      expect(c.bounds).toEqual(['lt 2026-07-30T16:00:00.000Z'])
    }
    const m = groupSoundoffsByGuardDate([end], anchors)
    expect(m.get('g1|2026-07-01')).toEqual({ start: null, end, day_off: null })
    expect(m.has('g1|2026-09-03')).toBe(false)
  })

  it('a closing End before the lookback keeps a later End an orphan on its own date', async () => {
    const start = row('sOld', 'g1', 'start', '2026-06-01T20:00:00+08:00')
    const closing = row('eOld', 'g1', 'end', '2026-06-02T06:00:00+08:00')
    const end = row('eNew', 'g1', 'end', '2026-09-03T06:00:00+08:00')
    const { client } = fakeSupabase([start, closing, end])
    const anchors = await loadSoundoffAnchorRows(client, ['g1'], win)
    const m = groupSoundoffsByGuardDate([end], anchors)
    expect(m.get('g1|2026-09-03')).toEqual({ start: null, end, day_off: null })
  })

  it('throws when a per-guard read fails', async () => {
    const store = [row('eNew', 'g1', 'end', '2026-09-03T06:00:00+08:00')]
    const { client } = fakeSupabase(store, (c) => c.limit === 1)
    await expect(loadSoundoffAnchorRows(client, ['g1'], win)).rejects.toThrow()
  })
  it('reads through the admin (service-role) client, which the viewer session cannot do for other sites', async () => {
    const { client } = fakeSupabase([row('s', 'g1', 'start', '2026-09-02T18:00:00+08:00')])
    holder.created = 0
    await loadSoundoffAnchorRows(client, ['g1'], win)
    expect(holder.created).toBeGreaterThan(0)
  })

  // Night guard: Start at B (another site) 18:00, End at A the next morning. The viewer is the SA of A, so only the End
  // is a displayed row; the Start comes from the all-sites read and must still date the End's cell.
  it('an End at A anchors to a Start at B: the cell sits on the Start\'s date, and no B row is rendered or sited', async () => {
    const startB = row('sB', 'g1', 'start', '2026-09-02T18:00:00+08:00', 'det-B')
    const endA = row('eA', 'g1', 'end', '2026-09-03T06:00:00+08:00', 'det-A')
    const { client } = fakeSupabase([startB, endA])
    const anchors = await loadSoundoffAnchorRows(client, ['g1'], win)
    const displayed = [endA] // what the SA's session client (RLS: det-A only) returned
    const m = groupSoundoffsByGuardDate(displayed, anchors)
    expect([...m.keys()]).toEqual(['g1|2026-09-02']) // soundoff_work_date: the End takes the Start's PHT date
    expect(m.get('g1|2026-09-02')).toEqual({ start: null, end: endA, day_off: null })
    // Nothing of B reaches a cell, and the anchors name no site at all.
    expect(JSON.stringify([...m.values()])).not.toContain('det-B')
    for (const a of anchors) expect(a).not.toHaveProperty('detachment_id')
    expect(JSON.stringify(anchors)).not.toContain('det-B')
  })
})
