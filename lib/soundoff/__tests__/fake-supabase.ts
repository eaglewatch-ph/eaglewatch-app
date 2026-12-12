// Scripted supabase stand-in for behavioural tests of the sound-off write
// paths. Every query is a chainable, awaitable builder; what it resolves to is
// scripted per table and per operation (select / insert / update / delete).
// A script entry is a result or a queue of results consumed in call order (the
// last one repeats), so a test can say "first read finds nothing, the re-read
// after the refused insert finds the existing row". An entry may also be a function of the call's
// filter chain, so a test can answer per row ("store A is active, store B is closed").
//
// Filters are NOT applied, but each call records its filter chain
// (`filters: [['eq','id','so-1'], ['is','deleted_at',null]]`) so a test can
// assert a write is pinned to the right row. RPCs are scripted by name via
// `rpc` (a result, or a function of the args); an unscripted RPC resolves
// `{ data: null, error: null }`, and every RPC is recorded in `rpcCalls`.

export type Result = { data?: unknown; error?: unknown }
type Script = Result | Result[] | ((filters: Filter[]) => Result)
type Op = 'select' | 'insert' | 'update' | 'delete'
export type TableScript = Partial<Record<Op, Script>>
export type Filter = [fn: string, ...args: unknown[]]
export type Call = { table: string; op: Op; payload?: unknown; filters: Filter[]; headers?: Record<string, string>; returning?: unknown }
type RpcScript = Result | ((args: unknown) => Result)

const FILTER_FNS = new Set(['eq', 'neq', 'is', 'in', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'or', 'not', 'match'])

export const dayOffViolation = (table: 'guard_soundoffs' | 'sa_soundoffs') => ({
  code: '23505',
  message: `duplicate key value violates unique constraint "${table}_one_day_off_per_pht_day"`,
  details: 'Key (guard_id, (submitted_at at time zone \'Asia/Manila\')::date)=(g1, 2026-09-30) already exists.',
})

export const clientSubmissionViolation = (table: string) => ({
  code: '23505',
  message: `duplicate key value violates unique constraint "${table}_client_submission_id_key"`,
  details: 'Key (client_submission_id)=(cs-1) already exists.',
})

export function fakeSupabase(opts: {
  user?: { id: string } | null
  tables: Record<string, TableScript>
  rpc?: Record<string, RpcScript>
}) {
  const calls: Call[] = []
  const rpcCalls: { fn: string; args: unknown }[] = []
  const cursor = new Map<string, number>()

  function resolve(table: string, op: Op, filters: Filter[]): Result {
    const script = opts.tables[table]?.[op]
    // An unscripted DTR-cell read is "no cells" (the locked writes read the guard's existing cells on every non-admin judgment and
    // refuse on a failed read, so a test that does not care about cells must not fail closed).
    if (script === undefined) return table === 'dtr_entries' && op === 'select' ? { data: [], error: null } : { data: null, error: null }
    if (typeof script === 'function') return script(filters)
    if (!Array.isArray(script)) return script
    const key = `${table}:${op}`
    const i = cursor.get(key) ?? 0
    cursor.set(key, i + 1)
    return script[Math.min(i, script.length - 1)] ?? { data: null, error: null }
  }

  function builder(table: string) {
    let op: Op = 'select'
    let payload: unknown
    const filters: Filter[] = []
    const headers: Record<string, string> = {}
    let returning: unknown
    let settled: Result | null = null
    const settle = () => (settled ??= (calls.push({ table, op, payload, filters, ...(Object.keys(headers).length ? { headers } : {}), ...(op !== 'select' && returning !== undefined ? { returning } : {}) }), resolve(table, op, filters)))
    const b: Record<string, unknown> = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') {
          return (res: (v: Result) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve(settle()).then(res, rej)
        }
        return (...args: unknown[]) => {
          if (FILTER_FNS.has(prop)) filters.push([prop, ...args])
          if (prop === 'setHeader') headers[args[0] as string] = args[1] as string
          if (prop === 'select') returning = args[0]
          if (prop === 'insert' || prop === 'update' || prop === 'delete') {
            op = prop
            payload = args[0]
          }
          // select() after insert/update keeps the write op.
          return b
        }
      },
    })
    return b
  }

  const client = {
    auth: { getUser: async () => ({ data: { user: opts.user === undefined ? { id: 'u1' } : opts.user } }) },
    from: (table: string) => builder(table),
    rpc: async (fn: string, args?: unknown): Promise<Result> => {
      rpcCalls.push({ fn, args })
      const script = opts.rpc?.[fn]
      // The per-guard locked write RPCs (#2355) stand in for the UPDATE they replace: an unscripted one records the write it commits
      // as an `update` call on guard_soundoffs (pinned to the row id and a live row), resolves it through the table's `update` script
      // (an error is the RPC's error, an empty result is `gone`: the row was trashed meanwhile) and, for an edit, records the
      // un-confirm of the anchored DTR cell it now does in the same transaction.
      if (script === undefined && (fn === 'trash_guard_soundoff_locked' || fn === 'edit_guard_soundoff_locked')) {
        const a = args as { p_id: string; p_actor: string; p_patch?: unknown; p_unconfirm_date?: string | null; p_expected_row?: { guard_id?: string } }
        const filters: Filter[] = [['eq', 'id', a.p_id], ['is', 'deleted_at', null]]
        const payload = fn === 'edit_guard_soundoff_locked' ? a.p_patch : { deleted_by: a.p_actor }
        calls.push({ table: 'guard_soundoffs', op: 'update', payload, filters })
        const r = resolve('guard_soundoffs', 'update', filters)
        if (r.error) return { data: null, error: r.error }
        const gone = Array.isArray(r.data) && r.data.length === 0
        if (fn === 'edit_guard_soundoff_locked' && a.p_unconfirm_date && !gone) {
          const dtrFilters: Filter[] = [['eq', 'guard_id', a.p_expected_row?.guard_id], ['eq', 'work_date', a.p_unconfirm_date]]
          calls.push({ table: 'dtr_entries', op: 'update', payload: { confirmed_by: null, confirmed_at: null }, filters: dtrFilters })
        }
        return { data: { status: gone ? 'gone' : 'ok' }, error: null }
      }
      if (script === undefined) return { data: null, error: null }
      return typeof script === 'function' ? script(args) : script
    },
    storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: () => ({ data: { publicUrl: 'x' } }) }) },
  }
  return { client, calls, rpcCalls }
}
