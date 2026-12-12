import { describe, expect, it } from 'vitest'
import { loadShiftChangeFeed } from './load-shift-changes'
import { SHIFT_FEED_SCAN_CAP, parseShiftFeedFilters } from '@/lib/shift-audit/shift-change-feed'

type Rec = { table: string; gte?: [string, string]; lte?: [string, string]; in?: [string, string[]]; overlaps?: [string, string[]] }

/** Minimal PostgREST stand-in: a thenable builder that honours .range() and records its filters. */
function fakeDb(tables: Record<string, Record<string, unknown>[]>, errorOn?: string) {
  const calls: Rec[] = []
  return {
    calls,
    from(table: string) {
      const rec: Rec = { table }
      calls.push(rec)
      let from = 0
      let to = 999
      const b: Record<string, unknown> = {
        select: () => b,
        order: () => b,
        gte: (c: string, v: string) => { rec.gte = [c, v]; return b },
        lte: (c: string, v: string) => { rec.lte = [c, v]; return b },
        in: (c: string, v: string[]) => { rec.in = [c, v]; return b },
        overlaps: (c: string, v: string[]) => { rec.overlaps = [c, v]; return b },
        range: (f: number, t: number) => { from = f; to = t; return b },
        then: (ok: (v: unknown) => unknown) => {
          if (errorOn === table) return Promise.resolve({ data: null, error: { message: 'boom' } }).then(ok)
          let rows = tables[table] ?? []
          if (rec.in) rows = rows.filter((r) => rec.in![1].includes(r[rec.in![0]] as string))
          if (rec.overlaps) rows = rows.filter((r) => ((r[rec.overlaps![0]] as string[] | null) ?? []).some((x) => rec.overlaps![1].includes(x)))
          return Promise.resolve({ data: rows.slice(from, to + 1), error: null }).then(ok)
        },
      }
      return b
    },
  }
}

const CLIENT = '11111111-1111-4111-8111-111111111111'
const filters = (over: Record<string, string> = {}) => parseShiftFeedFilters({ from: '2026-10-01', to: '2026-10-09', by: 'any', review: 'all', ...over }, '2026-10-09')
const audit = (i: number, by: string | null = 'u-sa') => ({
  id: `a${String(i).padStart(5, '0')}`, detachment_id: 'd1', changed_by: by, changed_at: '2026-10-05T00:00:00Z',
  changed_fields: ['duty_ds_start'], old_row: { duty_ds_start: '06:00:00' }, new_row: { duty_ds_start: '07:00:00' },
})
const base = () => ({
  detachments: [{ id: 'd1', name: 'Alpha', detachment_id: 'C-1', client_id: CLIENT, clients: { id: CLIENT, name: 'Client A' } }],
  profiles: [
    { id: 'u-sa', full_name: 'Profile Sally', email: 's@x.ph', roles: ['sa'] },
    { id: 'u-ad', full_name: 'Adam', email: 'a@x.ph', roles: ['admin'] },
  ],
  employees: [{ id: 'e1', full_name: 'Santos, Sally', user_id: null, linked_user_ids: ['u-sa'] }],
})

