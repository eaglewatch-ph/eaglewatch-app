import { describe, it, expect, vi, beforeEach } from 'vitest'

const periodLockState = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dtr-scope', () => ({ periodLockState }))

import {
  anchorAt, anyAnchoredOn, resolveAnchor, editLockCells, cellsTouchedByDelete, lockStateForCells,
  lockStateForOperation, loadGuardStartEndRows, loadDtrCellCells, editCellsToLock, deleteCellsToLock, loadDayOffCells,
  backfillEndStamp, type StartEndRow,
} from '../edit-lock'

// PHT = UTC+8. 06:00 PHT on 2026-09-10 is 2026-09-09T22:00Z (the UTC date is the day BEFORE).
const row = (id: string, type: string, iso: string, det: string | null = 'd1'): StartEndRow =>
  ({ id, type, submitted_at: iso, detachment_id: det })

const START_D = row('s1', 'start', '2026-09-10T10:00:00.000Z') // 18:00 PHT 09-10
const END_D1 = row('e1', 'end', '2026-09-11T00:30:00.000Z')    // 08:30 PHT 09-11 (UTC date 09-11)
// The backfill stamp (fileSoundoffOnBehalf): ${workDate}T12:00:00+08:00, identical for a Start and an End.
const TIE_T = '2026-09-10T12:00:00+08:00'
const NEXT_END = '2026-09-11T00:30:00.123456+00:00' // 08:30 PHT 09-11, microsecond precision like PostgREST

// Minimal chainable client: resolves to `result` (or rejects), records chained calls.
function clientReturning(...results: ({ data?: unknown; error?: unknown } | 'throw')[]) {
  const calls: Record<string, unknown[]>[] = []
  let n = 0
  const client = {
    from: () => {
      const rec: Record<string, unknown[]> = {}
      calls.push(rec)
      const result = results[Math.min(n++, results.length - 1)]
      const b: Record<string, unknown> = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
              (result === 'throw' ? Promise.reject(new Error('boom')) : Promise.resolve(result)).then(res, rej)
          }
          return (...args: unknown[]) => { rec[prop] = args; return b }
        },
      })
      return b
    },
  }
  return { client, calls }
}

// R1-B4: the Day-Off submit guard asks "does a worked sound-off anchor to today?" by the SQL rule (strictly later closing End), not by position.
describe('anyAnchoredOn (the Day-Off guard\'s question)', () => {
  const tied = [
    { type: 'start', submitted_at: '2026-10-11T04:00:00Z' }, // noon PHT 10-11
    { type: 'end', submitted_at: '2026-10-11T04:00:00Z' },   // tied End: does not close the Start
    { type: 'end', submitted_at: '2026-10-11T22:00:00Z' },   // 06:00 PHT 10-12: still the open Start's End -> anchored 10-11
  ]
  it('a later End after a tied Start/End pair anchors to the Start date, so today (10-12) is NOT worked', () => {
    expect(anyAnchoredOn(tied, '2026-10-12')).toBe(false)
    expect(anyAnchoredOn(tied, '2026-10-11')).toBe(true)
  })
  it('gives the same answer whichever way the tied pair is listed', () => {
    expect(anyAnchoredOn([tied[1], tied[0], tied[2]], '2026-10-12')).toBe(false)
  })
  it('an orphan End is on its own date; a Start is on its own date', () => {
    expect(anyAnchoredOn([{ type: 'end', submitted_at: '2026-10-11T22:00:00Z' }], '2026-10-12')).toBe(true)
    expect(anyAnchoredOn([{ type: 'start', submitted_at: '2026-10-12T02:00:00Z' }], '2026-10-12')).toBe(true)
    expect(anyAnchoredOn([], '2026-10-12')).toBe(false)
  })
})

describe('anchorAt (position in the DB-ordered list)', () => {
  it('a start anchors to its own PHT date, not the UTC date', () => {
    const early = row('s2', 'start', '2026-09-09T22:00:00.000Z', 'dA') // 06:00 PHT 09-10
    expect(anchorAt([early], 0)).toEqual({ workDate: '2026-09-10', anchorDetachmentId: 'dA' })
  })

  it('an orphan end anchors to its own PHT date', () => {
    expect(anchorAt([END_D1], 0).workDate).toBe('2026-09-11')
  })

  it('an End at 08:30 PHT the next day anchors to the previous-day Start (and reports its detachment)', () => {
    const start = row('s1', 'start', START_D.submitted_at, 'dS')
    expect(anchorAt([start, END_D1], 1)).toEqual({ workDate: '2026-09-10', anchorDetachmentId: 'dS' })
  })

  it('an End does not anchor to a Start that an earlier End already closed', () => {
    const end0 = row('e0', 'end', '2026-09-10T14:00:00.000Z')
    const end2 = row('e2', 'end', '2026-09-10T16:00:00.000Z') // 00:00 PHT 09-11
    expect(anchorAt([START_D, end0, end2], 2).workDate).toBe('2026-09-11')
  })

  it('a Start and an End at the SAME instant: the End does not close the Start (SQL strict >), in either DB order', () => {
    // Backfill stamps both at PHT noon on day D; the guard's next End (08:30 PHT D+1) still anchors to D.
    const s = row('s', 'start', TIE_T, 'dS')
    const e = row('e', 'end', TIE_T, 'dE')
    const next = row('n', 'end', NEXT_END, 'd1')
    expect(anchorAt([s, e, next], 2)).toEqual({ workDate: '2026-09-10', anchorDetachmentId: 'dS' })
    expect(anchorAt([e, s, next], 2)).toEqual({ workDate: '2026-09-10', anchorDetachmentId: 'dS' })
    // The tied End itself has no Start STRICTLY before it: an orphan on its own date, under its own detachment.
    expect(anchorAt([s, e, next], 1)).toEqual({ workDate: '2026-09-10', anchorDetachmentId: 'dE' })
    expect(anchorAt([e, s, next], 0)).toEqual({ workDate: '2026-09-10', anchorDetachmentId: 'dE' })
  })

  it('an End one MICROSECOND after the Start does close it (no ms truncation)', () => {
    const s = row('s', 'start', '2026-09-10T04:00:00+00:00')
    const e = row('e', 'end', '2026-09-10T04:00:00.000001+00:00')
    const next = row('n', 'end', NEXT_END)
    expect(anchorAt([s, e, next], 2).workDate).toBe('2026-09-11')
  })
})

