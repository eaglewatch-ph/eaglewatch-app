// lib/dashboard/fetch-keyset-rows.test.ts
import { describe, it, expect } from 'vitest'
import { fetchKeysetRows, sortByColumnNullsLastThenId } from './fetch-keyset-rows'

type Row = { id: string; at: string | null }

// --- a fake PostgREST table -------------------------------------------------------------------------------------
// Honours .order (with nullsFirst), the keyset .or expression and .limit, and answers at most 1,000 rows per request
// like the real API's max_rows, whatever .limit asks for.

/** Split a PostgREST logical list at top-level commas (not inside parentheses or quotes). */
function splitTop(s: string): string[] {
  const out: string[] = []
  let depth = 0, inQ = false, cur = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && inQ) { cur += c + s[++i]; continue }
    if (c === '"') inQ = !inQ
    if (!inQ && c === '(') depth++
    if (!inQ && c === ')') depth--
    if (!inQ && depth === 0 && c === ',') { out.push(cur); cur = ''; continue }
    cur += c
  }
  out.push(cur)
  return out
}

function evalExpr(expr: string, row: Record<string, unknown>): boolean {
  if (expr.startsWith('and(')) return splitTop(expr.slice(4, -1)).every((e) => evalExpr(e, row))
  const m = /^(\w+)\.(not\.is\.null|is\.null|gt|lt|eq)(?:\.(.*))?$/.exec(expr)
  if (!m) throw new Error(`unexpected filter ${expr}`)
  const [, col, op, rawV] = m
  const v = row[col]
  if (op === 'is.null') return v === null
  if (op === 'not.is.null') return v !== null
  const lit = rawV!.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1')
  if (v === null) return false // a comparison with NULL is never true
  const a = String(v)
  return op === 'gt' ? a > lit : op === 'lt' ? a < lit : a === lit
}

function makeTable(rows: Row[], hooks: { afterPage?: (n: number) => void } = {}) {
  const calls: Array<{ orders: Array<{ column: string; opts: unknown }>; or: string | null; limit: number }> = []
  let pages = 0
  const build = () => {
    const orders: Array<{ column: string; opts: { ascending?: boolean; nullsFirst?: boolean } | undefined }> = []
    let orExpr: string | null = null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const q: any = {
      or: (e: string) => { orExpr = e; return q },
      order: (column: string, opts?: { ascending?: boolean; nullsFirst?: boolean }) => { orders.push({ column, opts }); return q },
      limit: async (n: number) => {
        calls.push({ orders: [...orders], or: orExpr, limit: n })
        const cmp = (a: Row, b: Row) => {
          for (const { column, opts } of orders) {
            const asc = opts?.ascending ?? true
            const nullsFirst = opts?.nullsFirst ?? !asc // Postgres default
            const av = (a as Record<string, unknown>)[column], bv = (b as Record<string, unknown>)[column]
            if (av === bv) continue
            if (av === null) return nullsFirst ? -1 : 1
            if (bv === null) return nullsFirst ? 1 : -1
            return (av! < bv! ? -1 : 1) * (asc ? 1 : -1)
          }
          return 0
        }
        const visible = rows.filter((r) => orExpr === null || splitTop(orExpr).some((e) => evalExpr(e, r))).sort(cmp)
        const data = visible.slice(0, Math.min(n, 1000))
        hooks.afterPage?.(++pages)
        return { data, error: null, status: 200 }
      },
    }
    return q
  }
  return { build, calls }
}

const ts = (i: number) => `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}+00:00`
const idOf = (i: number) => `id-${String(i).padStart(5, '0')}`

