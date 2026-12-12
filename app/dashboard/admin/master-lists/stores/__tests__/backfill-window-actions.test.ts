// app/dashboard/admin/master-lists/stores/__tests__/backfill-window-actions.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { requireAdmin, requireSectionEdit, createClient, logAuditEvent } = vi.hoisted(() => ({
  requireAdmin: vi.fn(), requireSectionEdit: vi.fn(), createClient: vi.fn(), logAuditEvent: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, h: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => h({ id: 'user-1' }, ...a),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { backfillDutyWindows, undoBackfillDutyWindows } from '../backfill-window-actions'

type Row = Record<string, unknown>
interface DbOpts {
  /** Runs right after the batched .in() read resolves — simulates a concurrent writer. */
  afterRead?: (rows: Row[]) => void
  /** Update ops for these row ids resolve with a PostgREST-style error and change nothing. */
  failUpdateFor?: string[]
}
// Postgres compares a `time` column to '18:00' as 18:00:00, so the fake does too.
const norm = (v: unknown) => (typeof v === 'string' && /^\d\d:\d\d$/.test(v) ? `${v}:00` : v)

/** Tiny in-memory PostgREST stand-in for the detachments table (select-in, conditional update + select). */
function makeDb(rows: Row[], opts: DbOpts = {}) {
  const writes: { payload: Record<string, unknown>; filters: [string, unknown][] }[] = []
  function from(table: string) {
    if (table !== 'detachments') throw new Error(`unexpected table ${table}`)
    const filters: [string, unknown][] = []
    let op: 'select' | 'update' = 'select'
    let payload: Record<string, unknown> = {}
    // `.is(col, null)` is stored as [col, null] and matches NULL values.
    const match = (r: Row) => filters.every(([k, v]) => (v === null ? r[k] == null : Array.isArray(v) ? v.includes(r[k]) : norm(r[k]) === norm(v)))
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (k: string, v: unknown) => { filters.push([k, v]); return q },
      is: (k: string, v: null) => { filters.push([k, v]); return q },
      in: (k: string, v: unknown[]) => { filters.push([k, v]); return q },
      update: (p: Record<string, unknown>) => { op = 'update'; payload = p; return q },
      then: (res: (v: unknown) => unknown) => {
        if (op === 'select') {
          const data = rows.filter(match).map((r) => ({ ...r }))
          opts.afterRead?.(rows)
          return Promise.resolve(res({ data, error: null }))
        }
        writes.push({ payload, filters: [...filters] })
        const idFilter = filters.find(([k]) => k === 'id')?.[1] as string | undefined
        if (idFilter && opts.failUpdateFor?.includes(idFilter)) return Promise.resolve(res({ data: null, error: { message: 'boom' } }))
        const hit = rows.filter(match)
        hit.forEach((r) => Object.assign(r, payload))
        return Promise.resolve(res({ data: hit.map((r) => ({ id: r.id })), error: null }))
      },
    }
    return q
  }
  return { client: { from }, writes, rows }
}

const blankRow = (id: string): Row => ({ id, duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null })
const DAY = { dsStart: '06:00', dsEnd: '18:00' }
const NIGHT = { nsStart: '18:00', nsEnd: '06:00' }

beforeEach(() => {
  vi.clearAllMocks()
  requireAdmin.mockResolvedValue({ userId: 'user-1' })
  requireSectionEdit.mockResolvedValue({ ok: true })
})

