// The list pages' row read against an in-memory table that APPLIES the filters, order and range (the scripted fakes elsewhere only
// record them): ties across a page boundary, the microsecond edge of the range, scope, and the live-share lookup.
import { describe, expect, it, vi } from 'vitest'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { resolveInspectionRange } from '../inspection-list-filters'
import { buildInspectionRowsQuery, dataOrThrow, readInspectionRows, readLiveShareIds } from '../inspection-list-read'

type Row = Record<string, unknown>

/** Instant -> integer microseconds, so a …59.999999Z row compares correctly against a …00.000Z bound. */
function micros(iso: string): number {
  const m = /^(.*?)(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(iso)!
  const frac = (m[2] ?? '').padEnd(6, '0').slice(0, 6)
  return Date.parse(`${m[1]}${m[3]}`) * 1000 + Number(frac)
}
const cmp = (a: unknown, b: unknown) =>
  typeof a === 'string' && /^\d{4}-\d\d-\d\dT/.test(a) && typeof b === 'string' ? micros(a) - micros(b) : a === b ? 0 : (a as string) < (b as string) ? -1 : 1

function memDb(tables: Record<string, Row[]>, opts: { failFrom?: number } = {}) {
  const log: { table: string; select?: string; order: [string, boolean][]; range?: [number, number] }[] = []
  return {
    log,
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = []
      const order: [string, boolean][] = []
      let range: [number, number] | undefined
      const entry: (typeof log)[number] = { table, order }
      log.push(entry)
      const b: Record<string, unknown> = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) => {
              if (opts.failFrom != null && range && range[0] >= opts.failFrom) return res({ data: null, error: { message: 'boom', code: 'XX000' }, status: 500 })
              let rows = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
              rows = [...rows].sort((x, y) => {
                for (const [col, asc] of order) { const c = cmp(x[col], y[col]); if (c) return asc ? c : -c }
                return 0
              })
              if (range) rows = rows.slice(range[0], range[1] + 1)
              return res({ data: rows, error: null, status: 200 })
            }
          }
          return (...a: unknown[]) => {
            if (prop === 'select') entry.select = a[0] as string
            if (prop === 'eq') filters.push((r) => r[a[0] as string] === a[1])
            if (prop === 'is') filters.push((r) => (r[a[0] as string] ?? null) === a[1])
            if (prop === 'gte') filters.push((r) => cmp(r[a[0] as string], a[1]) >= 0)
            if (prop === 'gt') filters.push((r) => cmp(r[a[0] as string], a[1]) > 0)
            if (prop === 'lt') filters.push((r) => cmp(r[a[0] as string], a[1]) < 0)
            if (prop === 'lte') filters.push((r) => cmp(r[a[0] as string], a[1]) <= 0)
            if (prop === 'in') filters.push((r) => (a[1] as unknown[]).includes(r[a[0] as string]))
            if (prop === 'order') order.push([a[0] as string, (a[1] as { ascending: boolean }).ascending])
            if (prop === 'range') { range = [a[0] as number, a[1] as number]; entry.range = range }
            return b
          }
        },
      })
      return b
    },
  }
}

const row = (id: string, inspected_at: string, extra: Row = {}): Row => ({
  id, inspected_at, submitted_at: inspected_at, deleted_at: null, submitted_by: 'u1', sa_id: 'sa1', store_id: 's1', ...extra,
})
const TODAY = '2026-10-06'
const opts = (filters = {}, isElevated = true) => ({ userId: 'u1', isElevated, filters, range: resolveInspectionRange(filters, TODAY) })

