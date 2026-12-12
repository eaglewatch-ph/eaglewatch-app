// lib/dashboard/fetch-all-rows.test.ts
import { describe, it, expect } from 'vitest'
import { fetchAllRows, fetchAllRowsConcurrent, FetchAllRowsError } from './fetch-all-rows'

type Row = { id: string; end_date: string }

/** Rows tied on `end_date`, unique on `id` — the Experience exit-query shape. */
function makeRows(n: number, tiedDate: string): Row[] {
  return Array.from({ length: n }, (_, i) => ({ id: `id-${String(i).padStart(5, '0')}`, end_date: tiedDate }))
}

/**
 * A fake PostgREST table that behaves like Postgres does: rows come back
 * ordered by the requested ORDER BY keys, and rows that TIE on every one of
 * those keys come back in an arbitrary order — emulated here by rotating each
 * tie-group by the page number, so a non-total ORDER BY produces a different
 * sequence per page (exactly what makes OFFSET paging lose rows).
 */
function makeTable(rows: Row[]) {
  const orderLog: string[][] = []
  const rangeLog: Array<[number, number]> = []
  let page = 0
  const build = () => {
    const orders: string[] = []
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const q: any = {
      order: (col: string, _o?: { ascending?: boolean }) => { orders.push(col); return q },
      range: async (from: number, to: number) => {
        orderLog.push([...orders])
        rangeLog.push([from, to])
        const n = page++
        const sorted = [...rows].sort((a, b) => {
          for (const c of orders) {
            const av = a[c as keyof Row], bv = b[c as keyof Row]
            if (av < bv) return -1
            if (av > bv) return 1
          }
          return 0
        })
        return { data: rotateTieGroups(sorted, orders, n).slice(from, to + 1), error: null }
      },
    }
    return q
  }
  return { build, orderLog, rangeLog }
}

/** Rotate each run of rows equal on all `keys` — the "arbitrary tie order". */
function rotateTieGroups(sorted: Row[], keys: string[], by: number): Row[] {
  if (keys.length === 0) return sorted
  const out: Row[] = []
  let i = 0
  while (i < sorted.length) {
    let j = i + 1
    const same = (a: Row, b: Row) => keys.every(k => a[k as keyof Row] === b[k as keyof Row])
    while (j < sorted.length && same(sorted[i], sorted[j])) j++
    const group = sorted.slice(i, j)
    const shift = group.length > 1 ? by % group.length : 0
    out.push(...group.slice(shift), ...group.slice(0, shift))
    i = j
  }
  return out
}

