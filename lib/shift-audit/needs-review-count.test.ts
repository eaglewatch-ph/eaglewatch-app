import { describe, expect, it } from 'vitest'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { countShiftChangesNeedingReview } from './needs-review-count'
import { SHIFT_FEED_SCAN_CAP, parseShiftFeedFilters } from './shift-change-feed'
import { loadShiftChangeFeed } from '@/app/dashboard/admin/clients/idof/(hub)/shift-changes/load-shift-changes'

const TODAY = '2026-10-14'

type Call = { table: string; op: string; args: unknown[] }

/** Minimal PostgREST stand-in: a thenable builder that honours .range() and .in(), and records every call. */
function fakeDb(tables: Record<string, Record<string, unknown>[]>, failTable?: string) {
  const calls: Call[] = []
  return {
    calls,
    from(table: string) {
      let from = 0
      let to = 999
      let inFilter: [string, string[]] | null = null
      const b: Record<string, unknown> = {}
      for (const op of ['select', 'gte', 'lte', 'order', 'overlaps', 'limit']) {
        b[op] = (...args: unknown[]) => { calls.push({ table, op, args }); return b }
      }
      b.in = (...args: unknown[]) => { calls.push({ table, op: 'in', args }); inFilter = [args[0] as string, args[1] as string[]]; return b }
      b.range = (f: number, t: number) => { from = f; to = t; return b }
      b.then = (resolve: (v: unknown) => unknown) => {
        if (table === failTable) return Promise.resolve({ data: null, error: { message: 'boom', code: 'XX000' } }).then(resolve)
        let rows = tables[table] ?? []
        if (inFilter) rows = rows.filter((r) => inFilter![1].includes(r[inFilter![0]] as string))
        return Promise.resolve({ data: rows.slice(from, to + 1), error: null }).then(resolve)
      }
      return b
    },
  }
}

const audit = [
  { id: 'a1', changed_by: 'sa1' },   // SA, unreviewed        -> counts
  { id: 'a2', changed_by: 'sa1' },   // SA, reviewed          -> no
  { id: 'a3', changed_by: 'ad1' },   // admin                 -> no
  { id: 'a4', changed_by: null },    // system                -> no
  { id: 'a5', changed_by: 'ghost' }, // no profile = unknown  -> counts
]
const profiles = [{ id: 'sa1', roles: ['sa'] }, { id: 'ad1', roles: ['admin'] }]