describe('resolveAnchor (exact, like SQL soundoff_work_date)', () => {
  const target = (type: string, iso: string, det: string | null = 'd1') =>
    ({ guard_id: 'g1', type, submitted_at: iso, detachment_id: det })

  it('a start / day_off anchors to itself with no query', async () => {
    const { client, calls } = clientReturning('throw')
    expect(await resolveAnchor(client, target('start', '2026-09-09T22:00:00.000Z')))
      .toEqual({ workDate: '2026-09-10', anchorDetachmentId: 'd1' })
    expect(await resolveAnchor(client, target('day_off', '2026-09-09T22:00:00.000Z', null)))
      .toEqual({ workDate: '2026-09-10', anchorDetachmentId: null })
    expect(calls).toHaveLength(0)
  })

  it('an End asks for the latest EARLIER live Start (no lower bound) and anchors to it when no live End lies strictly between', async () => {
    const old = row('old', 'start', '2026-07-01T10:00:00.123456+00:00', 'dOld')
    const { client, calls } = clientReturning({ data: [old], error: null }, { data: [], error: null })
    const a = await resolveAnchor(client, target('end', '2026-09-11T00:30:00.123456+00:00'))
    expect(a).toEqual({ workDate: '2026-07-01', anchorDetachmentId: 'dOld' })
    expect(calls[0].eq).toEqual(['type', 'start'])
    expect(calls[0].lt).toEqual(['submitted_at', '2026-09-11T00:30:00.123456+00:00'])
    expect(calls[0].gte).toBeUndefined()
    expect(calls[0].order).toEqual(['submitted_at', { ascending: false }])
    expect(calls[0].limit).toEqual([1])
    expect(calls[0].is).toEqual(['deleted_at', null])
    // The closing-End probe: strictly after the Start (its exact DB text) and strictly before the target.
    expect(calls[1].eq).toEqual(['type', 'end'])
    expect(calls[1].gt).toEqual(['submitted_at', '2026-07-01T10:00:00.123456+00:00'])
    expect(calls[1].lt).toEqual(['submitted_at', '2026-09-11T00:30:00.123456+00:00'])
    expect(calls[1].is).toEqual(['deleted_at', null])
    expect(calls[1].limit).toEqual([1])
  })

  it('an End with a live End strictly between it and the latest Start (or no Start at all) is an orphan on its own date', async () => {
    const closed = clientReturning(
      { data: [row('s', 'start', '2026-09-10T00:00:00.000Z', 'dS')], error: null },
      { data: [row('x', 'end', '2026-09-10T08:00:00.000Z', 'dX')], error: null },
    )
    expect(await resolveAnchor(closed.client, target('end', END_D1.submitted_at))).toEqual({ workDate: '2026-09-11', anchorDetachmentId: 'd1' })
    const none = clientReturning({ data: [], error: null })
    expect(await resolveAnchor(none.client, target('end', END_D1.submitted_at))).toEqual({ workDate: '2026-09-11', anchorDetachmentId: 'd1' })
    expect(none.calls).toHaveLength(1)
  })

  it('null on a read error, a throw, or an unparseable timestamp (never throws)', async () => {
    expect(await resolveAnchor(clientReturning({ data: null, error: { message: 'x' } }).client, target('end', END_D1.submitted_at))).toBeNull()
    expect(await resolveAnchor(clientReturning('throw').client, target('end', END_D1.submitted_at))).toBeNull()
    expect(await resolveAnchor(clientReturning({ data: [] }).client, target('start', 'not-a-date'))).toBeNull()
    expect(await resolveAnchor(clientReturning({ data: [] }).client, target('end', 'garbage'))).toBeNull()
    const badPrev = clientReturning({ data: [row('p', 'start', 'garbage')], error: null })
    expect(await resolveAnchor(badPrev.client, target('end', END_D1.submitted_at))).toBeNull()
    const closingErr = clientReturning({ data: [row('s', 'start', START_D.submitted_at)], error: null }, { data: null, error: { message: 'x' } })
    expect(await resolveAnchor(closingErr.client, target('end', END_D1.submitted_at))).toBeNull()
  })
})

