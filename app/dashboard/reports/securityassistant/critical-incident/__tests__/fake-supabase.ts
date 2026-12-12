// Recording Supabase stand-in for the CI action tests. Every awaited query is an
// op: { table, kind, patch, columns, filters }. `respond(op)` decides the result,
// so a test can model a conditional UPDATE that matches no row ([]), a read error,
// or two requests racing for the same claim.
export type FakeOp = {
  table: string
  kind: 'select' | 'update' | 'upsert' | 'insert' | 'delete' | 'rpc'
  /** kind 'rpc' only: the function and its named args (table is `rpc:<name>`). */
  rpc?: { name: string; args: Record<string, unknown> }
  patch?: Record<string, unknown>
  columns?: string
  filters: [string, ...unknown[]][]
  terminal?: 'single' | 'maybeSingle' | 'then'
}
export type FakeResult = { data?: unknown; error?: { message: string } | null; count?: number }

export function hasFilter(op: FakeOp, method: string, ...args: unknown[]): boolean {
  return op.filters.some((f) => f[0] === method && args.every((a, i) => JSON.stringify(f[i + 1]) === JSON.stringify(a)))
}

export function createFakeSupabase(respond: (op: FakeOp) => FakeResult | undefined, user: { id: string } | null = { id: 'u1' }) {
  const ops: FakeOp[] = []
  function from(table: string) {
    const op: FakeOp = { table, kind: 'select', filters: [] }
    const settle = (terminal: FakeOp['terminal']) => {
      op.terminal = terminal
      ops.push(op)
      const r = respond(op) ?? {}
      return Promise.resolve({ data: r.data ?? null, error: r.error ?? null, count: r.count })
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b: any = {}
    b.select = (cols?: string) => { if (op.kind === 'select') op.columns = cols; return b }
    b.update = (patch: Record<string, unknown>) => { op.kind = 'update'; op.patch = patch; return b }
    b.upsert = (patch: Record<string, unknown>) => { op.kind = 'upsert'; op.patch = patch; return b }
    b.insert = (patch: Record<string, unknown>) => { op.kind = 'insert'; op.patch = patch; return b }
    b.delete = () => { op.kind = 'delete'; return b }
    for (const m of ['eq', 'neq', 'is', 'in', 'gt', 'gte', 'lt', 'lte', 'contains', 'overlaps', 'order', 'range', 'limit', 'not', 'or']) {
      b[m] = (...a: unknown[]) => { op.filters.push([m, ...a]); return b }
    }
    b.single = () => settle('single')
    b.maybeSingle = () => settle('maybeSingle')
    b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => settle('then').then(res, rej)
    return b
  }
  // supabase.rpc(): a recorded op like any query. Unless `respond` answers it, ci_claim_email_send WINS (a fresh token per call)
  // and ci_release_email_send reports a cleared claim, so a test only spells out the claim outcomes it cares about.
  let tokens = 0
  function rpc(name: string, args: Record<string, unknown>) {
    const op: FakeOp = { table: `rpc:${name}`, kind: 'rpc', rpc: { name, args }, filters: [] }
    ops.push(op)
    const r = respond(op)
    if (r && (r.data != null || r.error)) return Promise.resolve({ data: r.data ?? null, error: r.error ?? null })
    if (name === 'ci_claim_email_send') { tokens += 1; return Promise.resolve({ data: [{ outcome: 'won', token: `tok-${tokens}` }], error: null }) }
    return Promise.resolve({ data: name === 'ci_release_email_send' ? true : null, error: null })
  }
  const client = {
    rpc,
    auth: { getUser: async () => ({ data: { user } }) },
    from,
    storage: { from: () => ({ getPublicUrl: (p: string) => ({ data: { publicUrl: p } }) }) },
  }
  return { client, ops }
}