describe('readInspectionRows (the real filters and order, in memory)', () => {
  it('the final microsecond of the end day is in the range; the following PHT midnight is not; the start midnight is in', async () => {
    const db = memDb({ sa_inspections_sp: [
      row('before', '2026-06-30T15:59:59.999999Z'),   // 2026-06-30 23:59:59.999999 PHT: the day before the range
      row('first', '2026-06-30T16:00:00.000000Z'),    // 2026-07-01 00:00 PHT: in
      row('last', '2026-07-31T15:59:59.999999Z'),     // 2026-07-31 23:59:59.999999 PHT: in (a ms-precision 23:59:59.999 bound would drop it)
      row('next', '2026-07-31T16:00:00.000000Z'),     // 2026-08-01 00:00 PHT: out
    ] })
    const rows = await readInspectionRows<{ id: string }>(db, 'sa_inspections_sp', opts({ start: '2026-07-01', end: '2026-07-31' }))
    expect(rows.map((r) => r.id).sort()).toEqual(['first', 'last'])
  })

  // Failure it catches: an open start (the old "All" chip, or a bookmarked ?start=) reads every inspection ever filed. The start is floored at
  // 12 months before the end (today when the end is open); an open end stays open; older days stay reachable through an explicit start.
  it('open bounds: an open end stays open, an open start is floored at 12 months, never unbounded', async () => {
    const t = { sa_inspections_sp: [row('old', '2020-01-01T00:00:00Z'), row('mid', '2026-07-01T00:00:00Z'), row('new', '2026-10-01T00:00:00Z')] }
    const ids = async (f: object) => (await readInspectionRows<{ id: string }>(memDb(t), 'sa_inspections_sp', opts(f))).map((r) => r.id).sort()
    expect(await ids({ start: '2026-07-01', end: '' })).toEqual(['mid', 'new'])
    expect(await ids({ start: '', end: '2026-07-01' })).toEqual(['mid'])
    expect(await ids({ start: '', end: '' })).toEqual(['mid', 'new'])
    expect(await ids({ start: '2019-12-01', end: '' })).toEqual(['mid', 'new', 'old'])
  })

  it('scope: another viewer\'s rows, deleted rows and other SAs / stores never come back; the duty window intersects the range', async () => {
    const t = { sa_inspections_sp: [
      row('mine', '2026-10-01T02:00:00Z'),
      row('theirs', '2026-10-01T02:00:00Z', { submitted_by: 'u2' }),
      row('trashed', '2026-10-01T02:00:00Z', { deleted_at: '2026-10-02T00:00:00Z' }),
      row('other-sa', '2026-10-01T02:00:00Z', { sa_id: 'sa2' }),
      row('other-store', '2026-10-01T02:00:00Z', { store_id: 's2' }),
      row('outside-window', '2026-10-03T02:00:00Z'),
    ] }
    const f = { sa_id: 'sa1', store_id: 's1', from: '2026-10-01T00:00:00Z', to: '2026-10-02T00:00:00Z', start: '', end: '' }
    const own = await readInspectionRows<{ id: string }>(memDb(t), 'sa_inspections_sp', opts(f, false))
    expect(own.map((r) => r.id)).toEqual(['mine'])
    const all = await readInspectionRows<{ id: string }>(memDb(t), 'sa_inspections_sp', opts({ ...f, sa_id: undefined, store_id: undefined }, true))
    expect(all.map((r) => r.id).sort()).toEqual(['mine', 'other-sa', 'other-store', 'theirs'])
  })

  it('the duty window is [from, to): a visit exactly on the next duty\'s Start (to) is out, one just before it and one exactly at from are in', async () => {
    const db = memDb({ sa_inspections_sp: [
      row('at-from', '2026-10-01T00:00:00Z'),
      row('just-before-to', '2026-10-01T23:59:59Z'),
      row('at-to', '2026-10-02T00:00:00Z'),
    ] })
    const f = { from: '2026-10-01T00:00:00Z', to: '2026-10-02T00:00:00Z', start: '', end: '' }
    const rows = await readInspectionRows<{ id: string }>(db, 'sa_inspections_sp', opts(f))
    expect(rows.map((r) => r.id).sort()).toEqual(['at-from', 'just-before-to'])
  })

  it('every row exactly once across page boundaries when many rows tie on visit and filing time (the id tiebreak)', async () => {
    const same = '2026-10-01T02:00:00Z'
    const rows = Array.from({ length: 25 }, (_, i) => row(`r${String(i).padStart(2, '0')}`, same))
    const db = memDb({ sa_inspections_sp: rows })
    const got = await fetchAllRows<{ id: string }>(() => buildInspectionRowsQuery(db, 'sa_inspections_sp', opts()), 10)
    expect(got.length).toBe(25)
    expect(new Set(got.map((r) => r.id)).size).toBe(25)
    // the page order key chain: visit desc, filing desc, id asc
    expect(db.log[0].order).toEqual([['inspected_at', false], ['submitted_at', false], ['id', true]])
  })

  it('reads past 1,000 rows (default page size) and returns all of them', async () => {
    const rows = Array.from({ length: 2600 }, (_, i) => row(`r${i}`, `2026-10-01T02:${String(i % 60).padStart(2, '0')}:00Z`))
    const got = await readInspectionRows<{ id: string }>(memDb({ sa_inspections_sp: rows }), 'sa_inspections_sp', opts())
    expect(got.length).toBe(2600)
    expect(new Set(got.map((r) => r.id)).size).toBe(2600)
  })

  it('a failing page rejects (the page turns that into the retry message), it does not return a short list', async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => row(`r${i}`, '2026-10-01T02:00:00Z'))
    await expect(readInspectionRows(memDb({ sa_inspections_sp: rows }, { failFrom: 1000 }), 'sa_inspections_sp', opts())).rejects.toThrow()
  })
})