describe('countShiftChangesNeedingReview', () => {
  it('counts unreviewed SA and unknown-account changes only (same rule as the page)', async () => {
    const db = fakeDb({
      detachment_shift_audit: audit,
      detachment_shift_audit_reviews: [{ audit_id: 'a2' }],
      profiles,
    })
    expect(await countShiftChangesNeedingReview(db, TODAY)).toEqual({ count: 2, truncated: false })
  })

  it('reads only ids (no JSON rows, no detachments, no employees)', async () => {
    const db = fakeDb({ detachment_shift_audit: audit, profiles })
    await countShiftChangesNeedingReview(db, TODAY)
    expect(new Set(db.calls.map((c) => c.table))).toEqual(new Set(['detachment_shift_audit', 'detachment_shift_audit_reviews', 'profiles']))
    const sel = db.calls.find((c) => c.table === 'detachment_shift_audit' && c.op === 'select')
    expect(sel?.args[0]).toBe('id, changed_by')
    const prof = db.calls.find((c) => c.table === 'profiles' && c.op === 'select')
    expect(prof?.args[0]).toBe('id, roles')
  })

  it('reads the same window as the page loader: changed_at gte/lte and reviewed_at gte from parseShiftFeedFilters({}, today)', async () => {
    const f = parseShiftFeedFilters({}, TODAY)
    const { gteUtc } = phtDayBoundsUtc(f.from)
    const { lteUtc } = phtDayBoundsUtc(f.to)
    const db = fakeDb({ detachment_shift_audit: audit, profiles })
    await countShiftChangesNeedingReview(db, TODAY)
    const on = (table: string, op: string) => db.calls.filter((c) => c.table === table && c.op === op).map((c) => c.args)
    expect(on('detachment_shift_audit', 'gte')).toEqual([['changed_at', gteUtc]])
    expect(on('detachment_shift_audit', 'lte')).toEqual([['changed_at', lteUtc]])
    // The page loader bounds reviews below only (a review is never older than its change); the lean read must match.
    expect(on('detachment_shift_audit_reviews', 'gte')).toEqual([['reviewed_at', gteUtc]])
    expect(on('detachment_shift_audit_reviews', 'lte')).toEqual([])
  })

  it('chunks the changer-id lookup: ~120 distinct changers never put more than 50 ids in one .in()', async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ id: `c${i}`, changed_by: `sa${i}` }))
    const manyProfiles = many.map((r) => ({ id: r.changed_by, roles: ['sa'] }))
    const db = fakeDb({ detachment_shift_audit: many, detachment_shift_audit_reviews: [{ audit_id: 'c0' }], profiles: manyProfiles })
    expect(await countShiftChangesNeedingReview(db, TODAY)).toEqual({ count: 119, truncated: false })
    const ins = db.calls.filter((c) => c.table === 'profiles' && c.op === 'in').map((c) => c.args[1] as string[])
    expect(ins.length).toBeGreaterThanOrEqual(3)
    for (const ids of ins) expect(ids.length).toBeLessThanOrEqual(50)
    expect(new Set(ins.flat()).size).toBe(120)
  })

  it('zero rows is zero, with no profile read', async () => {
    const db = fakeDb({})
    expect(await countShiftChangesNeedingReview(db, TODAY)).toEqual({ count: 0, truncated: false })
    expect(db.calls.some((c) => c.table === 'profiles')).toBe(false)
  })

  it('a failed read throws (the badge wrapper turns that into "no pill", never a wrong number)', async () => {
    await expect(countShiftChangesNeedingReview(fakeDb({ detachment_shift_audit: audit }, 'profiles'), TODAY)).rejects.toBeTruthy()
    await expect(countShiftChangesNeedingReview(fakeDb({}, 'detachment_shift_audit_reviews'), TODAY)).rejects.toBeTruthy()
  })

  it('a stray review row for a change outside the scanned set does not reduce the count', async () => {
    const db = fakeDb({
      detachment_shift_audit: audit,
      detachment_shift_audit_reviews: [{ audit_id: 'a2' }, { audit_id: 'not-in-window' }, { audit_id: 'older-than-cap' }],
      profiles,
    })
    expect(await countShiftChangesNeedingReview(db, TODAY)).toEqual({ count: 2, truncated: false })
  })

  it('a review row never needs the reviewer: a deleted or alias-linked reviewer still counts the change as reviewed', async () => {
    // The lean read selects audit_id only, so reviewer identity (reviewed_by null after a deletion, or a login that
    // only resolves through an employee's linked_user_ids) cannot change the count.
    const db = fakeDb({
      detachment_shift_audit: audit,
      detachment_shift_audit_reviews: [{ audit_id: 'a1', reviewed_by: null }, { audit_id: 'a2', reviewed_by: 'alias-login' }],
      profiles,
    })
    expect(await countShiftChangesNeedingReview(db, TODAY)).toEqual({ count: 1, truncated: false })
    const rev = db.calls.find((c) => c.table === 'detachment_shift_audit_reviews' && c.op === 'select')
    expect(rev?.args[0]).toBe('audit_id')
  })

  it('a scan over the cap says so (the count is then a lower bound) and counts only the newest SHIFT_FEED_SCAN_CAP rows', async () => {
    const many = Array.from({ length: SHIFT_FEED_SCAN_CAP + 40 }, (_, i) => ({ id: `b${String(i).padStart(5, '0')}`, changed_by: 'sa1' }))
    const db = fakeDb({ detachment_shift_audit: many, detachment_shift_audit_reviews: [], profiles })
    expect(await countShiftChangesNeedingReview(db, TODAY)).toEqual({ count: SHIFT_FEED_SCAN_CAP, truncated: true })
  })

  it('exactly SHIFT_FEED_SCAN_CAP rows is not truncated', async () => {
    const exact = Array.from({ length: SHIFT_FEED_SCAN_CAP }, (_, i) => ({ id: `b${String(i).padStart(5, '0')}`, changed_by: 'sa1' }))
    const db = fakeDb({ detachment_shift_audit: exact, detachment_shift_audit_reviews: [], profiles })
    expect(await countShiftChangesNeedingReview(db, TODAY)).toEqual({ count: SHIFT_FEED_SCAN_CAP, truncated: false })
  })

  it('a truncated scan subtracts reviews of scanned rows and ignores reviews of rows beyond the cap', async () => {
    const many = Array.from({ length: SHIFT_FEED_SCAN_CAP + 40 }, (_, i) => ({ id: `b${String(i).padStart(5, '0')}`, changed_by: 'sa1' }))
    const db = fakeDb({
      detachment_shift_audit: many,
      detachment_shift_audit_reviews: [{ audit_id: 'b00000' }, { audit_id: 'b00001' }, { audit_id: `b${String(SHIFT_FEED_SCAN_CAP + 10).padStart(5, '0')}` }],
      profiles,
    })
    expect(await countShiftChangesNeedingReview(db, TODAY)).toEqual({ count: SHIFT_FEED_SCAN_CAP - 2, truncated: true })
  })

  it('a truncated scan with nothing to review is {0, truncated} (the callers show no "0+")', async () => {
    const many = Array.from({ length: SHIFT_FEED_SCAN_CAP + 5 }, (_, i) => ({ id: `b${String(i).padStart(5, '0')}`, changed_by: 'ad1' }))
    const db = fakeDb({ detachment_shift_audit: many, detachment_shift_audit_reviews: [], profiles })
    expect(await countShiftChangesNeedingReview(db, TODAY)).toEqual({ count: 0, truncated: true })
  })
})

