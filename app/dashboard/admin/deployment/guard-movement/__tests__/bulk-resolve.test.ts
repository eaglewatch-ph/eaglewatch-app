import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import { GM_ALL_STATUSES, GM_OPEN_STATUSES, parseGmFilter, serializeGmFilter } from '@/lib/movements/queue-filter'

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  resolveGuardSearch: vi.fn(),
  createClient: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.gate }))
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))
vi.mock('@/lib/movements/guard-search', async (orig) => ({
  ...(await orig<typeof import('@/lib/movements/guard-search')>()),
  resolveGuardSearch: mocks.resolveGuardSearch,
}))

import { recountGmSelection, resolveGmSelection } from '../bulk-resolve'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import {
  ROSTER_IMPORT_NOTES_PREFIX,
  SYSTEM_FILED_AO_PRINT_REFUSAL,
  SYSTEM_FILED_IMPORT_RETURN_REFUSAL,
} from '@/lib/movements/system-filed'
import {
  GM_IDS_MODE_MAX,
  GM_IDS_TOO_MANY_ERROR,
  readGmRows,
  resolveGmRows,
} from '@/lib/movements/resolve-selection'

type DbRow = {
  id: string
  review_status: string
  movement_type: string
  rbtd_is_discipline_case?: boolean | null
  submitted_by?: string | null
  notes?: string | null
  guard_full_name?: string | null
}

/** A fake supabase whose view query supports the chain the resolver uses. Filter mode
 *  reads `readRows(status)` per `.eq('review_status', s)`; ids mode reads `byId`. */
function fakeDb(opts: {
  readRows?: (status: string, call: number) => DbRow[]
  byId?: DbRow[]
  failOn?: (status: string | null) => boolean
}) {
  const log = { queries: 0, statuses: [] as string[], orders: [] as string[], inChunks: [] as string[][], ranges: 0, cols: [] as string[] }
  const statusCalls: Record<string, number> = {}
  const db = {
    from(table: string) {
      if (table !== 'v_guard_movement_queue') throw new Error(`unexpected table ${table}`)
      log.queries++
      let status: string | null = null
      let chunk: string[] | null = null
      const q: Record<string, unknown> = {}
      for (const m of ['gte', 'lte', 'is', 'or', 'neq']) q[m] = () => q
      q.select = (cols: string) => {
        log.cols.push(cols)
        return q
      }
      q.eq = (col: string, v: string) => {
        if (col === 'review_status') status = v
        return q
      }
      q.in = (_col: string, c: string[]) => {
        chunk = c
        log.inChunks.push(c)
        return q
      }
      q.order = (col: string) => {
        log.orders.push(col)
        return q
      }
      q.range = async (from: number, to: number) => {
        log.ranges++
        if (opts.failOn?.(status)) return { data: null, error: { message: 'boom', code: 'XX000' } }
        let rows: DbRow[]
        if (chunk) rows = (opts.byId ?? []).filter((r) => chunk!.includes(r.id))
        else {
          log.statuses.push(status!)
          statusCalls[status!] = (statusCalls[status!] ?? 0) + 1
          rows = opts.readRows?.(status!, statusCalls[status!]) ?? []
        }
        rows = [...rows].sort((a, b) => (a.id < b.id ? -1 : 1))
        return { data: rows.slice(from, to + 1), error: null }
      }
      return q
    },
  }
  return { db, log }
}

