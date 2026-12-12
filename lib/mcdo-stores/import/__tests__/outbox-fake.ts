// In-memory stand-in for the service-role client the notice outbox uses: the claim / guard / progress / finish UPDATEs on mcdo_store_imports (eq, is, not, or, select, order,
// limit), and the paged reads of mcdo_stores / employees / detachments the renderers make (in, not, range, maybeSingle). Shared by the outbox tests.
type Row = Record<string, any>

export function makeOutboxFake() {
  const fake = {
    /** mcdo_store_imports rows */
    rows: [] as Row[],
    /** other tables, by name */
    tables: {} as Record<string, Row[]>,
    /** Return 'error' to fail a write (op = 'update' | 'select'). */
    inject: null as ((table: string, op: string, payload: Row | undefined, matched: Row[]) => 'error' | undefined) | null,
    admin: null as unknown as never,
  }
  function builder(table: string) {
    let op = 'select'; let payload: Row | undefined; let range: [number, number] | undefined
    const f: ((r: Row) => boolean)[] = []
    const b: Record<string, any> = {}
    b.update = (p: Row) => { op = 'update'; payload = p; return b }
    b.select = () => b
    b.eq = (c: string, v: unknown) => { f.push((r) => r[c] === v); return b }
    b.in = (c: string, ids: unknown[]) => { f.push((r) => ids.includes(r[c])); return b }
    b.not = (c: string, o?: string, v?: unknown) => { if (o === 'is' && v === null) f.push((r) => r[c] != null); return b }
    b.is = (c: string) => { f.push((r) => r[c] == null); return b }
    b.or = (s: string) => { const lim = /notices_claimed_at\.lt\.(.+)$/.exec(s)![1]; f.push((r) => r.notices_claim == null || r.notices_claimed_at < lim); return b }
    b.order = () => b
    b.limit = () => b
    b.range = (a: number, z: number) => { range = [a, z]; return b }
    const run = () => {
      const source = table === 'mcdo_store_imports' ? fake.rows : (fake.tables[table] ?? [])
      let matched = source.filter((r) => f.every((p) => p(r)))
      if (fake.inject?.(table, op, payload, matched) === 'error') return { data: null, error: { code: 'XX000' } }
      if (op === 'update') for (const r of matched) Object.assign(r, payload)
      if (range) matched = matched.slice(range[0], range[1] + 1)
      return { data: structuredClone(matched), error: null }
    }
    b.maybeSingle = async () => { const r = run(); return r.error ? r : { data: (r.data as Row[])[0] ?? null, error: null } }
    b.then = (resolve: (v: unknown) => void) => resolve(run())
    return b
  }
  fake.admin = { from: (t: string) => builder(t) } as never
  return fake
}