describe('editLockCells', () => {
  it('pairs the anchored date with the edited row AND the anchoring row detachment, deduped', () => {
    expect(editLockCells({ detachment_id: 'd1' }, { workDate: '2026-09-10', anchorDetachmentId: 'd2' })).toEqual([
      { detachmentId: 'd1', workDate: '2026-09-10' },
      { detachmentId: 'd2', workDate: '2026-09-10' },
    ])
    expect(editLockCells({ detachment_id: 'd1' }, { workDate: '2026-09-10', anchorDetachmentId: 'd1' })).toHaveLength(1)
  })
  it('only the anchor detachment when the edited row has none', () => {
    expect(editLockCells({ detachment_id: null }, { workDate: '2026-09-10', anchorDetachmentId: 'd2' }))
      .toEqual([{ detachmentId: 'd2', workDate: '2026-09-10' }])
  })
  it('empty when no detachment is involved at all', () => {
    expect(editLockCells({ detachment_id: null }, { workDate: '2026-09-10', anchorDetachmentId: null })).toEqual([])
  })
})

describe('cellsTouchedByDelete', () => {
  const dates = (cells: { workDate: string }[] | null) => [...new Set((cells ?? []).map((c) => c.workDate))].sort()
  const keys = (cells: { detachmentId: string; workDate: string }[] | null) =>
    (cells ?? []).map((c) => `${c.detachmentId}|${c.workDate}`).sort()
  const own = (r: StartEndRow) => ({ workDate: new Date(Date.parse(r.submitted_at) + 8 * 3600e3).toISOString().slice(0, 10), anchorDetachmentId: r.detachment_id })

  it('includes the target anchored cell and a neighbour within ±2 days', () => {
    const next = row('s3', 'start', '2026-09-12T10:00:00.000Z') // ~1.4d after END_D1
    const cells = cellsTouchedByDelete(END_D1, { workDate: '2026-09-10', anchorDetachmentId: 'd1' }, [START_D, END_D1, next])
    expect(dates(cells)).toEqual(expect.arrayContaining(['2026-09-10', '2026-09-12']))
  })

  it('excludes a neighbour more than 2 days away', () => {
    const far = row('s9', 'start', '2026-09-20T10:00:00.000Z')
    const cells = cellsTouchedByDelete(END_D1, { workDate: '2026-09-10', anchorDetachmentId: 'd1' }, [START_D, END_D1, far])
    expect(dates(cells)).not.toContain('2026-09-20')
  })

  it('adds the neighbour anchor computed WITHOUT the target (an End re-anchors once its Start is gone)', () => {
    const cells = cellsTouchedByDelete(START_D, own(START_D), [START_D, END_D1])
    expect(dates(cells)).toEqual(['2026-09-10', '2026-09-11'])
  })

  it('fail-open fix: a date is paired with the detachment of EVERY row anchored to it, incl. the anchoring Start at another detachment', () => {
    // End (d2) anchored to an old Start (d3) that the 31-day window does not hold: the target anchor carries d3.
    const end = row('e', 'end', '2026-09-11T00:30:00.000Z', 'd2')
    const cells = cellsTouchedByDelete(end, { workDate: '2026-07-01', anchorDetachmentId: 'd3' }, [end])
    expect(keys(cells)).toEqual(expect.arrayContaining(['d3|2026-07-01', 'd2|2026-07-01']))
    // Neighbour End (d2) anchored to the target Start (d1): when the Start is deleted the End's own date, d2, is touched.
    const start = row('s', 'start', '2026-09-10T10:00:00.000Z', 'd1')
    const nb = row('n', 'end', '2026-09-11T00:30:00.000Z', 'd2')
    const c2 = cellsTouchedByDelete(start, own(start), [start, nb])
    expect(keys(c2)).toEqual(expect.arrayContaining(['d1|2026-09-10', 'd2|2026-09-10', 'd1|2026-09-11', 'd2|2026-09-11']))
  })

  it('ignores null detachments but does not drop the date when every detachment is null', () => {
    const s = row('s', 'start', '2026-09-10T10:00:00.000Z', null)
    expect(cellsTouchedByDelete(s, own(s), [s])).toEqual([])
  })

  it('null when a start/end target is missing from the loaded rows (cannot judge)', () => {
    expect(cellsTouchedByDelete(END_D1, own(END_D1), [START_D])).toBeNull()
  })

  it('a day_off target is fine without being in the (start/end only) list', () => {
    const off = row('o', 'day_off', '2026-09-10T04:00:00.000Z')
    expect(dates(cellsTouchedByDelete(off, own(off), [START_D]))).toEqual(['2026-09-10'])
  })

  it('null (never throws) on an unparseable target timestamp', () => {
    const bad = row('b', 'start', 'garbage')
    expect(cellsTouchedByDelete(bad, { workDate: '2026-09-10', anchorDetachmentId: 'd1' }, [bad])).toBeNull()
  })
})

// R1-P1: the trigger re-derives rows BETWEEN ref - 2 days AND ref + 2 days at microsecond precision.
describe('cellsTouchedByDelete — the 2-day edge at microsecond precision', () => {
  const target = row('t', 'start', '2026-03-17T04:00:00.000500+00:00', 'd1')
  const own = { workDate: '2026-03-17', anchorDetachmentId: 'd1' }
  const dets = (cells: { detachmentId: string }[] | null) => (cells ?? []).map((c) => c.detachmentId).sort()
  it('a neighbour exactly 2 days later (…00.000500) IS touched: its store is in the cells', () => {
    const edge = row('n', 'start', '2026-03-19T04:00:00.000500+00:00', 'dEdge')
    expect(dets(cellsTouchedByDelete(target, own, [target, edge]))).toContain('dEdge')
  })
  it('a neighbour 2 days + 1 µs later is NOT touched; one 1 µs earlier than the edge (…00.000400) is', () => {
    const past = row('n', 'start', '2026-03-19T04:00:00.000501+00:00', 'dPast')
    const inside = row('m', 'start', '2026-03-19T04:00:00.000400+00:00', 'dInside')
    expect(dets(cellsTouchedByDelete(target, own, [target, past]))).not.toContain('dPast')
    expect(dets(cellsTouchedByDelete(target, own, [target, inside]))).toContain('dInside')
  })
})

