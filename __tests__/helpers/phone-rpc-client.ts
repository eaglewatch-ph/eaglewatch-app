// A fake supabase client for loaders that read guard names from tables and guard PHONES from the gated RPCs
// (lib/manpower/guard-phones.ts). Tables resolve to their rows (a function sees the recorded chain so one table can answer
// several queries differently); each rpc() builder honours .order() / .range() like PostgREST, and a value of
// `{ error }` makes that RPC fail the way supabase-js reports it.
type Row = Record<string, unknown>
export type ChainOp = [method: string, args: unknown[]]
type TableRows = Row[] | ((ops: ChainOp[]) => Row[]) | { error: string }
type RpcRows = Row[] | { error: string }

export interface PhoneRpcClientOptions {
  tables?: Record<string, TableRows>
  rpcs?: Record<string, RpcRows>
}

const isError = (v: unknown): v is { error: string } => !!v && !Array.isArray(v) && typeof v === 'object' && 'error' in (v as object)

export function phoneRpcClient(opts: PhoneRpcClientOptions = {}) {
  const rpcCalls: Array<{ fn: string; args: unknown }> = []
  const fromCalls: Array<{ table: string; ops: ChainOp[] }> = []
  const client = {
    rpcCalls,
    fromCalls,
    from(table: string) {
      const ops: ChainOp[] = []
      fromCalls.push({ table, ops })
      let range: [number, number] | null = null
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'neq', 'is', 'in', 'not', 'or', 'ilike', 'order', 'limit', 'gte', 'lte', 'maybeSingle']) {
        b[m] = (...a: unknown[]) => { ops.push([m, a]); return b }
      }
      b.range = (from: number, to: number) => { ops.push(['range', [from, to]]); range = [from, to]; return b }
      b.then = (resolve: (v: { data: Row[] | null; error: { message: string } | null }) => unknown) => {
        const t = opts.tables?.[table]
        if (isError(t)) return resolve({ data: null, error: { message: t.error } })
        const rows = typeof t === 'function' ? t(ops) : (t ?? [])
        return resolve({ data: range ? rows.slice(range[0], range[1] + 1) : rows, error: null })
      }
      return b
    },
    rpc(fn: string, args?: Record<string, unknown>) {
      rpcCalls.push({ fn, args })
      let range: [number, number] | null = null
      const b: Record<string, unknown> = {}
      b.order = () => b
      b.range = (from: number, to: number) => { range = [from, to]; return b }
      b.then = (resolve: (v: { data: Row[] | null; error: { message: string } | null }) => unknown) => {
        const t = opts.rpcs?.[fn]
        if (isError(t)) return resolve({ data: null, error: { message: t.error } })
        const rows = (t ?? []) as Row[]
        return resolve({ data: range ? rows.slice(range[0], range[1] + 1) : rows, error: null })
      }
      return b
    },
  }
  return client
}
