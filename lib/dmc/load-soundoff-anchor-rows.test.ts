import { describe, expect, it, vi } from 'vitest'

// The loader reads through the service-role client (server-only calculation); the test swaps in an in-memory one.
const holder = vi.hoisted(() => ({ client: null as unknown, created: 0 }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { holder.created++; return holder.client } }))

import { anchorGuardIds, loadLateClosingEnds, loadShownLateEnds, loadSoundoffAnchorRows as load } from './load-soundoff-anchor-rows'
import { buildSoundoffSlots, slotSoundoffIds } from './soundoff-slots'
import { countUnfinishedDuties, groupSoundoffsByGuardDate, soundoffFetchWindow, type DmcSoundoffLike } from './soundoffs-by-guard-date'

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
          if (col === 'type') call.types = v
          else if (col !== 'id') { expect(col).toBe('guard_id'); call.guardIds = v }
          preds.push((r) => v.includes((r as any)[col]))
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
        gt(col: string, v: string) { call.filters.push(`gt:${col}`); call.bounds.push(`gt ${v}`); preds.push((r) => Date.parse(r.submitted_at) > Date.parse(v)); return b },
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

  // Failure: the service-role read widened to a guard the viewer was not shown, or a DTR-only guard left out (#682), also one
  // whose entry holds no time (a DAR-owned absence or day-off keeps the cell empty while a late End is still unlinked).
  it('looks up the guards of the displayed sound-offs and DTR entries, timed or not, and no other guard', async () => {
    const at = '2026-09-02T18:00:00+08:00'
    const ids = anchorGuardIds(
      [{ guard_id: 'g-soundoff' }],
      [
        { guard_id: 'g-soundoff', time_in: at, time_out: null },
        { guard_id: 'g-in', time_in: at, time_out: null },
        { guard_id: 'g-out', time_in: null, time_out: at },
        { guard_id: 'g-off', time_in: null, time_out: null },
      ],
    )
    const all = ['g-soundoff', 'g-in', 'g-out', 'g-off', 'g-unlisted']
    const { client, calls } = fakeSupabase(all.map((g) => row(`r-${g}`, g, 'start', at)))
    await loadSoundoffAnchorRows(client, ids, win)
    expect([...new Set(calls.flatMap((c) => c.guardIds))].sort()).toEqual(['g-in', 'g-off', 'g-out', 'g-soundoff'])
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


// A forgotten duty closed days late: the End is past soundoffFetchWindow (period end + 2 days).
describe('late closing Ends (#651)', () => {
  const [from, to] = ['2026-09-01', '2026-09-15']
  const win = soundoffFetchWindow(from, to)
  const now = Date.parse('2026-09-30T12:00:00+08:00')
  const start = row('s', 'g1', 'start', '2026-09-15T19:00:00+08:00', 'det-A')
  const lateEnd = row('e', 'g1', 'end', '2026-09-18T08:00:00+08:00', 'det-A')

  async function loadBoth(store: Row[]) {
    const fake = fakeSupabase(store)
    const anchors = await loadSoundoffAnchorRows(fake.client, [...new Set(store.map((r) => r.guard_id))], win)
    const before = fake.calls.length
    const late = await loadLateClosingEnds(anchors, from, to, now)
    return { ...fake, anchors, late, lateCalls: fake.calls.slice(before) }
  }

  it('finds the End: the duty is no longer unfinished and the Start\'s cell carries it', async () => {
    const { client, anchors, late } = await loadBoth([start, lateEnd])
    expect(countUnfinishedDuties([start], [...anchors, ...late], from, to)).toBe(0)
    const shown = await loadShownLateEnds(client, late, ['det-A'])
    const slots = buildSoundoffSlots([{ ...start, detachment_id: 'det-A' }, ...shown], [...anchors, ...late])
    expect(slotSoundoffIds(slots, 'g1', '2026-09-15', 'det-A')).toEqual({ start: 's', end: 'e', dayOff: null })
    for (const r of late) expect(r).not.toHaveProperty('detachment_id')
  })

  // Catches: the viewer's own End disappearing from the grid when another site's End shares its instant. One query per
  // guard also keeps a correction between two reads from pairing the duty with the wrong End.
  it('looks a guard up with one query and keeps every End at the first instant after the window', async () => {
    const other = row('eB', 'g1', 'end', '2026-09-18T08:00:00+08:00', 'det-B')
    const { client, late, lateCalls } = await loadBoth([start, other, lateEnd, row('e3', 'g1', 'end', '2026-09-19T08:00:00+08:00')])
    expect(lateCalls).toHaveLength(1)
    expect(lateCalls[0].types).toEqual(['start', 'end']) // a day-off read here would hide the End behind it
    expect(late.map((r) => r.id).sort()).toEqual(['e', 'eB'])
    expect((await loadShownLateEnds(client, late, ['det-A'])).map((r) => r.id)).toEqual(['e'])
  })

  // Catches: a later shift's End closing the forgotten duty.
  it('drops an End filed after the guard\'s next Start: the earlier duty stays unfinished', async () => {
    const next = row('s2', 'g1', 'start', '2026-09-18T19:00:00+08:00')
    const { anchors, late } = await loadBoth([start, next, row('e2', 'g1', 'end', '2026-09-19T07:00:00+08:00')])
    expect(late).toEqual([])
    expect(countUnfinishedDuties([start], [...anchors, ...late], from, to)).toBe(1)
  })

  // Catches: a strict "before the next Start" test losing a backfilled End stamped at the next Start's own instant.
  it('keeps an End at the next Start\'s exact instant', async () => {
    const at = '2026-09-18T12:00:00+08:00'
    const { anchors, late } = await loadBoth([start, row('s2', 'g1', 'start', at), row('e', 'g1', 'end', at)])
    expect(late.map((r) => r.id)).toEqual(['e'])
    expect(countUnfinishedDuties([start], [...anchors, ...late], from, to)).toBe(0)
  })

  // Catches: a whole-client page firing reads for every night guard who is simply on duty at the window's edge.
  it('reads nothing for a guard whose open Start is dated after the period, or whose duty is closed', async () => {
    const { lateCalls, late } = await loadBoth([
      row('s1', 'g1', 'start', '2026-09-15T19:00:00+08:00'),
      row('e1', 'g1', 'end', '2026-09-16T07:00:00+08:00'),
      row('s2', 'g1', 'start', '2026-09-16T19:00:00+08:00'),
      row('s3', 'g2', 'start', '2026-09-17T19:00:00+08:00'),
      row('s4', 'g3', 'start', '2026-09-10T07:00:00+08:00'),
      row('e4', 'g3', 'end', '2026-09-10T19:00:00+08:00'),
    ])
    expect(late).toEqual([])
    expect(lateCalls).toHaveLength(0)
  })

  // Catches: a backfilled Start / End pair on one instant (the Start still open) being read as "closed".
  it('looks ahead when the latest instant holds both a Start and an End', async () => {
    const at = '2026-09-15T12:00:00+08:00'
    const { late } = await loadBoth([row('sT', 'g1', 'start', at), row('eT', 'g1', 'end', at), lateEnd])
    expect(late.map((r) => r.id)).toEqual(['e'])
  })

  it('does not query while the fetch window is still running', async () => {
    const { client, calls } = fakeSupabase([start, lateEnd])
    holder.client = client
    expect(await loadLateClosingEnds([start], from, to, Date.parse(win.toTs))).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('throws when a late read fails (never "still unfinished")', async () => {
    holder.client = fakeSupabase([start, lateEnd], (c) => c.filters.includes('gt:submitted_at')).client
    await expect(loadLateClosingEnds([start], from, to, now)).rejects.toThrow()
  })

  // Catches: a grid showing another site's sound-off that only the service-role read could see.
  it('shows only the late Ends at the detachments on screen, and reads nothing when there are none', async () => {
    const { client, calls } = fakeSupabase([start, lateEnd])
    expect(await loadShownLateEnds(client, [lateEnd], ['det-B'])).toEqual([])
    expect(calls).toHaveLength(1)
    expect(await loadShownLateEnds(client, [], ['det-A'])).toEqual([])
    expect(calls).toHaveLength(1)
  })
})
