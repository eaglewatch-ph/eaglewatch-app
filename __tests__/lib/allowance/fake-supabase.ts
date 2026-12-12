// In-memory PostgREST stand-in for allowance tests. Filters: eq, neq, in, is, not(col,'is',v), lte, gte and
// or('col.is.null,col.gte.X') (a row WITHOUT the column passes lte/gte, so undated fixtures work). or() also understands servedOrFilter(date). `cap` models the
// PostgREST max-rows response ceiling for both paged (.range) and unpaged (await) reads; `.order(col, { ascending })` is HONOURED
// (a stable multi-key sort applied before cap/range, so paging order is real); `fail` makes one table's reads (head counts too) error;
// `hide` simulates RLS (rows a viewer cannot see never reach the query). `.select(_, { head: true })` resolves { count }.
type Row = Record<string, unknown>
export interface InCall { table: string; column: string; n: number }
export interface FakeOpts { cap?: number; fail?: string; hide?: (table: string, row: Row) => boolean }

interface FakeResult { data: Row[] | null; error: { message: string } | null; status: number; count?: number }
export interface FakeQuery extends PromiseLike<FakeResult> {
  select(cols?: string, o?: { head?: boolean }): FakeQuery
  eq(c: string, v: unknown): FakeQuery
  neq(c: string, v: unknown): FakeQuery
  in(c: string, vs: unknown[]): FakeQuery
  is(c: string, v: unknown): FakeQuery
  not(c: string, op: string, v: unknown): FakeQuery
  lte(c: string, v: unknown): FakeQuery
  gte(c: string, v: unknown): FakeQuery
  or(expr: string): FakeQuery
  order(c: string, o?: { ascending?: boolean }): FakeQuery
  limit(n?: number): FakeQuery
  range(a: number, b: number): Promise<FakeResult>
}

export function fakeSupabase(tables: Record<string, Row[]>, inLog: InCall[] = [], opts: FakeOpts = {}) {
  const cap = opts.cap ?? Infinity
  return {
    from(table: string) {
      let rows = (tables[table] ?? []).filter((r) => !opts.hide?.(table, r))
      let head = false
      const orders: { c: string; asc: boolean }[] = []
      const ordered = (): Row[] => {
        if (orders.length === 0) return rows
        return [...rows].sort((x, y) => {
          for (const { c, asc } of orders) {
            const a = String(x[c] ?? ''), b = String(y[c] ?? '')
            if (a !== b) return (a < b ? -1 : 1) * (asc ? 1 : -1)
          }
          return 0
        })
      }
      const result = (data: Row[]): FakeResult =>
        opts.fail === table ? { data: null, error: { message: 'boom' }, status: 500 } : { data, error: null, status: 200 }
      const q: FakeQuery = {
        select: (_cols?: string, o?: { head?: boolean }) => { head = !!o?.head; return q },
        eq: (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === v); return q },
        neq: (c: string, v: unknown) => { rows = rows.filter((r) => r[c] !== v); return q },
        in: (c: string, vs: unknown[]) => { inLog.push({ table, column: c, n: vs.length }); rows = rows.filter((r) => vs.includes(r[c])); return q },
        is: (c: string, v: unknown) => { rows = rows.filter((r) => (r[c] ?? null) === v); return q },
        not: (c: string, op: string, v: unknown) => { if (op === 'is') rows = rows.filter((r) => (r[c] ?? null) !== v); return q },
        lte: (c: string, v: unknown) => { rows = rows.filter((r) => r[c] == null || String(r[c]) <= String(v)); return q },
        gte: (c: string, v: unknown) => { rows = rows.filter((r) => r[c] == null || String(r[c]) >= String(v)); return q },
        or: (expr: string) => {
          // servedOrFilter(date): active stores, or terminated with end_date on/after the date (lib/detachments/served-on.ts)
          const served = /^status\.in\.\(([^)]*)\),and\(status\.eq\.terminated,end_date\.gte\.(\d{4}-\d{2}-\d{2})\)$/.exec(expr)
          if (served) {
            const active = served[1].split(',')
            rows = rows.filter((r) => active.includes(String(r.status)) || (r.status === 'terminated' && r.end_date != null && String(r.end_date) >= served[2]))
            return q
          }
          const conds = expr.split(',').map((p) => p.split('.'))             // [col, op, value]
          rows = rows.filter((r) => conds.some(([c, op, v]) =>
            op === 'is' ? (r[c] ?? null) === null : op === 'gte' ? r[c] != null && String(r[c]) >= v : op === 'lte' ? r[c] != null && String(r[c]) <= v : false))
          return q
        },
        order: (c: string, o?: { ascending?: boolean }) => { orders.push({ c, asc: o?.ascending !== false }); return q },
        limit: () => q,
        range: (a: number, b: number) => Promise.resolve(result(ordered().slice(a, Math.min(b + 1, a + cap)))),
        then: (ok, bad) =>
          Promise.resolve(head
            ? (opts.fail === table ? { data: null, count: undefined, error: { message: 'boom' }, status: 500 } : { data: null, count: rows.length, error: null, status: 200 })
            : result(ordered().slice(0, cap))).then(ok, bad),
      }
      return q
    },
  }
}