const mk = (n: number, over: Partial<DbRow> = {}, prefix = 'p'): DbRow[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${String(i).padStart(5, '0')}`,
    review_status: 'pending',
    movement_type: 'assignment_order',
    rbtd_is_discipline_case: false,
    guard_full_name: `Guard ${i}`,
    ...over,
  }))

const byStatus = (all: DbRow[]) => (status: string) => all.filter((r) => r.review_status === status)

const filterSel = (excludedIds: string[] = []): BulkSelection => ({
  mode: 'filter',
  filter: serializeGmFilter(parseGmFilter({}, '2026-10-09')),
  excludedIds,
})

beforeEach(() => {
  mocks.gate.mockReset().mockResolvedValue({ ok: true })
  mocks.resolveGuardSearch.mockReset().mockResolvedValue({ tokens: [], codeIds: [] })
  mocks.createClient.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

describe('ids mode', () => {
  it('reads those ids through the view and splits eligible / skipped', async () => {
    const rows: DbRow[] = [
      { id: 'a', review_status: 'pending', movement_type: 'assignment_order', guard_full_name: 'Ann' },
      { id: 'b', review_status: 'pending', movement_type: 'request_back_to_duty', guard_full_name: 'Bo' },
      { id: 'c', review_status: 'flagged', movement_type: 'assignment_order', guard_full_name: null },
    ]
    const { db, log } = fakeDb({ byId: rows })
    const r = await resolveGmRows(db, { mode: 'ids', ids: ['a', 'b', 'c', 'a'] }, 'acknowledge')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.matched).toBe(3)
    expect(r.eligible.map((x) => x.id)).toEqual(['a'])
    expect(r.eligible[0]).toMatchObject({ fromStatus: 'pending', label: 'Ann' })
    expect(r.skipped.map((x) => [x.id, x.status])).toEqual([['b', 'pending'], ['c', 'flagged']])
    expect(r.skipped[0].label).toBe('Bo')
    expect(r.skipped[1].label).toBeUndefined()
    expect(log.inChunks).toEqual([['a', 'b', 'c']]) // deduped, chunked .in()
    expect(log.orders).toContain('id') // unique tiebreak
  })

  it('an id that no longer exists is a skipped "No longer found" row with a null status (never silently dropped)', async () => {
    const { db } = fakeDb({ byId: [{ id: 'a', review_status: 'pending', movement_type: 'assignment_order' }] })
    const r = await resolveGmRows(db, { mode: 'ids', ids: ['a', 'gone', 'gone2', 'gone'] }, 'acknowledge')
    expect(r.ok && r.eligible.map((x) => x.id)).toEqual(['a'])
    expect(r.ok && r.skipped).toEqual([
      { id: 'gone', reason: 'No longer found', status: null },
      { id: 'gone2', reason: 'No longer found', status: null },
    ])
    expect(r.ok && r.matched).toBe(1)
  })

  it('every requested id missing: nothing eligible, all skipped (a run can never read as a clean success)', async () => {
    const { db } = fakeDb({ byId: [] })
    const r = await resolveGmRows(db, { mode: 'ids', ids: ['x', 'y'] }, 'acknowledge')
    expect(r.ok && r.eligible).toEqual([])
    expect(r.ok && r.skipped.map((s) => s.id)).toEqual(['x', 'y'])
  })

  it('splits more than one chunk into several .in() calls (never 100+ ids in one)', async () => {
    const rows = mk(120)
    const { db, log } = fakeDb({ byId: rows })
    const r = await resolveGmRows(db, { mode: 'ids', ids: rows.map((x) => x.id) }, 'acknowledge')
    expect(r.ok && r.eligible.length).toBe(120)
    expect(log.inChunks.every((c) => c.length <= 50)).toBe(true)
    expect(log.inChunks.length).toBe(3)
  })

  it('refuses more than GM_IDS_MODE_MAX ids before any query; exactly the max is read', async () => {
    const over = Array.from({ length: GM_IDS_MODE_MAX + 1 }, (_, i) => `i${i}`)
    const { db, log } = fakeDb({ byId: [] })
    expect(await readGmRows(db, { mode: 'ids', ids: over })).toEqual({ ok: false, error: GM_IDS_TOO_MANY_ERROR })
    expect(log.queries).toBe(0)
    const okRes = await readGmRows(db, { mode: 'ids', ids: over.slice(0, GM_IDS_MODE_MAX) })
    expect(okRes.ok).toBe(true)
    expect(GM_IDS_MODE_MAX).toBeLessThan(5000)
  })

  it('a failed read is an error, never a short list', async () => {
    const { db } = fakeDb({ byId: mk(3), failOn: () => true })
    const r = await resolveGmRows(db, { mode: 'ids', ids: ['p00000'] }, 'acknowledge')
    expect(r).toEqual({ ok: false, error: 'Could not read the movements. Try again.' })
  })
})

describe('filter mode', () => {
  it('queries every rendered section (not back_to_duty), paged by id, minus exclusions', async () => {
    const all = [
      ...mk(3, { review_status: 'pending' }, 'p'),
      ...mk(2, { review_status: 'flagged' }, 'f'),
      ...mk(1, { review_status: 'deployed' }, 'd'),
    ]
    const { db, log } = fakeDb({ readRows: byStatus(all) })
    const r = await resolveGmRows(db, filterSel(['p00001', 'not-matching-any-more']), 'acknowledge')
    expect([...new Set(log.statuses)]).toEqual([...GM_ALL_STATUSES])
    expect(log.statuses).not.toContain('back_to_duty')
    expect(log.orders.length).toBeGreaterThanOrEqual(GM_ALL_STATUSES.length) // every section read is ordered...
    expect(log.orders.every((c) => c === 'id')).toBe(true) // ...by the unique id tiebreak
    expect(r.ok && r.matched).toBe(5) // 6 matching minus the one excluded that still matches
    expect(r.ok && r.eligible.map((x) => x.id)).toEqual(['p00000', 'p00002'])
    expect(r.ok && r.skipped.map((x) => x.id).sort()).toEqual(['d00000', 'f00000', 'f00001'])
  })

  // Catches: a select-all (then Cancel / Acknowledge) silently covering 98 folded acknowledged rows.
  it("scope 'open' reads only the open statuses; without it every status is read", async () => {
    const all = [...mk(2, { review_status: 'pending' }, 'p'), ...mk(3, { review_status: 'acknowledged' }, 'a'), ...mk(1, { review_status: 'approved_back_to_duty' }, 'r')]
    const open = fakeDb({ readRows: byStatus(all) })
    const sel = { ...filterSel(), filter: { ...serializeGmFilter(parseGmFilter({}, '2026-10-09')), scope: 'open' } } as BulkSelection
    const r = await readGmRows(open.db, sel)
    expect([...new Set(open.log.statuses)].sort()).toEqual([...GM_OPEN_STATUSES].sort())
    expect(r.ok && r.rows.map((x) => x.id).sort()).toEqual(['p00000', 'p00001', 'r00000'])
    const everything = fakeDb({ readRows: byStatus(all) })
    await readGmRows(everything.db, filterSel())
    expect([...new Set(everything.log.statuses)]).toEqual([...GM_ALL_STATUSES])
  })

  it('pages each section to exhaustion past the 1,000-row response cap', async () => {
    const all = mk(1500, { review_status: 'cancelled' })
    const { db, log } = fakeDb({ readRows: byStatus(all) })
    expect(await resolveGmRows(db, filterSel(), 'print')).toMatchObject({ ok: false, error: 'Too many rows (1500). Refine the filter to ≤ 200.' })
    const read = await readGmRows(db, filterSel())
    expect(read.ok && read.rows.length).toBe(1500)
    expect(log.ranges).toBeGreaterThan(9)
  })

  it('exclusions are subtracted BEFORE the cap: 202 eligible, one excluded -> 201 -> over-cap error', async () => {
    const all = mk(202)
    const { db } = fakeDb({ readRows: byStatus(all) })
    const r = await resolveGmRows(db, filterSel(['p00000']), 'acknowledge')
    expect(r).toEqual({ ok: false, error: 'Too many rows (201). Refine the filter to ≤ 200.' })
  })

  it('an exclusion that sits AFTER the first 201 rows read is still subtracted', async () => {
    const all = mk(202)
    const { db } = fakeDb({ readRows: byStatus(all) })
    // exclude two late ids -> 200 eligible -> ok (a truncated read would never have seen them)
    const r = await resolveGmRows(db, filterSel(['p00201', 'p00200']), 'acknowledge')
    expect(r.ok && r.eligible.length).toBe(200)
    expect(r.ok && r.matched).toBe(200)
  })

  it('the cap counts ELIGIBLE rows: 201 eligible -> error; 900 matching of which 40 eligible -> ok', async () => {
    const over = fakeDb({ readRows: byStatus(mk(201)) })
    expect(await resolveGmRows(over.db, filterSel(), 'acknowledge')).toEqual({
      ok: false,
      error: 'Too many rows (201). Refine the filter to ≤ 200.',
    })
    const all = [...mk(40, {}, 'a'), ...mk(860, { review_status: 'deployed' }, 'd')]
    const { db } = fakeDb({ readRows: byStatus(all) })
    const r = await resolveGmRows(db, filterSel(), 'acknowledge')
    expect(r.ok && [r.matched, r.eligible.length, r.skipped.length]).toEqual([900, 40, 860])
  })

  it('print: 250 matching rows, 3 printable AOs (deployed + void + acknowledged) -> 3 eligible', async () => {
    const all = [
      ...mk(247, { movement_type: 'request_back_to_duty' }, 'r'),
      { id: 'x1', review_status: 'deployed', movement_type: 'assignment_order' },
      { id: 'x2', review_status: 'cancelled', movement_type: 'assignment_order' },
      { id: 'x3', review_status: 'acknowledged', movement_type: 'assignment_order' },
    ]
    const { db } = fakeDb({ readRows: byStatus(all) })
    const r = await resolveGmRows(db, filterSel(), 'print')
    expect(r.ok && r.eligible.map((x) => x.id).sort()).toEqual(['x1', 'x2', 'x3'])
    expect(r.ok && r.matched).toBe(250)
  })

  it('read ceiling is checked on RAW rows: 5,002 matching + an early exclusion + the only eligible row last -> refuse', async () => {
    const all = [...mk(5001, { review_status: 'deployed' }, 'd'), { id: 'zz-last', review_status: 'pending', movement_type: 'assignment_order' }]
    // 5,002 raw rows. d00000 excluded (post-exclusion count would be 5,001 — still over, so also exclude 2 more
    // to prove the ceiling is NOT compared against the post-exclusion count).
    const { db } = fakeDb({ readRows: byStatus(all) })
    const r = await resolveGmRows(db, filterSel(['d00000', 'd00001', 'd00002']), 'acknowledge')
    expect(r).toEqual({ ok: false, error: 'Too many movements match (more than 5,000). Refine the filter.' })
  })

  it('exactly 5,000 raw rows with one excluded -> ok, matched 4999', async () => {
    const all = mk(5000, { review_status: 'deployed' }, 'd')
    const { db } = fakeDb({ readRows: byStatus(all) })
    const r = await readGmRows(db, filterSel(['d00000']))
    expect(r.ok && r.rows.length).toBe(4999)
  })

  it('the ceiling stops reading: once raw rows exceed it, no further section is queried', async () => {
    const all = mk(5200, { review_status: 'pending' })
    const { db, log } = fakeDb({ readRows: byStatus(all) })
    const r = await readGmRows(db, filterSel())
    expect(r.ok).toBe(false)
    expect([...new Set(log.statuses)]).toEqual(['pending']) // only the first section was read
  })

  it('one row per id, the LATER read wins (a row moved between two section reads)', async () => {
    const moved = { id: 'm1', movement_type: 'assignment_order', guard_full_name: 'Moved' }
    const { db } = fakeDb({
      readRows: (status) => {
        if (status === 'pending') return [{ ...moved, review_status: 'pending' }]
        if (status === 'flagged') return [{ ...moved, review_status: 'flagged' }]
        return []
      },
    })
    const r = await resolveGmRows(db, filterSel(), 'acknowledge')
    expect(r.ok && r.matched).toBe(1)
    expect(r.ok && r.eligible).toEqual([]) // flagged now: Acknowledge skips it
    expect(r.ok && r.skipped).toEqual([
      { id: 'm1', reason: 'Not available from Flagged.', status: 'flagged', label: 'Moved' },
    ])
    expect(await readGmRows(db, filterSel())).toMatchObject({ ok: true, rows: [expect.objectContaining({ id: 'm1', review_status: 'flagged' })] })
    const p = await resolveGmRows(db, filterSel(), 'print')
    expect(p.ok && p.eligible.map((x) => x.id)).toEqual(['m1']) // listed once
  })

  it('the raw-read ceiling still counts both copies of a moved row', async () => {
    const all = [...mk(2500, { review_status: 'pending' }, 'a')]
    const { db } = fakeDb({
      readRows: (status) =>
        status === 'pending' ? all : status === 'flagged' ? all.map((x) => ({ ...x, review_status: 'flagged' })) : status === 'acknowledged' ? mk(1, { review_status: 'acknowledged' }, 'k') : [],
    })
    const r = await readGmRows(db, filterSel())
    expect(r).toEqual({ ok: false, error: 'Too many movements match (more than 5,000). Refine the filter.' })
  })

  it('a failed page read is an error, never a short list', async () => {
    const { db } = fakeDb({ readRows: byStatus(mk(3)), failOn: (s) => s === 'flagged' })
    const r = await resolveGmRows(db, filterSel(), 'acknowledge')
    expect(r).toEqual({ ok: false, error: 'Could not read the movements. Try again.' })
  })

  it('a malformed filter is refused', async () => {
    const { db, log } = fakeDb({})
    const r = await resolveGmRows(db, { mode: 'filter', filter: { type: 'all' }, excludedIds: [] }, 'acknowledge')
    expect(r).toEqual({ ok: false, error: 'Invalid filter' })
    expect(log.queries).toBe(0)
  })

  it('rejects a malformed selection shape (it came from a client)', async () => {
    const { db, log } = fakeDb({})
    for (const bad of [null, {}, { mode: 'ids', ids: 'x' }, { mode: 'filter', filter: serializeGmFilter(parseGmFilter({}, '2026-10-09')), excludedIds: 'x' }]) {
      const r = await resolveGmRows(db, bad as never, 'acknowledge')
      expect(r).toEqual({ ok: false, error: 'Invalid selection' })
    }
    expect(log.queries).toBe(0)
  })

  it('guard search fails closed: no movement query after the lookup rejects', async () => {
    mocks.resolveGuardSearch.mockRejectedValue(new Error('Guard search failed'))
    const { db, log } = fakeDb({ readRows: byStatus(mk(3)) })
    expect(await resolveGmRows(db, filterSel(), 'acknowledge')).toEqual({
      ok: false,
      error: 'Could not read the movements. Try again.',
    })
    expect(log.queries).toBe(0)
  })
})

describe('recountGmSelection is count-only', () => {
  it('201 deployed + 1 pending AO: recount 202; Acknowledge resolves 1 eligible + 201 skipped; print is over the cap', async () => {
    const all = [...mk(201, { review_status: 'deployed' }, 'd'), ...mk(1, {}, 'p')]
    const { db } = fakeDb({ readRows: byStatus(all) })
    mocks.createClient.mockResolvedValue(db)
    expect(await recountGmSelection(filterSel())).toBe(202)
    const ack = await resolveGmRows(db, filterSel(), 'acknowledge')
    expect(ack.ok && [ack.eligible.length, ack.skipped.length]).toEqual([1, 201])
    expect(await resolveGmRows(db, filterSel(), 'print')).toEqual({
      ok: false,
      error: 'Too many rows (202). Refine the filter to ≤ 200.',
    })
  })

  it('counts a moved row once', async () => {
    const m = { id: 'm1', movement_type: 'assignment_order' }
    const { db } = fakeDb({
      readRows: (s) => (s === 'pending' ? [{ ...m, review_status: 'pending' }] : s === 'flagged' ? [{ ...m, review_status: 'flagged' }] : []),
    })
    mocks.createClient.mockResolvedValue(db)
    expect(await recountGmSelection(filterSel())).toBe(1)
  })

  it('throws when the guard search fails (fail-closed dialog) and issues no movement query', async () => {
    mocks.resolveGuardSearch.mockRejectedValue(new Error('Guard search failed'))
    const { db, log } = fakeDb({})
    mocks.createClient.mockResolvedValue(db)
    await expect(recountGmSelection(filterSel())).rejects.toThrow('Could not read the movements. Try again.')
    expect(log.queries).toBe(0)
  })

  it('the read ceiling is RETURNED as { error } (a thrown message never reaches the dialog)', async () => {
    const { db } = fakeDb({ readRows: byStatus(mk(5001, { review_status: 'deployed' })) })
    mocks.createClient.mockResolvedValue(db)
    expect(await recountGmSelection(filterSel())).toEqual({ error: 'Too many movements match (more than 5,000). Refine the filter.' })
  })

  it('too many ids and a malformed filter are returned as { error } too; a transient read failure still throws (Retry)', async () => {
    const { db } = fakeDb({})
    mocks.createClient.mockResolvedValue(db)
    const ids = Array.from({ length: 251 }, (_, i) => `i${i}`)
    expect(await recountGmSelection({ mode: 'ids', ids })).toEqual({ error: 'Too many rows selected. Refine the selection.' })
    expect(await recountGmSelection({ mode: 'filter', filter: { nope: 1 }, excludedIds: [] })).toEqual({ error: 'Invalid filter' })
    mocks.resolveGuardSearch.mockRejectedValue(new Error('Guard search failed'))
    await expect(recountGmSelection(filterSel())).rejects.toThrow('Could not read the movements. Try again.')
  })
})

describe('the server actions are gated', () => {
  it('resolveGmSelection: denied -> { ok:false } and no client / query', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'No access' })
    expect(await resolveGmSelection({ selection: filterSel(), action: 'acknowledge' })).toEqual({ ok: false, error: 'No access' })
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  it('recountGmSelection: denied -> throws, no client', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'No access' })
    await expect(recountGmSelection(filterSel())).rejects.toThrow('No access')
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  it('resolveGmSelection: allowed -> resolves', async () => {
    const { db } = fakeDb({ readRows: byStatus(mk(2)) })
    mocks.createClient.mockResolvedValue(db)
    const r = await resolveGmSelection({ selection: filterSel(), action: 'acknowledge' })
    expect(r.ok && r.eligible.length).toBe(2)
    expect(mocks.gate).toHaveBeenCalledWith('deployment', expect.any(String))
  })

  it('an unknown action is refused before any query', async () => {
    expect(await resolveGmSelection({ selection: filterSel(), action: 'nuke' as never })).toEqual({
      ok: false,
      error: 'Unsupported bulk action.',
    })
    expect(mocks.createClient).not.toHaveBeenCalled()
  })
})

describe('system-filed rows in a print run ([X1])', () => {
  const importReturn: DbRow = {
    id: 'sf1', review_status: 'acknowledged', movement_type: 'assignment_order', rbtd_is_discipline_case: false,
    submitted_by: SYSTEM_ACTOR_ID, notes: `${ROSTER_IMPORT_NOTES_PREFIX} (returned to duty)`, guard_full_name: 'RITA R',
  }
  const personAo: DbRow = {
    id: 'ao1', review_status: 'deployed', movement_type: 'assignment_order', rbtd_is_discipline_case: false,
    submitted_by: 'user-1', notes: 'Posted to Alpha', guard_full_name: 'AL A',
  }

  it('both reads select the filer columns the rule keys on', async () => {
    const ids = fakeDb({ byId: [personAo] })
    await resolveGmRows(ids.db, { mode: 'ids', ids: ['ao1'] }, 'print')
    const sel = fakeDb({ readRows: byStatus([]) })
    await resolveGmRows(sel.db, filterSel(), 'print')
    for (const cols of [...ids.log.cols, ...sel.log.cols]) {
      expect(cols).toMatch(/\bsubmitted_by\b/)
      expect(cols).toMatch(/\bnotes\b/)
    }
    expect(ids.log.cols.length).toBeGreaterThan(0)
  })

  it('print skips a roster-import return with the fixed reason and counts it in skipped', async () => {
    const { db } = fakeDb({ byId: [personAo, importReturn] })
    const r = await resolveGmRows(db, { mode: 'ids', ids: ['ao1', 'sf1'] }, 'print')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.eligible.map((e) => e.id)).toEqual(['ao1'])
    expect(r.skipped).toEqual([
      { id: 'sf1', reason: SYSTEM_FILED_AO_PRINT_REFUSAL, status: 'acknowledged', label: 'RITA R' },
    ])
  })

  it('the four transitions skip it too, in a select-all run', async () => {
    for (const action of ['acknowledge', 'approve_rbtd', 'flag', 'cancel'] as const) {
      const { db } = fakeDb({ readRows: byStatus([{ ...importReturn, review_status: 'pending' }]) })
      const r = await resolveGmRows(db, filterSel(), action)
      expect(r.ok).toBe(true)
      if (!r.ok) continue
      expect(r.eligible).toEqual([])
      expect(r.skipped.map((s) => s.reason)).toEqual([SYSTEM_FILED_IMPORT_RETURN_REFUSAL])
    }
  })
})