describe('loadShiftChangeFeed', () => {
  it('queries the PHT day bounds, resolves a linked-account name and classifies the changer', async () => {
    const db = fakeDb({ ...base(), detachment_shift_audit: [audit(1, 'u-sa'), audit(2, 'u-ad'), audit(3, null)] })
    const feed = await loadShiftChangeFeed(db, filters({ by: 'sa' }))
    const a = db.calls.find((c) => c.table === 'detachment_shift_audit')!
    expect(a.gte).toEqual(['changed_at', '2026-09-30T16:00:00.000Z']) // 2026-10-01 00:00 PHT
    expect(a.lte).toEqual(['changed_at', '2026-10-09T15:59:59.999Z']) // 2026-10-09 23:59:59.999 PHT
    expect(feed.rows.map((r) => [r.id, r.changer.name, r.changer.kind])).toEqual([
      ['a00001', 'Santos, Sally', 'sa'], // employee via linked_user_ids beats profile name
      ['a00003', 'System', 'system'],
    ])
    expect(feed.clients).toEqual([{ id: CLIENT, name: 'Client A' }])
    expect(feed.truncated).toBe(false)
  })

  it("a changer's own employee row (user_id) beats another employee row that merely lists the uid as an alias", async () => {
    const db = fakeDb({
      ...base(),
      employees: [
        // listed FIRST and also a changer itself, so it is read in the user_id pass before u-sa's own row
        { id: 'e2', full_name: 'Reyes, Ana', user_id: 'u-ad', linked_user_ids: ['u-sa'] },
        { id: 'e1', full_name: 'Santos, Sally', user_id: 'u-sa', linked_user_ids: [] },
      ],
      detachment_shift_audit: [audit(1, 'u-sa'), audit(2, 'u-ad')],
    })
    const feed = await loadShiftChangeFeed(db, filters())
    expect(feed.rows.map((r) => [r.id, r.changer.name])).toEqual([['a00001', 'Santos, Sally'], ['a00002', 'Reyes, Ana']])
  })

  it('reads past the 1000-row PostgREST ceiling and flags a truncated scan', async () => {
    const many = Array.from({ length: SHIFT_FEED_SCAN_CAP + 40 }, (_, i) => audit(i))
    const db = fakeDb({ ...base(), detachment_shift_audit: many })
    const feed = await loadShiftChangeFeed(db, filters())
    expect(feed.truncated).toBe(true)
    expect(feed.scanned).toBe(SHIFT_FEED_SCAN_CAP)
    expect(feed.rows).toHaveLength(SHIFT_FEED_SCAN_CAP)
    expect(new Set(feed.rows.map((r) => r.id)).size).toBe(SHIFT_FEED_SCAN_CAP)
  })

  it('attaches reviews (reviewer named through the same alias-aware lookup), filters by review and counts what needs one', async () => {
    const db = fakeDb({
      ...base(),
      detachment_shift_audit: [audit(1, 'u-sa'), audit(2, 'u-sa'), audit(3, 'u-ad')],
      detachment_shift_audit_reviews: [{ audit_id: 'a00002', reviewed_by: 'u-ad', reviewed_at: '2026-10-06T01:00:00.5+00:00' }],
    })
    const all = await loadShiftChangeFeed(db, filters({ review: 'all' }))
    const r2 = all.rows.find((r) => r.id === 'a00002')!
    expect(r2.review).toEqual({ reviewedAt: '2026-10-06T01:00:00.5+00:00', reviewedBy: 'u-ad', reviewerName: 'Adam' })
    expect(all.needsReviewCount).toBe(1) // a00001 only: a00002 reviewed, a00003 is an admin change
    const rev = db.calls.find((c) => c.table === 'detachment_shift_audit_reviews')!
    expect(rev.gte).toEqual(['reviewed_at', '2026-09-30T16:00:00.000Z']) // never older than the range start
    expect((await loadShiftChangeFeed(db, filters({ review: 'needs' }))).rows.map((r) => r.id)).toEqual(['a00001'])
    expect((await loadShiftChangeFeed(db, filters({ review: 'reviewed' }))).rows.map((r) => r.id)).toEqual(['a00002'])
  })

  it('a review whose reviewer was deleted (reviewed_by null) is still reviewed, named "a former user"', async () => {
    const db = fakeDb({
      ...base(),
      detachment_shift_audit: [audit(1, 'u-sa'), audit(2, 'u-sa')],
      detachment_shift_audit_reviews: [{ audit_id: 'a00002', reviewed_by: null, reviewed_at: '2026-10-06T01:00:00+00:00' }],
    })
    const all = await loadShiftChangeFeed(db, filters({ review: 'all' }))
    expect(all.rows.find((r) => r.id === 'a00002')!.review).toEqual({
      reviewedAt: '2026-10-06T01:00:00+00:00', reviewedBy: null, reviewerName: 'a former user',
    })
    expect(all.needsReviewCount).toBe(1) // a00001 only; the former-reviewer row is reviewed, not outstanding
    expect((await loadShiftChangeFeed(db, filters({ review: 'needs' }))).rows.map((r) => r.id)).toEqual(['a00001'])
    expect((await loadShiftChangeFeed(db, filters({ review: 'reviewed' }))).rows.map((r) => r.id)).toEqual(['a00002'])
  })

  it('a reviewer whose profile no longer resolves is named "Unknown", never "a former user"', async () => {
    const db = fakeDb({
      ...base(),
      detachment_shift_audit: [audit(1, 'u-sa')],
      detachment_shift_audit_reviews: [{ audit_id: 'a00001', reviewed_by: 'u-gone', reviewed_at: '2026-10-06T01:00:00+00:00' }],
    })
    const [r] = (await loadShiftChangeFeed(db, filters({ review: 'all' }))).rows
    expect(r.review).toMatchObject({ reviewedBy: 'u-gone', reviewerName: 'Unknown' })
  })

  it('a review for a change outside the scanned window never reduces the count or the needs-review rows', async () => {
    const db = fakeDb({
      ...base(),
      detachment_shift_audit: [audit(1, 'u-sa'), audit(2, 'u-sa'), audit(3, 'u-ad')],
      detachment_shift_audit_reviews: [
        { audit_id: 'a00002', reviewed_by: 'u-ad', reviewed_at: '2026-10-06T01:00:00+00:00' },
        { audit_id: 'a-not-in-the-window', reviewed_by: 'u-ad', reviewed_at: '2026-10-06T02:00:00+00:00' },
      ],
    })
    const feed = await loadShiftChangeFeed(db, filters({ review: 'needs' }))
    expect(feed.needsReviewCount).toBe(1) // a00001; the stray review matches no scanned change
    expect(feed.rows.map((r) => r.id)).toEqual(['a00001'])
    expect((await loadShiftChangeFeed(db, filters({ review: 'reviewed' }))).rows.map((r) => r.id)).toEqual(['a00002'])
  })

  it('a truncated scan still subtracts reviews of scanned changes and ignores reviews of changes beyond the cap', async () => {
    const many = Array.from({ length: SHIFT_FEED_SCAN_CAP + 40 }, (_, i) => audit(i))
    const beyondCap = audit(SHIFT_FEED_SCAN_CAP + 10).id
    const db = fakeDb({
      ...base(),
      detachment_shift_audit: many,
      detachment_shift_audit_reviews: [
        { audit_id: 'a00000', reviewed_by: 'u-ad', reviewed_at: '2026-10-06T01:00:00+00:00' },
        { audit_id: 'a00001', reviewed_by: 'u-ad', reviewed_at: '2026-10-06T01:00:00+00:00' },
        { audit_id: beyondCap, reviewed_by: 'u-ad', reviewed_at: '2026-10-06T01:00:00+00:00' },
      ],
    })
    const feed = await loadShiftChangeFeed(db, filters({ review: 'needs' }))
    expect(feed.truncated).toBe(true)
    expect(feed.needsReviewCount).toBe(SHIFT_FEED_SCAN_CAP - 2) // a lower bound: older changes were not scanned
    expect(feed.rows).toHaveLength(SHIFT_FEED_SCAN_CAP - 2)
    expect(feed.rows.some((r) => r.id === beyondCap)).toBe(false)
  })

  it('names a reviewer who is only an alias (employee linked_user_ids, no profile) through the alias-aware lookup', async () => {
    const db = fakeDb({
      ...base(),
      employees: [...base().employees, { id: 'e9', full_name: 'Cruz, Ben', user_id: null, linked_user_ids: ['u-alias'] }],
      detachment_shift_audit: [audit(1, 'u-sa')],
      detachment_shift_audit_reviews: [{ audit_id: 'a00001', reviewed_by: 'u-alias', reviewed_at: '2026-10-06T01:00:00+00:00' }],
    })
    const [r] = (await loadShiftChangeFeed(db, filters({ review: 'all' }))).rows
    expect(r.review).toEqual({ reviewedAt: '2026-10-06T01:00:00+00:00', reviewedBy: 'u-alias', reviewerName: 'Cruz, Ben' })
  })

  it('throws when the reviews read fails (never a silent "everything needs review")', async () => {
    const db = fakeDb({ ...base(), detachment_shift_audit: [audit(1)] }, 'detachment_shift_audit_reviews')
    await expect(loadShiftChangeFeed(db, filters())).rejects.toThrow(/boom/)
  })

  it('throws on a failed read instead of returning an empty feed', async () => {
    const db = fakeDb({ ...base(), detachment_shift_audit: [audit(1)] }, 'detachment_shift_audit')
    await expect(loadShiftChangeFeed(db, filters())).rejects.toThrow(/boom/)
  })
})