describe('lockStateForCells / lockStateForOperation', () => {
  const client = { from: () => ({}) }
  const cells = [
    { detachmentId: 'd1', workDate: '2026-09-10' },
    { detachmentId: 'd1', workDate: '2026-09-11' },
  ]
  beforeEach(() => periodLockState.mockReset())

  it('open when every cell is open', async () => {
    periodLockState.mockResolvedValue('open')
    expect(await lockStateForCells(client, cells)).toBe('open')
  })
  it('closed when any cell is closed (even if another is unknown)', async () => {
    periodLockState.mockResolvedValueOnce('unknown').mockResolvedValueOnce('closed')
    expect(await lockStateForCells(client, cells)).toBe('closed')
  })
  it('unknown when a cell is unknown and none is closed', async () => {
    periodLockState.mockResolvedValueOnce('open').mockResolvedValueOnce('unknown')
    expect(await lockStateForCells(client, cells)).toBe('unknown')
  })
  it('an EMPTY list checked nothing => unknown, never open', async () => {
    expect(await lockStateForCells(client, [])).toBe('unknown')
    expect(periodLockState).not.toHaveBeenCalled()
  })
  it('the operation verdict: null cells => unknown; empty (no detachment anywhere) => explicit open; else the cell verdict', async () => {
    expect(await lockStateForOperation(client, null)).toBe('unknown')
    expect(await lockStateForOperation(client, [])).toBe('open')
    periodLockState.mockResolvedValue('closed')
    expect(await lockStateForOperation(client, cells)).toBe('closed')
  })
})