describe('backfillDutyWindows', () => {
  it('denies without master-lists edit and never touches the database', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'No edit access.' })
    expect(await backfillDutyWindows({ items: [{ detId: 'a', ...DAY }], dayOnly: false })).toEqual({ ok: false, error: 'No edit access.' })
    expect(requireSectionEdit).toHaveBeenCalledWith('master-lists')
    expect(createClient).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // #3005: a bare "A shift can be at most 12 hours" left the admin hunting for the row.
  it('refuses the whole batch naming each over-12h store and shift, with no write', async () => {
    const db = makeDb([{ ...blankRow('a'), name: 'Alpha' }, { ...blankRow('b'), name: 'Bravo' }, { ...blankRow('c'), name: 'Charlie' }])
    createClient.mockResolvedValue(db.client)
    const res = await backfillDutyWindows({
      items: [
        { detId: 'a', ...DAY },
        { detId: 'b', dsStart: '06:00', dsEnd: '22:00' },
        { detId: 'c', ...DAY, nsStart: '18:00', nsEnd: '18:00' },
      ],
      dayOnly: false,
    })
    const msg = (res as { ok: false; error: string }).error
    expect(msg).toBeTruthy()
    expect(msg).toContain('A shift can be at most 12 hours')
    expect(msg).toContain('Bravo (DS)')
    expect(msg).toContain('Charlie (NS)')
    expect(msg).not.toContain('Alpha')
    expect(db.writes).toHaveLength(0)
  })

  it('rejects an NS-only item for a day-only client before any read', async () => {
    expect(await backfillDutyWindows({ items: [{ detId: 'a', ...NIGHT }], dayOnly: true }))
      .toEqual({ ok: false, error: 'This client has no night shift — send a day window.' })
    expect(createClient).not.toHaveBeenCalled()
  })

  it('writes compare-and-set (each written column must still be NULL) and issues a v2 token of the WRITTEN values', async () => {
    const db = makeDb([blankRow('a'), blankRow('b')])
    createClient.mockResolvedValue(db.client)
    const res = await backfillDutyWindows({
      items: [{ detId: 'a', ...DAY, ...NIGHT }, { detId: 'b', ...NIGHT }],
      dayOnly: false,
    })
    expect(res).toMatchObject({ ok: true, applied: 2, skipped: 0, failed: [] })
    expect(db.writes).toHaveLength(2)
    expect(db.writes[0].filters).toEqual([
      ['id', 'a'], ['duty_ds_start', null], ['duty_ds_end', null], ['duty_ns_start', null], ['duty_ns_end', null],
    ])
    expect(db.writes[1].filters).toEqual([['id', 'b'], ['duty_ns_start', null], ['duty_ns_end', null]])
    expect(db.rows[1]).toMatchObject({ duty_ns_start: '18:00', duty_ns_end: '06:00', duty_ds_start: null })
    const undo = (res as { undo: { token: string; label: string } }).undo
    expect(JSON.parse(undo.token)).toEqual({
      v: 2,
      sites: {
        a: { duty_ds_start: '06:00', duty_ds_end: '18:00', duty_ns_start: '18:00', duty_ns_end: '06:00' },
        b: { duty_ns_start: '18:00', duty_ns_end: '06:00' },
      },
    })
    expect(undo.label).toBe('Undo backfill of 2 sites')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'detachment.backfill_windows',
      metadata: expect.objectContaining({ count: 2, skipped: 0, ids: ['a', 'b'] }),
    }))
  })

  it('a site set between the read and the write is skipped (CAS miss), not applied, and not in the token', async () => {
    const db = makeDb([blankRow('a'), blankRow('b')], {
      afterRead: (rows) => { rows[1].duty_ds_start = '07:00:00' },
    })
    createClient.mockResolvedValue(db.client)
    const res = await backfillDutyWindows({ items: [{ detId: 'a', ...DAY }, { detId: 'b', ...DAY }], dayOnly: false })
    expect(res).toMatchObject({ ok: true, applied: 1, skipped: 1, failed: [] })
    expect(db.rows[1]).toMatchObject({ duty_ds_start: '07:00:00', duty_ds_end: null }) // never overwritten
    const token = JSON.parse((res as { undo: { token: string } }).undo.token)
    expect(Object.keys(token.sites)).toEqual(['a'])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ count: 1, skipped: 1, ids: ['a'] }),
    }))
  })

  it('audit fields list only the columns of sites actually applied, not those of a CAS-skipped site', async () => {
    // a: day window (applied). b: night window, but set by someone else after the read (CAS miss).
    const db = makeDb([blankRow('a'), blankRow('b')], { afterRead: (rows) => { rows[1].duty_ns_start = '20:00:00' } })
    createClient.mockResolvedValue(db.client)
    const res = await backfillDutyWindows({ items: [{ detId: 'a', ...DAY }, { detId: 'b', ...NIGHT }], dayOnly: false })
    expect(res).toMatchObject({ ok: true, applied: 1, skipped: 1 })
    const audit = logAuditEvent.mock.calls[0][0] as { metadata: { fields: string[]; ids: string[] } }
    expect(audit.metadata.ids).toEqual(['a'])
    expect([...audit.metadata.fields].sort()).toEqual(['duty_ds_end', 'duty_ds_start'])
  })

  it('skipped = planner skips + CAS misses, and no undo is offered when nothing applied', async () => {
    const already = { ...blankRow('s'), duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }
    const db = makeDb([already, blankRow('r')], { afterRead: (rows) => { rows[1].duty_ds_end = '18:00:00' } })
    createClient.mockResolvedValue(db.client)
    const res = await backfillDutyWindows({ items: [{ detId: 's', ...DAY }, { detId: 'r', ...DAY }], dayOnly: false })
    expect(res).toMatchObject({ ok: true, applied: 0, skipped: 2, failed: [] })
    expect(res).toHaveProperty('undo', undefined)
  })

  it('a write error is reported as failed and the site is not in the token', async () => {
    const db = makeDb([blankRow('a'), blankRow('b')], { failUpdateFor: ['a'] })
    createClient.mockResolvedValue(db.client)
    const res = await backfillDutyWindows({ items: [{ detId: 'a', ...DAY }, { detId: 'b', ...DAY }], dayOnly: false })
    expect(res).toMatchObject({ ok: true, applied: 1, skipped: 0, failed: [{ id: 'a', error: 'boom' }] })
    expect(Object.keys(JSON.parse((res as { undo: { token: string } }).undo.token).sites)).toEqual(['b'])
  })
})

