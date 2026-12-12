import fs from 'node:fs'
import { describe, it, expect } from 'vitest'
import { OPEN_RBTD_STATUSES, isOneOpenRbtdViolation, getPendingRbtdForGuard, getPendingRbtdsForGuards, getLatestRbtdsForGuards, rbtdStatusShortLabel } from './links'

// Minimal chainable PostgREST stub. Each call records the final filter and
// returns the canned rows the test seeded for that movement_type/status query.
// _movementType is only set when .eq('movement_type', ...) is called, so if
// the production code omits that filter, _movementType stays undefined and no
// rows match — the test will fail, catching the regression.
function stubClient(rows: any[]) {
  const calls: any = { in: null, eqStatus: null }
  const builder: any = {
    _rows: rows,
    from() { return builder },
    select() { return builder },
    eq(col: string, val: string) {
      if (col === 'review_status') calls.eqStatus = val
      if (col === 'guard_id') builder._lastGuard = val
      if (col === 'movement_type') builder._movementType = val
      return builder
    },
    in(col: string, vals: string[]) { calls.in = { col, vals }; builder._inVals = vals; return builder },
    order() { return builder },
    limit() { return builder },
    async maybeSingle() {
      const r = builder._rows.find((x: any) =>
        x.guard_id === builder._lastGuard &&
        x.movement_type === builder._movementType,
      )
      return { data: r ?? null }
    },
    then(resolve: any) {
      // batch path: resolve to { data } when awaited directly
      const set = new Set(builder._inVals ?? [])
      return Promise.resolve({
        data: builder._rows.filter((x: any) =>
          set.has(x.guard_id) &&
          x.movement_type === builder._movementType,
        ),
      }).then(resolve)
    },
  }
  return { builder, calls }
}

describe('getPendingRbtdForGuard', () => {
  it('returns the open RBTD for a guard', async () => {
    const { builder } = stubClient([{ id: 'm1', guard_id: 'g1', review_status: 'pending', movement_type: 'request_back_to_duty' }])
    const r = await getPendingRbtdForGuard(builder, 'g1')
    expect(r).toEqual({ ok: true, rbtd: { id: 'm1', reviewStatus: 'pending' } })
  })
  it('returns null for empty guardId', async () => {
    const { builder } = stubClient([])
    expect(await getPendingRbtdForGuard(builder, '')).toEqual({ ok: true, rbtd: null })
  })
})

describe('getPendingRbtdsForGuards', () => {
  it('maps guardId → pending RBTD, deduping and skipping blanks', async () => {
    const { builder } = stubClient([
      { id: 'm1', guard_id: 'g1', review_status: 'flagged', movement_type: 'request_back_to_duty' },
      { id: 'm2', guard_id: 'g2', review_status: 'approved_back_to_duty', movement_type: 'request_back_to_duty' },
    ])
    const map = await getPendingRbtdsForGuards(builder, ['g1', 'g2', 'g1', ''])
    expect(map.get('g1')).toEqual({ id: 'm1', reviewStatus: 'flagged' })
    expect(map.get('g2')).toEqual({ id: 'm2', reviewStatus: 'approved_back_to_duty' })
    expect(map.size).toBe(2)
  })
  it('returns empty map for empty input', async () => {
    const { builder } = stubClient([])
    expect((await getPendingRbtdsForGuards(builder, [])).size).toBe(0)
  })
  it('throws when the read fails, never an empty map (a guard with an open request would show none)', async () => {
    const { builder } = stubClient([])
    builder.then = (resolve: any) => resolve({ data: null, error: { message: 'boom' } })
    await expect(getPendingRbtdsForGuards(builder, ['g1'])).rejects.toThrow('boom')
  })
})