describe('loadGuardStartEndRows', () => {
  it('returns the rows in DB order, bounds the window to −31d / +2d, and prepends the latest row before it', async () => {
    const older = row('old', 'start', '2026-07-01T10:00:00.000Z', 'dOld')
    const { client, calls } = clientReturning({ data: [START_D], error: null }, { data: [older], error: null }, { data: [], error: null })
    const rows = await loadGuardStartEndRows(client, 'g1', '2026-09-11T00:00:00.000Z')
    expect(rows).toEqual([older, START_D])
    // Bounds carry six fractional digits: the DB's own window is at microsecond precision.
    expect(calls[0].gte).toEqual(['submitted_at', '2026-08-11T00:00:00.000000Z'])
    expect(calls[0].lte).toEqual(['submitted_at', '2026-09-13T00:00:00.000000Z'])
    expect(calls[0].is).toEqual(['deleted_at', null])
    // the id breaks a submitted_at tie (the recorded call is the LAST .order)
    expect(calls[0].order).toEqual(['id', { ascending: true }])
    expect(calls[1].lt).toEqual(['submitted_at', '2026-08-11T00:00:00.000000Z'])
    expect(calls[1].gte).toBeUndefined()
    expect(calls[1].order).toEqual(['id', { ascending: false }])
    expect(calls[1].limit).toEqual([1])
    expect(calls[1].is).toEqual(['deleted_at', null])
    // One latest Start AND one latest End before the window: a lone latest row cannot tell a tied pair apart.
    expect(calls[1].eq).toEqual(['type', 'start'])
    expect(calls[2].eq).toEqual(['type', 'end'])
    expect(calls[2].lt).toEqual(['submitted_at', '2026-08-11T00:00:00.000000Z'])
    expect(calls[2].order).toEqual(['id', { ascending: false }])
    expect(calls[2].limit).toEqual([1])
  })
  // R1-P1: rederive_dtr_neighborhood compares at full microsecond precision, so a window built from ms-truncated bounds would drop (or
  // keep) a neighbour exactly on the 2-day edge and the judged set would differ from the trigger's.
  it('keeps the target\'s microseconds in both bounds (…00.000500 => …00.000500)', async () => {
    const { client, calls } = clientReturning({ data: [], error: null })
    await loadGuardStartEndRows(client, 'g1', '2026-03-17T04:00:00.000500+00:00')
    expect(calls[0].gte).toEqual(['submitted_at', '2026-02-14T04:00:00.000500Z'])
    expect(calls[0].lte).toEqual(['submitted_at', '2026-03-19T04:00:00.000500Z'])
  })
  it('tied predecessors list in (submitted_at, id) order whatever order the reads return, so the pinned Start / End pair is deterministic', async () => {
    const tiedStart = row('b', 'start', '2026-07-01T10:00:00.000100+00:00')
    const tiedEnd = row('a', 'end', '2026-07-01T10:00:00.000100+00:00')
    const { client } = clientReturning({ data: [], error: null }, { data: [tiedStart], error: null }, { data: [tiedEnd], error: null })
    expect((await loadGuardStartEndRows(client, 'g1', '2026-09-11T00:00:00.000Z'))?.map((r) => r.id)).toEqual(['a', 'b'])
  })
  it('no predecessor: just the window', async () => {
    const { client } = clientReturning({ data: [START_D], error: null }, { data: [], error: null })
    expect(await loadGuardStartEndRows(client, 'g1', '2026-09-11T00:00:00.000Z')).toEqual([START_D])
  })
  it('null on a read error (either read), a throw, an unparseable centre, or an unparseable row', async () => {
    expect(await loadGuardStartEndRows(clientReturning({ data: null, error: { message: 'x' } }).client, 'g1', '2026-09-11T00:00:00.000Z')).toBeNull()
    expect(await loadGuardStartEndRows(clientReturning({ data: [START_D], error: null }, { data: null, error: { message: 'x' } }).client, 'g1', '2026-09-11T00:00:00.000Z')).toBeNull()
    expect(await loadGuardStartEndRows(clientReturning({ data: [START_D], error: null }, { data: [], error: null }, { data: null, error: { message: 'x' } }).client, 'g1', '2026-09-11T00:00:00.000Z')).toBeNull()
    expect(await loadGuardStartEndRows(clientReturning({ data: [START_D], error: null }, { data: [row('b', 'start', 'garbage')], error: null }).client, 'g1', '2026-09-11T00:00:00.000Z')).toBeNull()
    expect(await loadGuardStartEndRows(clientReturning('throw').client, 'g1', '2026-09-11T00:00:00.000Z')).toBeNull()
    expect(await loadGuardStartEndRows(clientReturning({ data: [] }).client, 'g1', 'nope')).toBeNull()
    expect(await loadGuardStartEndRows(clientReturning({ data: [row('b', 'start', 'garbage')], error: null }).client, 'g1', '2026-09-11T00:00:00.000Z')).toBeNull()
  })

  // #2590: PostgREST caps a response at max_rows = 1000, so a guard with 1,001+ rows in the window got only the first 1,000 while the
  // SQL pin compares against all of them: every edit / Trash then answered "busy" forever.
  describe('a window larger than the 1,000-row response cap (#2590)', () => {
    const many = Array.from({ length: 1001 }, (_, i) =>
      row(`r${String(i).padStart(4, '0')}`, i % 2 ? 'end' : 'start', new Date(Date.UTC(2026, 8, 1) + i * 60_000).toISOString()))
    // Window reads honour .range() but the server caps each response at 1,000 rows; "latest before the window" reads (.lt) find nothing.
    function cappedClient(failFrom?: number) {
      const ranges: [number, number][] = []
      const client = {
        from: () => {
          let range: [number, number] | null = null
          let isBefore = false
          const b: Record<string, unknown> = {
            select: () => b, eq: () => b, in: () => b, is: () => b, gte: () => b, lte: () => b, order: () => b, limit: () => b,
            lt: () => { isBefore = true; return b },
            range: (from: number, to: number) => { range = [from, to]; ranges.push(range); return b },
            then: (res: (v: unknown) => unknown) => {
              if (isBefore) return Promise.resolve({ data: [], error: null }).then(res)
              const [from, to] = range ?? [0, Infinity]
              if (failFrom !== undefined && from >= failFrom) return Promise.resolve({ data: null, error: { message: 'x' } }).then(res)
              return Promise.resolve({ data: many.slice(from, Math.min(to + 1, from + 1000)), error: null }).then(res)
            },
          }
          return b
        },
      }
      return { client, ranges }
    }
    it('returns every window row by paging on (submitted_at, id)', async () => {
      const { client, ranges } = cappedClient()
      const rows = await loadGuardStartEndRows(client, 'g1', '2026-09-01T12:00:00.000Z')
      expect(rows?.map((r) => r.id)).toEqual(many.map((r) => r.id))
      expect(ranges).toEqual([[0, 999], [1000, 1999]])
    })
    it('null when the second page fails (never a silently short window)', async () => {
      expect(await loadGuardStartEndRows(cappedClient(1000).client, 'g1', '2026-09-01T12:00:00.000Z')).toBeNull()
    })
  })
})

describe('loadDtrCellCells', () => {
  it('reads the existing cell detachments of the guard on the given dates; drops null detachments', async () => {
    const { client, calls } = clientReturning({ data: [
      { detachment_id: 'dB', work_date: '2026-09-10' }, { detachment_id: null, work_date: '2026-09-11' },
    ], error: null })
    expect(await loadDtrCellCells(client, 'g1', ['2026-09-10', '2026-09-11'])).toEqual([{ detachmentId: 'dB', workDate: '2026-09-10' }])
    expect(calls[0].eq).toEqual(['guard_id', 'g1'])
    expect(calls[0].in).toEqual(['work_date', ['2026-09-10', '2026-09-11']])
  })
  it('no dates => [] without a query; read error / throw => null', async () => {
    const { client, calls } = clientReturning('throw')
    expect(await loadDtrCellCells(client, 'g1', [])).toEqual([])
    expect(calls).toHaveLength(0)
    expect(await loadDtrCellCells(clientReturning({ data: null, error: { message: 'x' } }).client, 'g1', ['2026-09-10'])).toBeNull()
    expect(await loadDtrCellCells(clientReturning('throw').client, 'g1', ['2026-09-10'])).toBeNull()
  })
})

