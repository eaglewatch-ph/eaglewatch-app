// __tests__/lib/sa-payroll/helpers/memory-supabase.ts
// Minimal in-memory PostgREST stand-in so tests run the REAL loaders end to end.
// Supports select/eq/in/is/gte/lte/lt/or(and-groups)/order/range/limit/maybeSingle over pre-shaped rows (embedded
// relations are already nested in the fixture). Comparison is plain string compare — use Z-form
// timestamps in fixtures. Failures are injected per table, optionally per request, and resolve as
// { data: null, error } — exactly what supabase-js does (it does not throw).
// RPC: `rpc('sa_first_soundoff_dates', { p_sa_ids })` is answered from the sa_soundoffs fixture (MIN(submitted_at) per sa_id over live rows,
// absent SA = no live row, like the SQL function). It is recorded in `calls` as table `rpc:sa_first_soundoff_dates` (filters = [['rpc', [args]]])
// and fails through `fail: [{ table: 'rpc:sa_first_soundoff_dates' }]`. Any other rpc name fails loudly (an unknown stand-in is never a quiet success).
// RESPONSE CEILING: like PostgREST, a response never carries more than `maxRows` rows (default 1,000) whatever
// .range()/.limit() asked for, and the truncation is SILENT (error: null). A reader that does not page therefore
// loses rows in tests exactly as it would in production. Every call is recorded with its range for assertions.
type Row = Record<string, unknown>
type Filter = [string, unknown[]]
/** `lost: true` models a network failure that never reached the server: supabase-js RESOLVES `{ data: null, error: null, status: 0 }` (no throw, no error). */
export type InjectedFailure = { table: string; lost?: true; when?: (f: { filters: Filter[]; range: [number, number] | null; orders: Array<[string, boolean]> }) => boolean }

/** Inject this to fail the batched first-sound-off read (`sa_first_soundoff_dates`) and nothing else. */
export const FIRST_SOUNDOFF_FAILS: InjectedFailure = { table: 'rpc:sa_first_soundoff_dates' }

/** PostgREST `.or()` for the shape the SP ledger reads use: `and(col.op.val,col.op.val),and(...)` (gte/lte/lt/gt/eq). A null column never matches, like SQL. */
function matchesOr(r: Row, expr: string): boolean {
  const groups = expr.match(/and\(([^)]*)\)/g) ?? []
  return groups.some((g) => g.slice(4, -1).split(',').every((term) => {
    const [col, op, ...rest] = term.split('.')
    const v = r[col]
    if (v === null || v === undefined) return false
    const x = String(v), y = rest.join('.')
    return op === 'gte' ? x >= y : op === 'lte' ? x <= y : op === 'lt' ? x < y : op === 'gt' ? x > y : op === 'eq' ? x === y : false
  }))
}

export function memorySupabase(tables: Record<string, Row[]>, opts: { fail?: InjectedFailure[]; maxRows?: number } = {}) {
  const calls: Array<{ table: string; filters: Filter[]; range: [number, number] | null }> = []
  const client = {
    rpc(name: string, args: { p_sa_ids?: string[] }) {
      const table = `rpc:${name}`
      const settle = () => {
        calls.push({ table, filters: [['rpc', [args]]], range: null })
        if ((opts.fail ?? []).some((x) => x.table === table && (!x.when || x.when({ filters: [['rpc', [args]]], range: null, orders: [] })))) {
          return { data: null, error: { message: `injected failure on ${table}` } }
        }
        if (name !== 'sa_first_soundoff_dates') return { data: null, error: { message: `memorySupabase has no stand-in for rpc ${name}` } }
        const ids = args.p_sa_ids ?? []
        const first = new Map<string, string>()
        for (const r of tables.sa_soundoffs ?? []) {
          if (!ids.includes(r.sa_id as string) || (r.deleted_at ?? null) !== null) continue
          const at = String(r.submitted_at)
          const cur = first.get(r.sa_id as string)
          if (cur === undefined || at < cur) first.set(r.sa_id as string, at)
        }
        return { data: [...first].map(([sa_id, first_at]) => ({ sa_id, first_at })), error: null }
      }
      return { then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(settle()).then(res, rej) }
    },
    from(table: string) {
      const filters: Filter[] = []
      const orders: Array<[string, boolean]> = []
      let single = false, range: [number, number] | null = null, limit: number | null = null
      const settle = () => {
        calls.push({ table, filters: [...filters], range })
        const injected = (opts.fail ?? []).find((x) => x.table === table && (!x.when || x.when({ filters, range, orders })))
        if (injected?.lost) return { data: null, error: null, status: 0 }
        if (injected) {
          return { data: null, error: { message: `injected failure on ${table}` } }
        }
        let out = [...(tables[table] ?? [])]
        for (const [op, a] of filters) {
          const col = a[0] as string
          if (op === 'eq') out = out.filter((r) => r[col] === a[1])
          else if (op === 'in') out = out.filter((r) => (a[1] as unknown[]).includes(r[col]))
          else if (op === 'is') out = out.filter((r) => (r[col] ?? null) === a[1])
          else if (op === 'gte') out = out.filter((r) => String(r[col]) >= String(a[1]))
          else if (op === 'lt') out = out.filter((r) => String(r[col]) < String(a[1]))
          else if (op === 'lte') out = out.filter((r) => String(r[col]) <= String(a[1]))
          else if (op === 'or') out = out.filter((r) => matchesOr(r, a[0] as string))
        }
        for (const [col, asc] of [...orders].reverse()) out.sort((x, y) => (String(x[col]) < String(y[col]) ? -1 : String(x[col]) > String(y[col]) ? 1 : 0) * (asc ? 1 : -1))
        if (range) out = out.slice(range[0], range[1] + 1)
        if (limit !== null) out = out.slice(0, limit)
        out = out.slice(0, opts.maxRows ?? 1000)   // the silent PostgREST ceiling
        return { data: single ? (out[0] ?? null) : out, error: null }
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(settle()).then(res, rej)
          return (...a: unknown[]) => {
            if (prop === 'order') orders.push([a[0] as string, (a[1] as { ascending?: boolean } | undefined)?.ascending !== false])
            else if (prop === 'range') range = [a[0] as number, a[1] as number]
            else if (prop === 'limit') limit = a[0] as number
            else if (prop === 'maybeSingle' || prop === 'single') single = true
            else if (['eq', 'in', 'is', 'gte', 'lt', 'lte', 'or'].includes(prop)) filters.push([prop, a])
            return b
          }
        },
      })
      return b
    },
  }
  return { client: client as never, calls }
}
