// A tiny in-memory PostgREST stand-in for the raw-export route tests: tables are
// plain row arrays, the builder applies eq / neq / in / is / gte / lte / or
// (alias form) / order / range / single / maybeSingle exactly like the real one for
// the shapes the exports use, and records every `.in()` id list so a test can prove
// no request ever carried an out-of-scope detachment id. Embedded relations are
// pre-baked into the rows (e.g. `employees: {...}`); dotted filters read into them.
type Row = Record<string, unknown>

export type FakeCall = {
  table: string; ins: Array<{ col: string; ids: unknown[] }>; deletedAtFiltered: boolean
  /** `.or()` expressions that are not the alias form (e.g. servedOrFilter): recorded, NOT applied. Such a filter is only a coarse
   *  pre-filter whose exact post-filter lives in code, so the fake leaves the rows alone and a test asserts the expression. */
  ors: string[]
}

function get(row: Row, col: string): unknown {
  return col.split('.').reduce<unknown>((acc, k) => (acc == null ? acc : (acc as Row)[k]), row)
}

/**
 * Make reads of one table fail like supabase-js does (an `error` in the response,
 * never a throw). `whenEq` limits it to queries carrying that `.eq(col, val)`
 * (e.g. only the lookup of one employee's assignments); `status: 0` models a dead
 * connection, where PostgREST gives no answer at all.
 */
export type FakeRpcs = Record<string, (args: unknown) => { data?: unknown; error?: { message: string } | null }>

export type InjectedError = { message?: string; status?: number; whenEq?: [string, unknown] }

export function fakeSupabase(
  tables: Record<string, Row[]>,
  opts: {
    userId?: string
    errors?: Record<string, InjectedError>
    /** RPC stubs by function name; an unlisted RPC answers with an error, like an unreachable function. */
    rpcs?: FakeRpcs
  } = {},
) {
  const calls: FakeCall[] = []
  const client = {
    auth: { getUser: async () => ({ data: { user: opts.userId ? { id: opts.userId } : null } }) },
    rpc: async (name: string, args: unknown) => {
      const fn = opts.rpcs?.[name]
      if (!fn) return { data: null, error: { message: `no stub for rpc ${name}` }, status: 404 }
      const r = fn(args)
      return { data: r.data ?? null, error: r.error ?? null, status: r.error ? 500 : 200 }
    },
    from(table: string) {
      const preds: Array<(r: Row) => boolean> = []
      const call: FakeCall = { table, ins: [], deletedAtFiltered: false, ors: [] }
      calls.push(call)
      const eqs: Array<[string, unknown]> = []
      let rangeFrom = 0
      let rangeTo = Infinity
      const run = () => {
        const all = (tables[table] ?? []).filter((r) => preds.every((p) => p(r)))
        return all.slice(rangeFrom, rangeTo === Infinity ? undefined : rangeTo + 1)
      }
      const injected = (): InjectedError | null => {
        const e = opts.errors?.[table]
        if (!e) return null
        return !e.whenEq || eqs.some(([c, v]) => c === e.whenEq![0] && v === e.whenEq![1]) ? e : null
      }
      const result = () => {
        const e = injected()
        if (e) return { data: null, error: e.status === 0 ? null : { message: e.message ?? 'injected failure' }, status: e.status ?? 500 }
        return { data: run(), error: null, status: 200 }
      }
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (c: string, v: unknown) => { eqs.push([c, v]); preds.push((r) => get(r, c) === v); return b },
        neq: (c: string, v: unknown) => { preds.push((r) => get(r, c) !== v); return b },
        in: (c: string, ids: unknown[]) => { call.ins.push({ col: c, ids }); preds.push((r) => ids.includes(get(r, c))); return b },
        is: (c: string, v: unknown) => {
          if (c === 'deleted_at') call.deletedAtFiltered = true
          preds.push((r) => (get(r, c) ?? null) === v); return b
        },
        gte: (c: string, v: string) => { preds.push((r) => String(get(r, c)) >= v); return b },
        lte: (c: string, v: string) => { preds.push((r) => String(get(r, c)) <= v); return b },
        or: (expr: string) => {
          if (!/^[\w.]+\.(eq|cs)\.[^,()]*(,[\w.]+\.(eq|cs)\.[^,()]*)*$/.test(expr)) { call.ors.push(expr); return b }
          // aliasMatchOr form: `col.eq.X,col.cs.{X}`
          const clauses = expr.split(',').map((cl) => {
            const m = /^([\w.]+)\.(eq|cs)\.(.*)$/.exec(cl)!
            return { col: m[1], op: m[2], val: m[3].replace(/^\{|\}$/g, '') }
          })
          preds.push((r) => clauses.some((cl) => {
            const v = get(r, cl.col)
            return cl.op === 'eq' ? v === cl.val : Array.isArray(v) && v.includes(cl.val)
          }))
          return b
        },
        order: () => b,
        range: (f: number, t: number) => { rangeFrom = f; rangeTo = t; return b },
        limit: () => b,
        single: async () => { const r = result(); return { ...r, data: r.error || r.status === 0 ? null : (run()[0] ?? null) } },
        maybeSingle: async () => { const r = result(); return { ...r, data: r.error || r.status === 0 ? null : (run()[0] ?? null) } },
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
          Promise.resolve(result()).then(res, rej),
      }
      return b
    },
  }
  return { client, calls }
}