// Router client: answers by table + whether the query is the window / predecessor read.
function tableClient(o: { window?: unknown; before?: unknown; dtr?: unknown; dtrError?: boolean }) {
  return {
    from: (table: string) => {
      const rec: Record<string, unknown[]> = {}
      const b: Record<string, unknown> = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) => {
              let r: { data: unknown; error: unknown }
              if (table === 'dtr_entries') r = o.dtrError ? { data: null, error: { message: 'x' } } : { data: o.dtr ?? [], error: null }
              else if (rec.gte) r = { data: o.window ?? [], error: null }
              else {
                const before = (o.before ?? []) as StartEndRow[]
                r = { data: rec.eq?.[0] === 'type' ? before.filter((x) => x.type === rec.eq[1]) : before, error: null }
              }
              return Promise.resolve(r).then(res)
            }
          }
          return (...args: unknown[]) => { rec[prop] = args; return b }
        },
      })
      return b
    },
  }
}

describe('editCellsToLock', () => {
  const target = { guard_id: 'g1', type: 'start', detachment_id: 'dA', submitted_at: START_D.submitted_at }
  const anchor = { workDate: '2026-09-10', anchorDetachmentId: 'dA' }

  it('a Start at A whose End is at B: B is locked too (one DTR cell per guard/date takes the End detachment)', async () => {
    const start = row('s1', 'start', START_D.submitted_at, 'dA')
    const end = row('e1', 'end', END_D1.submitted_at, 'dB')
    const cells = await editCellsToLock(tableClient({ window: [start, end] }), target, anchor)
    expect(cells).toEqual(expect.arrayContaining([
      { detachmentId: 'dA', workDate: '2026-09-10' }, { detachmentId: 'dB', workDate: '2026-09-10' },
    ]))
  })
  it('does not add a row anchored to a different date', async () => {
    const start = row('s1', 'start', START_D.submitted_at, 'dA')
    const later = row('s2', 'start', '2026-09-11T10:00:00.000Z', 'dZ') // 09-11
    const cells = await editCellsToLock(tableClient({ window: [start, later] }), target, anchor)
    expect(cells?.map((c) => c.detachmentId)).not.toContain('dZ')
  })
  it('includes the existing dtr_entries cell detachment', async () => {
    const start = row('s1', 'start', START_D.submitted_at, 'dA')
    const cells = await editCellsToLock(tableClient({ window: [start], dtr: [{ detachment_id: 'dC', work_date: '2026-09-10' }] }), target, anchor)
    expect(cells).toEqual(expect.arrayContaining([{ detachmentId: 'dC', workDate: '2026-09-10' }]))
  })
  it('an End also locks its OWN PHT date under its own detachment (superset of the old own-date rule)', async () => {
    const start = row('s1', 'start', START_D.submitted_at, 'dA')
    const end = row('e1', 'end', END_D1.submitted_at, 'dB') // 08:30 PHT 09-11, anchored to the 09-10 Start
    const cells = await editCellsToLock(
      tableClient({ window: [start, end] }),
      { guard_id: 'g1', type: 'end', detachment_id: 'dB', submitted_at: END_D1.submitted_at },
      { workDate: '2026-09-10', anchorDetachmentId: 'dA' },
    )
    expect(cells).toEqual(expect.arrayContaining([
      { detachmentId: 'dB', workDate: '2026-09-11' }, { detachmentId: 'dA', workDate: '2026-09-10' },
    ]))
  })
  it('a Start adds no extra own-date cell (its anchored date IS its own date)', async () => {
    const start = row('s1', 'start', START_D.submitted_at, 'dA')
    expect(await editCellsToLock(tableClient({ window: [start] }), target, anchor))
      .toEqual([{ detachmentId: 'dA', workDate: '2026-09-10' }])
  })
  it('null when the rows read or the dtr_entries read fails', async () => {
    const start = row('s1', 'start', START_D.submitted_at, 'dA')
    expect(await editCellsToLock(tableClient({ window: [start], dtrError: true }), target, anchor)).toBeNull()
    expect(await editCellsToLock(clientReturning({ data: null, error: { message: 'x' } }).client, target, anchor)).toBeNull()
  })
})

describe('deleteCellsToLock', () => {
  const own = (r: StartEndRow) => ({ workDate: '2026-09-10', anchorDetachmentId: r.detachment_id })
  it('anchors a post-delete neighbour to a predecessor older than the 31-day window', async () => {
    // July Start (unclosed), Sept Start (target), Sept End: deleting the Sept Start re-anchors the End to July.
    const july = row('jul', 'start', '2026-07-01T10:00:00.000Z', 'dJul')
    const sept = row('s1', 'start', START_D.submitted_at, 'd1')
    const end = row('e1', 'end', END_D1.submitted_at, 'd1')
    const cells = await deleteCellsToLock(tableClient({ window: [sept, end], before: [july] }), { ...sept, guard_id: 'g1' }, own(sept))
    expect(cells).toEqual(expect.arrayContaining([{ detachmentId: 'dJul', workDate: '2026-07-01' }]))
  })
  it('adds the existing dtr_entries cell detachment on every touched date, even one no loaded row has a detachment on', async () => {
    const sNull = row('s1', 'start', START_D.submitted_at, null)
    const cells = await deleteCellsToLock(
      tableClient({ window: [sNull], dtr: [{ detachment_id: 'dC', work_date: '2026-09-10' }] }),
      { ...sNull, guard_id: 'g1' }, own(sNull),
    )
    expect(cells).toEqual([{ detachmentId: 'dC', workDate: '2026-09-10' }])
  })
  it('an End also locks its OWN PHT date under its own detachment', async () => {
    const start = row('s1', 'start', START_D.submitted_at, 'dA')
    const end = row('e1', 'end', END_D1.submitted_at, 'dB')
    const cells = await deleteCellsToLock(
      tableClient({ window: [start, end] }), { ...end, guard_id: 'g1' }, { workDate: '2026-09-10', anchorDetachmentId: 'dA' },
    )
    expect(cells).toEqual(expect.arrayContaining([{ detachmentId: 'dB', workDate: '2026-09-11' }]))
  })
  it('null when the dtr_entries read fails', async () => {
    const s = row('s1', 'start', START_D.submitted_at, 'd1')
    expect(await deleteCellsToLock(tableClient({ window: [s], dtrError: true }), { ...s, guard_id: 'g1' }, own(s))).toBeNull()
  })
})