describe('fetchAllRows', () => {
  it('appends the tiebreak AFTER the caller ordering so the caller sort still wins', async () => {
    const { build, orderLog } = makeTable(makeRows(10, '2026-05-27'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await fetchAllRows<Row>(() => (build() as any).order('end_date', { ascending: false }))
    expect(orderLog[0]).toEqual(['end_date', 'id'])
  })

  it('defaults the tiebreak to `id`', async () => {
    const { build, orderLog } = makeTable(makeRows(3, 'x'))
    await fetchAllRows<Row>(build)
    expect(orderLog[0]).toEqual(['id'])
  })

  it('accepts a composite tiebreak for relations with no `id`', async () => {
    const { build, orderLog } = makeTable(makeRows(3, 'x'))
    await fetchAllRows<Row>(build, 1000, { tiebreak: ['kpi_key', 'day'] })
    expect(orderLog[0]).toEqual(['kpi_key', 'day'])
  })

  it('adds no ordering when the tiebreak is explicitly opted out', async () => {
    const { build, orderLog } = makeTable(makeRows(3, 'x'))
    await fetchAllRows<Row>(build, 1000, { tiebreak: null })
    expect(orderLog[0]).toEqual([])
  })

  // The actual defect: 4,467 exits sharing one end_date paged into 246
  // duplicates + 245 silently dropped guards on the Experience page.
  it('returns every row exactly once when the caller sorts by a NON-unique column', async () => {
    const rows = makeRows(2500, '2026-05-27')
    const { build } = makeTable(rows)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const got = await fetchAllRows<Row>(() => (build() as any).order('end_date', { ascending: false }), 1000)
    expect(got).toHaveLength(2500)
    expect(new Set(got.map(r => r.id)).size).toBe(2500)
  })

  it('loses rows without the tiebreak — proving the fixture reproduces the bug', async () => {
    const rows = makeRows(2500, '2026-05-27')
    const { build } = makeTable(rows)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const got = await fetchAllRows<Row>(() => (build() as any).order('end_date', { ascending: false }), 1000, { tiebreak: null })
    expect(got).toHaveLength(2500) // row COUNT still looks right...
    expect(new Set(got.map(r => r.id)).size).toBeLessThan(2500) // ...but rows are missing
  })

  it('pages until a short page and concatenates in order', async () => {
    const { build } = makeTable(makeRows(250, 'x'))
    const got = await fetchAllRows<Row>(build, 100)
    expect(got.map(r => r.id)).toEqual(makeRows(250, 'x').map(r => r.id))
  })

  // maxRows — a bounded window that is still larger than PostgREST's 1000-row
  // response ceiling. The guard sound-off page wants "the newest 1500 events";
  // `.limit(1500)` silently returned 1000, and unbounded paging would read the
  // whole ~30k-row table.
  describe('maxRows', () => {
    it('pages past the 1000-row ceiling up to the cap', async () => {
      const { build, rangeLog } = makeTable(makeRows(5000, 'x'))
      const got = await fetchAllRows<Row>(build, 1000, { maxRows: 1500 })
      expect(got).toHaveLength(1500)
      expect(new Set(got.map(r => r.id)).size).toBe(1500)
      // Two requests, and the second asks only for the remaining 500.
      expect(rangeLog).toEqual([[0, 999], [1000, 1499]])
    })

    it('stops early when the result set is smaller than the cap', async () => {
      const { build, rangeLog } = makeTable(makeRows(193, 'x'))
      const got = await fetchAllRows<Row>(build, 1000, { maxRows: 1500 })
      expect(got).toHaveLength(193)
      expect(rangeLog).toEqual([[0, 999]]) // one request, as before
    })

    it('never over-fetches when the cap is below one page', async () => {
      const { build, rangeLog } = makeTable(makeRows(5000, 'x'))
      const got = await fetchAllRows<Row>(build, 1000, { maxRows: 10 })
      expect(got).toHaveLength(10)
      expect(rangeLog).toEqual([[0, 9]])
    })

    it('is uncapped by default', async () => {
      const { build } = makeTable(makeRows(2500, 'x'))
      expect(await fetchAllRows<Row>(build, 1000)).toHaveLength(2500)
    })

    it('still applies the tiebreak, so a capped read cannot double-count', async () => {
      const { build } = makeTable(makeRows(5000, '2026-05-27'))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const got = await fetchAllRows<Row>(() => (build() as any).order('end_date', { ascending: false }), 1000, { maxRows: 1500 })
      expect(new Set(got.map(r => r.id)).size).toBe(1500)
    })
  })

  it('throws the PostgREST error rather than returning a short result', async () => {
    const build = () => ({
      order: function (this: unknown) { return this },
      range: async () => ({ data: null, error: { message: 'column "id" does not exist' } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    await expect(fetchAllRows(build)).rejects.toMatchObject({ message: 'column "id" does not exist' })
  })

  it('throws a real Error that keeps the PostgREST code and details', async () => {
    const build = () => ({
      order: function (this: unknown) { return this },
      range: async () => ({ data: null, error: { message: 'column "id" does not exist', code: '42703', details: 'd', hint: 'h' } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    const err = await fetchAllRows(build).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).toBeInstanceOf(FetchAllRowsError)
    expect(err).toMatchObject({ message: 'column "id" does not exist', code: '42703', details: 'd', hint: 'h' })
    expect(err.stack).toBeTruthy()
    expect(err.name).toBe('FetchAllRowsError')
    expect(err.cause).toMatchObject({ code: '42703' })
  })

  it('a response that never reached the server (status 0, no error object) throws like an error, not an empty result', async () => {
    const build = () => ({
      order: function (this: unknown) { return this },
      range: async () => ({ data: null, error: null, status: 0 }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    const err = await fetchAllRows(build).catch((e) => e)
    expect(err).toBeInstanceOf(FetchAllRowsError)
    expect(err.message).toBe('Request never reached the server')
  })

  it('status 0 on a LATER page also throws (no silent truncation of the pages already read)', async () => {
    let call = 0
    const build = () => ({
      order: function (this: unknown) { return this },
      range: async () => (++call === 1
        ? { data: Array.from({ length: 1000 }, (_, i) => ({ id: String(i) })), error: null, status: 200 }
        : { data: null, error: null, status: 0 }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    await expect(fetchAllRows(build)).rejects.toBeInstanceOf(FetchAllRowsError)
  })

  it('a normal 200 with no status field and a 200 with status are unaffected', async () => {
    const build = () => ({
      order: function (this: unknown) { return this },
      range: async () => ({ data: [{ id: 'a' }], error: null, status: 200 }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    expect(await fetchAllRows(build)).toEqual([{ id: 'a' }])
  })

  it('falls back to a readable message when PostgREST sends an empty one', async () => {
    const build = () => ({
      order: function (this: unknown) { return this },
      range: async () => ({ data: null, error: { message: '', code: '57014' } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    const err = await fetchAllRows(build).catch((e) => e)
    expect(err.message).toBe('Read failed')
    expect(err.code).toBe('57014')
  })
})

// fetchAllRowsConcurrent — the same rows in the same order as fetchAllRows, read in parallel waves.
describe('fetchAllRowsConcurrent', () => {
  const ids = (rows: Row[]) => rows.map(r => r.id)

  // Catches a wave merge that reorders or double-counts rows, or a stop that fires one page late/early.
  it.each([0, 1, 99, 100, 399, 400, 401, 800, 850])('returns exactly what the sequential read returns for %i rows', async (n) => {
    const rows = makeRows(n, 'x')
    const concurrent = await fetchAllRowsConcurrent<Row>(makeTable(rows).build, 100)
    const sequential = await fetchAllRows<Row>(makeTable(rows).build, 100)
    expect(ids(concurrent)).toEqual(ids(sequential))
    expect(ids(concurrent)).toEqual(ids(rows))
  })

  it('applies the same total ordering (caller sort, then the tiebreak) on every page', async () => {
    const t = makeTable(makeRows(250, 'x'))
    await fetchAllRowsConcurrent<Row>(() => t.build().order('end_date'), 100)
    expect(t.orderLog.every(o => o.join() === 'end_date,id')).toBe(true)
  })

  it('starts no further wave after a short page', async () => {
    const t = makeTable(makeRows(250, 'x'))
    await fetchAllRowsConcurrent<Row>(t.build, 100)
    expect(t.rangeLog).toHaveLength(4) // one wave of 4; the 3rd page was short, so no second wave
  })

  it('an exact multiple of the wave size reads a second wave and ends on its empty page', async () => {
    const t = makeTable(makeRows(400, 'x'))
    const got = await fetchAllRowsConcurrent<Row>(t.build, 100)
    expect(got).toHaveLength(400)
    expect(t.rangeLog).toHaveLength(8)
  })

  it('an error on a page of a LATER wave rejects instead of returning the earlier pages', async () => {
    let calls = 0
    const build = () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const q: any = {
        order: () => q,
        range: async (from: number, to: number) =>
          ++calls > 4
            ? { data: null, error: { message: 'wave 2 failed' } }
            : { data: Array.from({ length: to - from + 1 }, (_, i) => ({ id: String(from + i) })), error: null },
      }
      return q
    }
    await expect(fetchAllRowsConcurrent(build, 100)).rejects.toMatchObject({ message: 'wave 2 failed' })
  })

  it('status 0 on a page rejects like an error', async () => {
    const build = () => ({
      order: function (this: unknown) { return this },
      range: async () => ({ data: null, error: null, status: 0 }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    await expect(fetchAllRowsConcurrent(build)).rejects.toBeInstanceOf(FetchAllRowsError)
  })
})