describe('parity with the Shift-Time Changes page loader', () => {
  const FULL_TODAY = '2026-10-09'
  const row = (id: string, by: string | null) => ({
    id, detachment_id: 'd1', changed_by: by, changed_at: '2026-10-05T00:00:00Z',
    changed_fields: ['duty_ds_start'], old_row: { duty_ds_start: '06:00:00' }, new_row: { duty_ds_start: '07:00:00' },
  })
  const fixture = (rows: ReturnType<typeof row>[], reviews: Record<string, unknown>[]) => ({
    detachments: [{ id: 'd1', name: 'Alpha', detachment_id: 'C-1', client_id: 'c1', clients: { id: 'c1', name: 'Client A' } }],
    profiles: [
      { id: 'sa1', full_name: 'Sally', email: 's@x.ph', roles: ['sa'] },
      { id: 'ad1', full_name: 'Adam', email: 'a@x.ph', roles: ['admin'] },
    ],
    employees: [],
    detachment_shift_audit: rows,
    detachment_shift_audit_reviews: reviews,
  })

  it('the default Needs-review page view has as many rows as the lean count', async () => {
    const db = fakeDb(fixture(
      [row('a1', 'sa1'), row('a2', 'sa1'), row('a3', 'ad1'), row('a4', null), row('a5', 'ghost'), row('a6', 'sa1')],
      [{ audit_id: 'a2', reviewed_by: 'ad1', reviewed_at: '2026-10-06T01:00:00+00:00' }, { audit_id: 'stray', reviewed_by: null, reviewed_at: '2026-10-06T01:00:00+00:00' }],
    ))
    const page = await loadShiftChangeFeed(db, parseShiftFeedFilters({ by: 'any', review: 'needs' }, FULL_TODAY))
    const lean = await countShiftChangesNeedingReview(db, FULL_TODAY)
    expect(lean.count).toBe(3) // a1, a5 (unknown), a6
    expect(lean).toEqual({ count: page.rows.length, truncated: page.truncated })
  })

  it('a capped window agrees on count and on the truncated flag', async () => {
    const rows = Array.from({ length: SHIFT_FEED_SCAN_CAP + 40 }, (_, i) => row(`a${String(i).padStart(5, '0')}`, i % 2 ? 'sa1' : 'ad1'))
    const db = fakeDb(fixture(rows, [{ audit_id: 'a00001', reviewed_by: 'ad1', reviewed_at: '2026-10-06T01:00:00+00:00' }]))
    const page = await loadShiftChangeFeed(db, parseShiftFeedFilters({ by: 'any', review: 'needs' }, FULL_TODAY))
    const lean = await countShiftChangesNeedingReview(db, FULL_TODAY)
    expect(page.truncated).toBe(true)
    expect(lean).toEqual({ count: page.rows.length, truncated: true })
  })
})