// In-memory guard_soundoffs answering the filters edit-lock sends, compared at MICROSECOND
// precision like Postgres. The sort is stable, so the order of `rows` is the database's tie
// order: each tie test runs in both orders.
const usOf = (iso: string): number => {
  const frac = /\.(\d+)/.exec(iso)?.[1] ?? ''
  return Date.parse(iso.replace(/\.\d+/, '')) * 1000 + Number(frac.slice(0, 6).padEnd(6, '0'))
}
function fakeSoundoffs(rows: StartEndRow[], dtr: { detachment_id: string; work_date: string }[] = []) {
  return {
    from: (table: string) => {
      const preds: ((r: Record<string, string>) => boolean)[] = []
      let ascending: boolean | null = null
      let limit: number | null = null
      let range: [number, number] | null = null
      const b: Record<string, unknown> = {
        select: () => b,
        is: () => b,
        eq: (c: string, v: string) => { if (c !== 'guard_id') preds.push((r) => r[c] === v); return b },
        in: (c: string, vs: string[]) => { if (table !== 'dtr_entries') preds.push((r) => vs.includes(r[c])); return b },
        lt: (c: string, v: string) => { preds.push((r) => usOf(r[c]) < usOf(v)); return b },
        gt: (c: string, v: string) => { preds.push((r) => usOf(r[c]) > usOf(v)); return b },
        lte: (c: string, v: string) => { preds.push((r) => usOf(r[c]) <= usOf(v)); return b },
        gte: (c: string, v: string) => { preds.push((r) => usOf(r[c]) >= usOf(v)); return b },
        order: (_c: string, o: { ascending: boolean }) => { ascending = o.ascending; return b },
        limit: (n: number) => { limit = n; return b },
        range: (from: number, to: number) => { range = [from, to]; return b },
        then: (res: (v: unknown) => unknown) => {
          if (table === 'dtr_entries') return Promise.resolve({ data: dtr, error: null }).then(res)
          let out = (rows as unknown as Record<string, string>[]).filter((r) => preds.every((p) => p(r)))
          if (ascending !== null) {
            const dir = ascending ? 1 : -1
            out = [...out].sort((x, y) => dir * (usOf(x.submitted_at) - usOf(y.submitted_at)))
          }
          if (limit !== null) out = out.slice(0, limit)
          if (range !== null) out = out.slice(range[0], range[1] + 1)
          return Promise.resolve({ data: out, error: null }).then(res)
        },
      }
      return b
    },
  }
}

// SQL side pinned by supabase/tests/soundoff_work_date_ties.test.sql (same TIE_T / NEXT_END instants).
describe('Start/End timestamp ties (R4-B1): every helper agrees with SQL soundoff_work_date', () => {
  // Backfilled Start + End share PHT noon on D = 09-10 (closed); the next End is 08:30 PHT D+1 (open).
  const S = row('s', 'start', TIE_T, 'dS')
  const E = row('e', 'end', TIE_T, 'dE')
  const NEXT = row('n', 'end', NEXT_END, 'd1')
  const nextTarget = { guard_id: 'g1', type: 'end', submitted_at: NEXT_END, detachment_id: 'd1' }
  const orders: [string, StartEndRow[]][] = [['Start first', [S, E, NEXT]], ['End first', [E, S, NEXT]]]

  it.each(orders)('resolveAnchor puts the next End on D, not D+1 (%s)', async (_label, rows) => {
    expect(await resolveAnchor(fakeSoundoffs(rows), nextTarget)).toEqual({ workDate: '2026-09-10', anchorDetachmentId: 'dS' })
  })

  it.each(orders)('editCellsToLock checks the closed day D, so the edit is refused (%s)', async (_label, rows) => {
    const client = fakeSoundoffs(rows)
    const anchor = await resolveAnchor(client, nextTarget)
    const cells = anchor && await editCellsToLock(client, nextTarget, anchor)
    expect(cells).toEqual(expect.arrayContaining([{ detachmentId: 'dS', workDate: '2026-09-10' }]))
    periodLockState.mockReset()
    periodLockState.mockImplementation(async (_c: unknown, _d: string, date: string) => (date === '2026-09-10' ? 'closed' : 'open'))
    expect(await lockStateForOperation(client, cells)).toBe('closed')
  })

  it.each(orders)('a tied pair BEFORE the 31-day window still anchors a window End (%s)', async (_label, base) => {
    // Same shape, shifted 70 days back: the loader must bring both the latest Start and the latest End.
    const shift = (r: StartEndRow) => ({ ...r, submitted_at: new Date(usOf(r.submitted_at) / 1000 - 70 * 86400e3).toISOString() })
    const rows = [shift(base[0]), shift(base[1]), NEXT]
    const loaded = await loadGuardStartEndRows(fakeSoundoffs(rows), 'g1', NEXT_END)
    expect(loaded).not.toBeNull()
    const i = loaded!.findIndex((r) => r.id === 'n')
    expect(anchorAt(loaded!, i)).toEqual({ workDate: '2026-07-02', anchorDetachmentId: 'dS' })
  })

  it.each(orders)('deleting the tied End re-derives D: D is in the lock set (%s)', async (_label, rows) => {
    const client = fakeSoundoffs(rows)
    const target = { ...E, guard_id: 'g1' }
    const anchor = await resolveAnchor(client, target)
    expect(anchor).toEqual({ workDate: '2026-09-10', anchorDetachmentId: 'dE' })
    const cells = await deleteCellsToLock(client, target, anchor!)
    expect(cells).toEqual(expect.arrayContaining([{ detachmentId: 'dS', workDate: '2026-09-10' }, { detachmentId: 'd1', workDate: '2026-09-10' }]))
  })
})