describe('getLatestRbtdsForGuards', () => {
  it('keeps only the first (latest-ordered) RBTD per guard', async () => {
    // Stub returns rows in seeded order; seed is newest-first (matching the real
    // query's ORDER BY effective_date DESC), so this test verifies the
    // "first-seen wins" dedupe loop, not the DB sort.
    const { builder } = stubClient([
      { id: 'm1', guard_id: 'g1', review_status: 'back_to_duty', effective_date: '2026-06-02', movement_type: 'request_back_to_duty' },
      { id: 'm0', guard_id: 'g1', review_status: 'cancelled', effective_date: '2026-05-01', movement_type: 'request_back_to_duty' },
    ])
    const map = await getLatestRbtdsForGuards(builder, ['g1'])
    expect(map.get('g1')).toEqual({ id: 'm1', reviewStatus: 'back_to_duty' })
    expect(map.size).toBe(1)
  })
  it('throws when the read fails, never an empty map (a closed case would lose its back-to-duty request link)', async () => {
    const { builder } = stubClient([])
    builder.then = (resolve: any) => resolve({ data: null, error: { message: 'boom' } })
    await expect(getLatestRbtdsForGuards(builder, ['g1'])).rejects.toThrow('boom')
  })
})

describe('rbtdStatusShortLabel', () => {
  it('explains what each open RBTD status is waiting on', () => {
    expect(rbtdStatusShortLabel('pending')).toBe('RBTD — awaiting approval')
    expect(rbtdStatusShortLabel('flagged')).toBe('RBTD flagged — awaiting approval')
    expect(rbtdStatusShortLabel('approved_back_to_duty')).toBe('RBTD approved — awaiting AO')
  })
  it('labels a completed return', () => {
    expect(rbtdStatusShortLabel('back_to_duty')).toBe('RBTD — returned to duty')
  })
  it('falls back to a humanized raw status', () => {
    expect(rbtdStatusShortLabel('cancelled')).toBe('RBTD (cancelled)')
  })
})

describe('one open back-to-duty request per guard (#2609 PR 3a)', () => {
  // Catches the app's open list and the unique index's WHERE list drifting apart: the pre-check would then allow what the index refuses, or the reverse.
  it('OPEN_RBTD_STATUSES equals the statuses of the migration index predicate, needs_review included', () => {
    const sql = fs.readFileSync('supabase/migrations/20270115100300_gm_one_open_rbtd_per_guard.sql', 'utf8')
    const create = sql.slice(sql.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS gmr_one_open_rbtd_per_guard'))
    const list = create.match(/review_status IN \(([^)]*)\)/)?.[1] ?? ''
    const fromSql = [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1])
    expect([...OPEN_RBTD_STATUSES].sort()).toEqual(fromSql.sort())
    expect(OPEN_RBTD_STATUSES).toContain('needs_review')
  })
  // Catches a read error reading as "no open request" (fails OPEN): the filing would go ahead on an unproven check.
  it('a read error fails closed: { ok: false }, never "none"', async () => {
    const chain: any = {}
    for (const m of ['select', 'eq', 'in', 'limit']) chain[m] = () => chain
    chain.maybeSingle = async () => ({ data: null, error: { message: 'boom' } })
    expect(await getPendingRbtdForGuard({ from: () => chain }, 'g1')).toEqual({ ok: false })
  })
  it('a possible duplicate (needs_review) has its own pill label', () => {
    expect(rbtdStatusShortLabel('needs_review')).toBe('RBTD — possible duplicate, awaiting review')
  })
  it('isOneOpenRbtdViolation: only a 23505 naming the index (message or details)', () => {
    expect(isOneOpenRbtdViolation({ code: '23505', message: 'duplicate key value violates unique constraint "gmr_one_open_rbtd_per_guard"' })).toBe(true)
    expect(isOneOpenRbtdViolation({ code: '23505', message: 'x', details: 'Key (guard_id)=(g) in gmr_one_open_rbtd_per_guard' })).toBe(true)
    expect(isOneOpenRbtdViolation({ code: '23505', message: 'duplicate key value violates unique constraint "other_idx"' })).toBe(false)
    expect(isOneOpenRbtdViolation({ code: '23503', message: 'gmr_one_open_rbtd_per_guard' })).toBe(false)
  })
})
