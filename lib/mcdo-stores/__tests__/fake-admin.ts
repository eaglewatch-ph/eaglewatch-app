// Tiny chainable Supabase fake for the McDo store actions: records every call, answers
// `.single()` / awaited lists per table, and records `rpc()` so a test can assert the
// invalidate call (and that nothing wrote uir_mcdo_sends directly).
export type Call = { table?: string; op: string; args: unknown[] }
export type Filters = Record<string, unknown>

export function makeFakeAdmin(opts: {
  single?: (table: string, filters: Filters) => unknown
  list?: (table: string, filters: Filters) => unknown
  rpc?: (fn: string, args: Record<string, unknown>) => unknown
  /** The answer of an awaited write (update / delete / insert / upsert); default: success. */
  write?: (table: string, op: string, filters: Filters) => unknown
} = {}) {
  const calls: Call[] = []
  const admin = {
    calls,
    rpc(fn: string, args: Record<string, unknown>) {
      calls.push({ op: 'rpc', args: [fn, args] })
      const r = opts.rpc ? opts.rpc(fn, args) : { data: 0, error: null }
      if (r instanceof Error) return Promise.reject(r)
      return Promise.resolve(r)
    },
    from(table: string) {
      const filters: Filters = {}
      let writing = false
      let writeOp = ''
      const q: Record<string, unknown> = {}
      const rec = (op: string) => (...args: unknown[]) => {
        calls.push({ table, op, args })
        if (op === 'eq' || op === 'neq') filters[`${op}:${String(args[0])}`] = args[1]
        if (op === 'eq') filters[String(args[0])] = args[1]
        if (op === 'in') filters[`in:${String(args[0])}`] = args[1]
        if (op === 'update' || op === 'delete' || op === 'upsert' || op === 'insert') { writing = true; writeOp = op }
        return q
      }
      for (const m of ['select', 'eq', 'neq', 'in', 'not', 'limit', 'order', 'range', 'contains', 'gt', 'is', 'update', 'delete', 'upsert', 'insert']) q[m] = rec(m)
      q.single = () => Promise.resolve(opts.single ? opts.single(table, filters) : { data: null, error: null })
      q.maybeSingle = q.single
      q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(writing ? (opts.write ? opts.write(table, writeOp, filters) : { data: [], error: null }) : opts.list ? opts.list(table, filters) : { data: [], error: null }).then(resolve, reject)
      return q
    },
  }
  return admin
}

export const rpcCalls = (a: ReturnType<typeof makeFakeAdmin>) =>
  a.calls.filter((c) => c.op === 'rpc').map((c) => ({ fn: c.args[0] as string, args: c.args[1] as Record<string, unknown> }))
