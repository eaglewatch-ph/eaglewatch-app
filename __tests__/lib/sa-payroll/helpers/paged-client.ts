// Shared in-memory PostgREST stand-in for the SA payroll readers: honours .in(<col>) and
// .range(), records every request, and injects errors deterministically.
//
// The request ORDINAL is captured when the builder is CREATED, not when its thenable resolves:
// selectAllInChunks starts every chunk's first page concurrently (Promise.all), so all builders
// can exist before any resolves. Reading a mutable counter (requests.length) at resolve time
// makes "fail request 2" match NOTHING (it would be 3 by then) and the failure test proves
// nothing. failWhen receives the request's own facts, so it is deterministic under concurrency.

export type Op = [string, unknown[]]
export type Req = { ordinal: number; table: string; ops: Op[]; ids: string[]; range: [number, number] | null }

export function pagedClient<R extends { sa_id: string }>(rows: R[], opts: { failWhen?: (r: Req) => boolean } = {}) {
  const requests: Req[] = []
  const client = {
    from: (table: string) => {
      const req: Req = { ordinal: requests.length + 1, table, ops: [], ids: [], range: null } // captured at creation
      requests.push(req)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = new Proxy({}, {
        get(_t2, prop: string) {
          if (prop === 'then') return (res: (v: unknown) => unknown) => {
            const inOp = req.ops.find(([n]) => n === 'in')
            req.ids = inOp ? (inOp[1] as [string, string[]])[1] : []
            const rangeOp = req.ops.find(([n]) => n === 'range')
            req.range = rangeOp ? (rangeOp[1] as [number, number]) : null
            if (opts.failWhen?.(req)) return res({ data: null, error: { message: 'boom' } })
            const mine = rows.filter((r) => req.ids.includes(r.sa_id))
            return res({ data: req.range ? mine.slice(req.range[0], req.range[1] + 1) : mine, error: null })
          }
          return (...a: unknown[]) => { req.ops.push([prop, a]); return b }
        },
      })
      return b
    },
  }
  return { client: client as never, requests }
}