describe('undoBackfillDutyWindows', () => {
  const token = (sites: unknown, v: unknown = 2) => JSON.stringify({ v, sites })
  const written = { duty_ds_start: '06:00', duty_ds_end: '18:00' }
  const filled = (id: string, extra: Row = {}): Row => ({ id, duty_ds_start: '06:00:00', duty_ds_end: '18:00:00', duty_ns_start: null, duty_ns_end: null, ...extra })

  it('denies without master-lists edit and never touches the database', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'No edit access.' })
    expect(await undoBackfillDutyWindows({ token: token({ a: written }) })).toEqual({ ok: false, error: 'No edit access.' })
    expect(createClient).not.toHaveBeenCalled()
  })

  it('nulls exactly the written columns, each guarded by .eq on the written value', async () => {
    const db = makeDb([filled('a', { duty_ns_start: '20:00:00' })])
    createClient.mockResolvedValue(db.client)
    const res = await undoBackfillDutyWindows({ token: token({ a: written }) })
    expect(res).toEqual({ ok: true, applied: 1, skipped: 0, failed: [] })
    expect(db.writes).toHaveLength(1)
    expect(db.writes[0].payload).toEqual({ duty_ds_start: null, duty_ds_end: null })
    expect(db.writes[0].filters).toEqual([['id', 'a'], ['duty_ds_start', '06:00'], ['duty_ds_end', '18:00']])
    // untouched column survives
    expect(db.rows[0]).toMatchObject({ duty_ds_start: null, duty_ds_end: null, duty_ns_start: '20:00:00' })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'detachment.backfill_windows_undo',
      metadata: expect.objectContaining({ count: 1, ids: ['a'] }),
    }))
  })

  it('skips (never overwrites) a site whose column was changed since, even if only one column differs', async () => {
    const db = makeDb([filled('a', { duty_ds_end: '19:00:00' }), filled('b')])
    createClient.mockResolvedValue(db.client)
    const res = await undoBackfillDutyWindows({ token: token({ a: written, b: written }) })
    expect(res).toEqual({ ok: true, applied: 1, skipped: 1, failed: [] })
    expect(db.rows[0]).toMatchObject({ duty_ds_start: '06:00:00', duty_ds_end: '19:00:00' })
    expect(db.rows[1]).toMatchObject({ duty_ds_start: null, duty_ds_end: null })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ count: 1, ids: ['b'] }) }))
  })

  it('a write error is reported as failed', async () => {
    const db = makeDb([filled('a'), filled('b')], { failUpdateFor: ['a'] })
    createClient.mockResolvedValue(db.client)
    const res = await undoBackfillDutyWindows({ token: token({ a: written, b: written }) })
    expect(res).toEqual({ ok: true, applied: 1, skipped: 0, failed: [{ id: 'a', error: 'boom' }] })
  })

  describe('undo token site cap (MAX_SITES = 500, same as the apply input)', () => {
    const sitesOf = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${i}`, written]))
    const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => filled(`d${i}`))

    it('accepts a token with exactly 500 sites', async () => {
      const db = makeDb(rowsOf(500))
      createClient.mockResolvedValue(db.client)
      expect(await undoBackfillDutyWindows({ token: token(sitesOf(500)) })).toMatchObject({ ok: true, applied: 500, skipped: 0 })
    })

    it('rejects a token with 501 sites as invalid, before any database work', async () => {
      const db = makeDb(rowsOf(501))
      createClient.mockResolvedValue(db.client)
      expect(await undoBackfillDutyWindows({ token: token(sitesOf(501)) })).toEqual({ ok: false, error: 'Invalid undo token.' })
      expect(createClient).not.toHaveBeenCalled()
      expect(db.writes).toEqual([])
      expect(logAuditEvent).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['non-JSON', '{nope'],
    ['JSON null', 'null'],
    ['v1 shape (id → nulls)', JSON.stringify({ a: { duty_ds_start: null, duty_ds_end: null } })],
    ['wrong version', token({ a: written }, 1)],
    ['empty sites', token({})],
    ['sites is an array', token([written])],
    ['site is not an object', token({ a: 'x' })],
    ['unknown column key', token({ a: { status: '06:00' } })],
    ['empty column set', token({ a: {} })],
    ['non-HH:MM value', token({ a: { duty_ds_start: '6am' } })],
    ['HH:MM:SS value', token({ a: { duty_ds_start: '06:00:00' } })],
    ['null value', token({ a: { duty_ds_start: null } })],
  ])('rejects a malformed token (%s) without throwing or writing', async (_n, tok) => {
    const db = makeDb([filled('a')])
    createClient.mockResolvedValue(db.client)
    expect(await undoBackfillDutyWindows({ token: tok })).toEqual({ ok: false, error: 'Invalid undo token.' })
    expect(db.writes).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})