describe('fetchKeysetRows', () => {
  it('reads past the 1,000-row response cap by paging (a single .limit would silently stop at 1,000)', async () => {
    const rows: Row[] = Array.from({ length: 2500 }, (_, i) => ({ id: idOf(i), at: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}+00:00` }))
    const t = makeTable(rows)
    const { rows: got, truncated } = await fetchKeysetRows<Row>(t.build, { sort: { column: 'at', ascending: false }, maxRows: 5000 })
    expect(got).toHaveLength(2500)
    expect(new Set(got.map((r) => r.id)).size).toBe(2500)
    expect(truncated).toBe(false)
    expect(t.calls.length).toBe(3)
    // Every page orders sort then tiebreak, in the order the cursor assumes.
    for (const c of t.calls) expect(c.orders).toEqual([{ column: 'at', opts: { ascending: false } }, { column: 'id', opts: { ascending: false } }])
  })

  it('a row inserted at the top between pages is not returned twice and no row is skipped', async () => {
    const rows: Row[] = Array.from({ length: 1500 }, (_, i) => ({ id: idOf(i), at: ts(i) }))
    // Newest-first: the new row sorts above everything already read, which would shift an OFFSET page 2 by one.
    const t = makeTable(rows, { afterPage: (n) => { if (n === 1) rows.push({ id: 'id-NEW', at: '2026-02-01T00:00:00+00:00' }) } })
    const { rows: got } = await fetchKeysetRows<Row>(t.build, { sort: { column: 'at', ascending: false }, maxRows: 5000 })
    const ids = got.map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).not.toContain('id-NEW')
    for (let i = 0; i < 1500; i++) expect(ids).toContain(idOf(i))
  })

  it('one row past the cap exports exactly the cap and reports truncated; exactly the cap does not', async () => {
    const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ id: idOf(i), at: ts(i) }))
    const over = await fetchKeysetRows<Row>(makeTable(mk(2001)).build, { sort: { column: 'at', ascending: false }, maxRows: 2000 })
    expect(over.rows).toHaveLength(2000)
    expect(over.truncated).toBe(true)
    const exact = await fetchKeysetRows<Row>(makeTable(mk(2000)).build, { sort: { column: 'at', ascending: false }, maxRows: 2000 })
    expect(exact.rows).toHaveLength(2000)
    expect(exact.truncated).toBe(false)
  })

  it('rows tied on the sort column are split by id across a page boundary: none lost, none repeated', async () => {
    // 1,500 rows ALL sharing one timestamp: the page boundary falls inside the tie group.
    const rows: Row[] = Array.from({ length: 1500 }, (_, i) => ({ id: idOf(i), at: '2026-01-01T00:00:00+00:00' }))
    const { rows: got } = await fetchKeysetRows<Row>(makeTable(rows).build, { sort: { column: 'at', ascending: false }, maxRows: 5000 })
    expect(got.map((r) => r.id)).toEqual(rows.map((r) => r.id).sort().reverse())
  })

  it('ascending sort with a mixed tiebreak direction (created_at desc, id asc) follows that exact order', async () => {
    const rows: Row[] = Array.from({ length: 1200 }, (_, i) => ({ id: idOf(i), at: ts(i % 3) }))
    const { rows: got } = await fetchKeysetRows<Row>(makeTable(rows).build, { sort: { column: 'at', ascending: false }, tiebreakAscending: true, maxRows: 5000 })
    expect(got).toHaveLength(1200)
    expect(new Set(got.map((r) => r.id)).size).toBe(1200)
    const expected = [...rows].sort((a, b) => (a.at === b.at ? (a.id < b.id ? -1 : 1) : a.at! < b.at! ? 1 : -1))
    expect(got.map((r) => r.id)).toEqual(expected.map((r) => r.id))
  })

  it('a nullable ascending sort crosses from the dated rows into the null group with no row lost or repeated', async () => {
    // 1,400 dated + 700 null: the first page boundary is inside the dated rows, the second inside the null group.
    const rows: Row[] = [
      ...Array.from({ length: 1400 }, (_, i) => ({ id: idOf(i), at: i < 700 ? '2026-01-01' : '2026-01-02' })),
      ...Array.from({ length: 700 }, (_, i) => ({ id: idOf(1400 + i), at: null })),
    ]
    const t = makeTable(rows)
    const { rows: got } = await fetchKeysetRows<Row>(t.build, { sort: { column: 'at', ascending: true, nullable: true }, maxRows: 5000 })
    const expected = [...rows].sort((a, b) => (a.at === b.at ? (a.id < b.id ? -1 : 1) : a.at === null ? 1 : b.at === null ? -1 : a.at < b.at ? -1 : 1))
    expect(got.map((r) => r.id)).toEqual(expected.map((r) => r.id))
    // The nulls are ordered last explicitly, not left to the default.
    expect(t.calls[0].orders[0]).toEqual({ column: 'at', opts: { ascending: true, nullsFirst: false } })
  })

  it('a nullable descending sort (nulls first) walks the null group, then the dated rows', async () => {
    const rows: Row[] = [
      ...Array.from({ length: 1300 }, (_, i) => ({ id: idOf(i), at: null })),
      ...Array.from({ length: 800 }, (_, i) => ({ id: idOf(1300 + i), at: ts(i) })),
    ]
    const { rows: got } = await fetchKeysetRows<Row>(makeTable(rows).build, { sort: { column: 'at', ascending: false, nullable: true }, maxRows: 5000 })
    expect(got).toHaveLength(2100)
    expect(new Set(got.map((r) => r.id)).size).toBe(2100)
    expect(got.slice(0, 1300).every((r) => r.at === null)).toBe(true)
  })

  it('with no sort column it pages by the tiebreak alone', async () => {
    const rows: Row[] = Array.from({ length: 1800 }, (_, i) => ({ id: idOf(i), at: null }))
    const t = makeTable(rows)
    const { rows: got } = await fetchKeysetRows<Row>(t.build, { sort: null, maxRows: 5000 })
    expect(got.map((r) => r.id)).toEqual(rows.map((r) => r.id))
    expect(t.calls[0].orders).toEqual([{ column: 'id', opts: { ascending: true } }])
  })

  it('a later page that errors rejects, so the caller can answer 500 instead of a short file', async () => {
    const rows: Row[] = Array.from({ length: 2500 }, (_, i) => ({ id: idOf(i), at: ts(i) }))
    let n = 0
    const t = makeTable(rows)
    const build = () => {
      const q = t.build()
      const limit = q.limit
      q.limit = async (x: number) => (++n > 1 ? { data: null, error: { message: 'boom' }, status: 500 } : limit(x))
      return q
    }
    await expect(fetchKeysetRows<Row>(build, { sort: { column: 'at', ascending: false }, maxRows: 5000 })).rejects.toThrow('boom')
  })
})

describe('sortByColumnNullsLastThenId', () => {
  it('orders like .order(col, asc) + id asc: dated rows by date then id, rows with no date last (by id), input untouched', () => {
    const rows: Row[] = [
      { id: 'b', at: null }, { id: 'd', at: '2026-01-02' }, { id: 'a', at: null }, { id: 'c', at: '2026-01-02' }, { id: 'e', at: '2026-01-01' },
    ]
    expect(sortByColumnNullsLastThenId(rows, 'at').map((r) => r.id)).toEqual(['e', 'c', 'd', 'a', 'b'])
    expect(rows[0].id).toBe('b')
  })
})
