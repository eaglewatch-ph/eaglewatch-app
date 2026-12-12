// A Supabase-shaped in-memory fake for the franchise list loader: select / eq (plain and embedded `table.col`) / in / order / range / head count.
// Rows of `guard_uirs` are stored already nested (the embed PostgREST would return), so `eq('uir_mcdo_sends.state', ...)` reads the embed.
// Synthetic data only.
type Row = Record<string, any>

export type FranchiseFake = {
  client: { from: (table: string) => { select: (cols?: string, opts?: { head?: boolean; count?: string }) => any } }
  /** Every `.in()` call: table, column and the id count (the 100+ UUID rule). */
  inCalls: Array<{ table: string; column: string; size: number }>
  /** Every table the loader read. */
  reads: string[]
}

const read = (row: Row, column: string): unknown => {
  const [head, ...rest] = column.split('.')
  let v: any = row[head]
  for (const k of rest) v = Array.isArray(v) ? v.map((x) => x?.[k]) : v?.[k]
  return v
}

export function makeFranchiseFake(tables: Record<string, Row[]>): FranchiseFake {
  const inCalls: FranchiseFake['inCalls'] = []
  const reads: string[] = []
  const client = {
    from: (table: string) => ({
      select: (_cols?: string, opts?: { head?: boolean; count?: string }) => {
        reads.push(table)
        const preds: Array<(r: Row) => boolean> = []
        const orders: Array<{ column: string; ascending: boolean }> = []
        let range: [number, number] | null = null
        const b: any = {
          eq: (c: string, v: unknown) => (preds.push((r) => { const x = read(r, c); return Array.isArray(x) ? x.includes(v) : x === v }), b),
          in: (c: string, v: unknown[]) => (inCalls.push({ table, column: c, size: v.length }), preds.push((r) => v.includes(read(r, c))), b),
          order: (column: string, o?: { ascending?: boolean }) => (orders.push({ column, ascending: o?.ascending !== false }), b),
          range: (from: number, to: number) => ((range = [from, to]), b),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            let all = (tables[table] ?? []).filter((r) => preds.every((p) => p(r)))
            for (const o of [...orders].reverse()) {
              all = [...all].sort((a, c) => {
                const x = String(a[o.column]); const y = String(c[o.column])
                return (x < y ? -1 : x > y ? 1 : 0) * (o.ascending ? 1 : -1)
              })
            }
            // a read returns a snapshot (as a database does): a later in-place edit of a stored row must not reach rows already read
            const page = (range ? all.slice(range[0], range[1] + 1) : all).map((r) => structuredClone(r))
            const out = opts?.head ? { data: null, error: null, count: all.length, status: 200 } : { data: page, error: null, status: 200 }
            return Promise.resolve(out).then(res, rej)
          },
        }
        return b
      },
    }),
  }
  return { client, inCalls, reads }
}