describe('loadDayOffCells (R1-B2)', () => {
  it('returns the store of a live day-off on a rebuilt PHT date (a delete replays it) and ignores other dates / types / null stores', async () => {
    // 09:00 PHT 09-10 is 01:00Z 09-10; 23:30 PHT 09-10 is 15:30Z 09-10; the third is another date
    const { client } = clientReturning({ data: [
      { type: 'day_off', detachment_id: 'dB', submitted_at: '2026-09-10T01:00:00.000Z' },
      { type: 'day_off', detachment_id: null, submitted_at: '2026-09-10T15:30:00.000Z' },
      { type: 'day_off', detachment_id: 'dC', submitted_at: '2026-09-12T01:00:00.000Z' },
      { type: 'start', detachment_id: 'dD', submitted_at: '2026-09-10T02:00:00.000Z' },
    ], error: null })
    expect(await loadDayOffCells(client as never, 'g1', ['2026-09-10'])).toEqual([{ detachmentId: 'dB', workDate: '2026-09-10' }])
  })
  it('reads up to an EXCLUSIVE bound at the next PHT day\'s start, so a day-off in the last 999 microseconds of the final date is still seen (R2-B6)', async () => {
    // the SQL compares the full-microsecond Manila date: 23:59:59.999500 PHT 09-11 is 15:59:59.999500Z, after phtDayBoundsUtc's inclusive 23:59:59.999 bound
    const { client, calls } = clientReturning({ data: [
      { type: 'day_off', detachment_id: 'dB', submitted_at: '2026-09-11T15:59:59.999500+00:00' },
    ], error: null })
    expect(await loadDayOffCells(client as never, 'g1', ['2026-09-10', '2026-09-11'])).toEqual([{ detachmentId: 'dB', workDate: '2026-09-11' }])
    expect(calls[0].gte).toEqual(['submitted_at', '2026-09-09T16:00:00.000Z'])
    expect(calls[0].lt).toEqual(['submitted_at', '2026-09-11T16:00:00.000Z'])
    expect(calls[0].lte).toBeUndefined()
  })
  it('null when the read fails (fail closed)', async () => {
    const { client } = clientReturning({ data: null, error: { message: 'x' } })
    expect(await loadDayOffCells(client as never, 'g1', ['2026-09-10'])).toBeNull()
  })
})

// Staff file a missing End from the DMC grid: the time picked must close the Start of that date.
describe('backfillEndStamp', () => {
  const NOON = '2026-09-10T12:00:00+08:00'
  const NIGHT = row('s1', 'start', '2026-09-10T11:00:00.000Z') // 19:00 PHT 09-10
  const stamp = (rows: StartEndRow[], hours = 12) => backfillEndStamp(rows, '2026-09-10', hours)

  it('keeps noon for a day Start (noon already closes it)', () => {
    expect(stamp([row('s1', 'start', '2026-09-09T23:00:00.000Z')])).toBe(NOON) // 07:00 PHT 09-10
  })

  it('lands at Start + hours for a night Start, so the duty closes and the worked hours stay true', () => {
    expect(stamp([NIGHT])).toBe('2026-09-10T23:00:00.000000Z')
  })

  it('stays before a later Start, so the End closes the night Start and not the next one', () => {
    const next = row('s2', 'start', '2026-09-10T22:00:00.000Z') // 06:00 PHT 09-11
    expect(stamp([NIGHT, next])).toBe('2026-09-10T21:59:59.000000Z')
  })

  it('keeps noon when the night Start is already closed (no second End moved onto it)', () => {
    expect(stamp([NIGHT, row('e1', 'end', '2026-09-10T23:00:00.000Z')])).toBe(NOON)
  })

  it('lands after the Start with 0 hours (a tied End would not close it)', () => {
    expect(stamp([NIGHT], 0)).toBe('2026-09-10T11:01:00.000000Z')
  })

  // Noon + hours would be a believable clock time and could mark an ordinary staff-filed day shift as an extension.
  it('closes a Start stamped at exactly noon (no recorded time) a minute later, never at noon + hours', () => {
    expect(stamp([row('s1', 'start', NOON)], 8)).toBe('2026-09-10T04:01:00.000000Z') // 12:01 PHT
  })
})
