// In-memory stand-in for the Supabase client, just rich enough for the weekly-digest delivery tests: the query shapes weekly-digest-send.ts
// uses (select / insert / upsert{ignoreDuplicates} / update, eq / is / lt / in / or, maybeSingle), table primary keys, and error injection.
// Not a test file itself. Synthetic data only.
type Row = Record<string, unknown>
export type DbError = { code?: string; message: string }

const PKS: Record<string, string[]> = {
  deployment_stat_digest_weeks: ['week_start', 'scope'],
  deployment_stat_digest_sends: ['week_start', 'scope', 'recipient_id'],
  deployment_stat_digest_attachments: ['week_start'],
}

export class FakeDb {
  tables: Record<string, Row[]> = {}
  /** Every call, in order: `${table}.${op}`. */
  log: { table: string; op: string; payload?: unknown }[] = []
  private injected: { table: string; op: string; error: DbError; times: number }[] = []

  constructor(seed: Record<string, Row[]> = {}) {
    for (const [t, rows] of Object.entries(seed)) this.tables[t] = rows.map((r) => ({ ...r }))
  }
  rows(table: string): Row[] { return (this.tables[table] ??= []) }
  /** The next `times` calls of `op` on `table` resolve `{ data: null, error }` and change nothing. */
  failNext(table: string, op: string, error: DbError, times = 1): void { this.injected.push({ table, op, error, times }) }
  takeError(table: string, op: string): DbError | null {
    const i = this.injected.findIndex((e) => e.table === table && e.op === op && e.times > 0)
    if (i < 0) return null
    this.injected[i].times -= 1
    return this.injected[i].error
  }
  from(table: string): Query { return new Query(this, table) }
}

type Pred = (r: Row) => boolean
const ms = (v: unknown): number => (typeof v === 'string' ? new Date(v).getTime() : Number.NaN)

function parseOr(expr: string): Pred {
  const parts = expr.split(',').map((p) => {
    const m = /^([a-z_]+)\.(is|lt)\.(.+)$/.exec(p)
    if (!m) throw new Error(`fake db: unsupported or() part ${p}`)
    const [, col, op, val] = m
    if (op === 'is') return (r: Row) => (val === 'null' ? r[col] == null : false)
    return (r: Row) => r[col] != null && ms(r[col]) < ms(val)
  })
  return (r) => parts.some((p) => p(r))
}

class Query implements PromiseLike<{ data: unknown; error: DbError | null }> {
  private op: 'select' | 'insert' | 'upsert' | 'update' = 'select'
  private preds: Pred[] = []
  private payload: Row | Row[] | null = null
  private ignoreDuplicates = false
  private returning = false
  private one: 'maybe' | 'single' | null = null
  constructor(private db: FakeDb, private table: string) {}

  select(_cols?: string): this { if (this.op !== 'select') this.returning = true; return this }
  insert(p: Row | Row[]): this { this.op = 'insert'; this.payload = p; return this }
  upsert(p: Row | Row[], o?: { onConflict?: string; ignoreDuplicates?: boolean }): this {
    this.op = 'upsert'; this.payload = p; this.ignoreDuplicates = o?.ignoreDuplicates === true; return this
  }
  update(p: Row): this { this.op = 'update'; this.payload = p; return this }
  eq(c: string, v: unknown): this { this.preds.push((r) => r[c] === v); return this }
  is(c: string, v: null): this { this.preds.push((r) => (v === null ? r[c] == null : r[c] === v)); return this }
  lt(c: string, v: string): this { this.preds.push((r) => r[c] != null && ms(r[c]) < ms(v)); return this }
  in(c: string, vs: unknown[]): this { this.preds.push((r) => vs.includes(r[c])); return this }
  /** The one shape used: filter('payload->>key', 'eq', value) (a jsonb text field). */
  filter(c: string, op: string, v: unknown): this {
    const m = /^([a-z_]+)->>([a-z_]+)$/.exec(c)
    if (op !== 'eq' || !m) throw new Error(`fake db: unsupported filter ${c} ${op}`)
    this.preds.push((r) => (r[m[1]] as Record<string, unknown> | null | undefined)?.[m[2]] === v)
    return this
  }
  or(expr: string): this { this.preds.push(parseOr(expr)); return this }
  order(): this { return this }
  limit(): this { return this }
  maybeSingle(): this { this.one = 'maybe'; return this }
  single(): this { this.one = 'single'; return this }

  private matches(r: Row): boolean { return this.preds.every((p) => p(r)) }
  private pkOf(r: Row): string | null {
    const pk = PKS[this.table]
    return pk ? pk.map((k) => String(r[k])).join('|') : null
  }

  private run(): { data: unknown; error: DbError | null } {
    const { db, table, op } = this
    db.log.push({ table, op, payload: this.payload })
    const err = db.takeError(table, op)
    if (err) return { data: null, error: err }
    const rows = db.rows(table)
    let out: Row[]
    if (op === 'select') {
      out = rows.filter((r) => this.matches(r)).map((r) => ({ ...r }))
    } else if (op === 'update') {
      out = []
      for (const r of rows) if (this.matches(r)) { Object.assign(r, this.payload); out.push({ ...r }) }
    } else {
      const inserted: Row[] = []
      // One statement = one transaction: Postgres stamps every row of a multi-row insert with the same now().
      const statementNow = new Date().toISOString()
      for (const p of Array.isArray(this.payload) ? this.payload : [this.payload as Row]) {
        const k = this.pkOf(p)
        const dup = k !== null && rows.some((r) => this.pkOf(r) === k)
        if (dup) {
          if (op === 'upsert' && this.ignoreDuplicates) continue
          return { data: null, error: { code: '23505', message: 'duplicate key' } }
        }
        const row = { ...p }
        if (table === 'deployment_stat_digest_weeks' && row.built_at === undefined) row.built_at = statementNow
        if (table === 'deployment_stat_digest_sends') for (const c of ['claim_token', 'claimed_at', 'sent_at', 'skipped_reason']) row[c] ??= null
        rows.push(row)
        inserted.push({ ...row })
      }
      out = inserted
    }
    if (op !== 'select' && !this.returning) return { data: null, error: null }
    if (this.one) return { data: out[0] ?? null, error: null }
    return { data: out, error: null }
  }

  then<R1 = { data: unknown; error: DbError | null }, R2 = never>(
    ok?: ((v: { data: unknown; error: DbError | null }) => R1 | PromiseLike<R1>) | null,
    bad?: ((e: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return Promise.resolve().then(() => this.run()).then(ok, bad)
  }
}
