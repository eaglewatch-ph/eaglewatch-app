// A tiny chainable stand-in for the Supabase client for the Past digests loaders and the preview: every builder method records its
// call and returns the builder; awaiting it (or maybeSingle) resolves the table's configured result. Not a test file. Synthetic data only.
export type FakeResult = { data: unknown; error: { code?: string; message: string } | null }
export type FakeCall = { table: string; op: string; args: unknown[] }

export function fakeSb(results: Record<string, FakeResult | FakeResult[]>) {
  const calls: FakeCall[] = []
  const used: Record<string, number> = {}
  const next = (table: string): FakeResult => {
    const r = results[table] ?? { data: [], error: null }
    if (!Array.isArray(r)) return r
    const i = used[table] ?? 0
    used[table] = i + 1
    return r[Math.min(i, r.length - 1)]
  }
  const sb = {
    from(table: string) {
      const q: Record<string, unknown> = {}
      for (const op of ['select', 'eq', 'in', 'or', 'order', 'limit', 'lt', 'gt']) {
        q[op] = (...args: unknown[]) => { calls.push({ table, op, args }); return q }
      }
      q.maybeSingle = () => { calls.push({ table, op: 'maybeSingle', args: [] }); return Promise.resolve(next(table)) }
      q.then = (res: (v: FakeResult) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(next(table)).then(res, rej)
      return q
    },
  }
  return { sb, calls }
}