describe('dataOrThrow', () => {
  it('returns the data, treats null as null, and throws on an error', () => {
    expect(dataOrThrow({ data: [1], error: null })).toEqual([1])
    expect(dataOrThrow({ data: null, error: null })).toBeNull()
    expect(() => dataOrThrow({ data: null, error: { message: 'x', code: 'y' } })).toThrow()
  })
})

describe('readLiveShareIds', () => {
  const NOW = '2026-10-06T00:00:00.000Z'
  const tokens = (n: number): Row[] =>
    Array.from({ length: n }, (_, i) => ({ token: `tok-${String(i).padStart(5, '0')}`, resource_kind: 'sp', resource_id: `id-${i}`, revoked_at: null, expires_at: '2027-01-01T00:00:00Z' }))

  it('reads the live tokens of the kind in ONE paged read (no per-id chunks), intersects with the row ids, and never selects or returns a token value', async () => {
    const t = tokens(3300)
    t.push({ token: 'x1', resource_kind: 'sp', resource_id: 'other-1', revoked_at: '2026-10-01T00:00:00Z', expires_at: '2027-01-01T00:00:00Z' }) // revoked
    t.push({ token: 'x2', resource_kind: 'sp', resource_id: 'other-2', revoked_at: null, expires_at: '2026-09-01T00:00:00Z' })                    // expired
    t.push({ token: 'x3', resource_kind: 'ps_sp', resource_id: 'other-3', revoked_at: null, expires_at: '2027-01-01T00:00:00Z' })                 // other kind
    t.push({ token: 'x4', resource_kind: 'sp', resource_id: 'not-in-range', revoked_at: null, expires_at: '2027-01-01T00:00:00Z' })              // live, but not a row of this range
    const db = memDb({ inspection_share_tokens: t })
    const ids = [...Array.from({ length: 3300 }, (_, i) => `id-${i}`), 'other-1', 'other-2', 'other-3']
    const live = await readLiveShareIds(() => db, 'sp', ids, NOW)
    expect(live?.size).toBe(3300)
    expect(live?.has('other-1') || live?.has('other-2') || live?.has('other-3') || live?.has('not-in-range')).toBe(false)
    // 3,301 live tokens -> 4 pages of 1,000, not ~34 chunked requests; every request selected resource_id only, ordered by the primary key
    expect(db.log).toHaveLength(4)
    expect(db.log.every((e) => e.select === 'resource_id')).toBe(true)
    expect(db.log.every((e) => e.order.length === 1 && e.order[0][0] === 'token')).toBe(true)
  })

  it('more than 1,000 live tokens: every page is read, none dropped at the page edge', async () => {
    const db = memDb({ inspection_share_tokens: tokens(2500) })
    const live = await readLiveShareIds(() => db, 'sp', ['id-0', 'id-999', 'id-1000', 'id-2499'], NOW)
    expect([...live!].sort()).toEqual(['id-0', 'id-1000', 'id-2499', 'id-999'])
    expect(db.log.map((e) => e.range)).toEqual([[0, 999], [1000, 1999], [2000, 2999]])
  })

  it('no ids: an empty set and no admin client is made; a failed read or a missing admin client: undefined (no chips), never a short set', async () => {
    const make = vi.fn()
    expect((await readLiveShareIds(make, 'sp', [], NOW))?.size).toBe(0)
    expect(make).not.toHaveBeenCalled()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await readLiveShareIds(() => { throw new Error('no key') }, 'sp', ['a'], NOW)).toBeUndefined()
    expect(await readLiveShareIds(() => memDb({ inspection_share_tokens: tokens(5) }, { failFrom: 0 }), 'sp', ['id-1'], NOW)).toBeUndefined()
    err.mockRestore()
  })
})
