// A helper, NOT a test file. In-memory PostgREST stand-in for the correction readers. Like the real thing it never throws
// (errors resolve as { data: null, error }), caps every response at 1,000 rows SILENTLY, honours eq / in / is / gte / lt /
// order (ascending by default; { ascending: false } is honoured) / range / maybeSingle, and records every request. Sound-off requests are classified so tests can count the reads:
//   target    .eq('id', …)                  — loadContext's first read
//   canonical gte/lt on submitted_at, NO `deleted_at IS NULL` filter — loadCanonicalRows (one per window)
//   batch     carries `.is('deleted_at', null)` — fetchSaBatchRows' own sound-off query, whose rows the engine path must DISCARD
type Row = Record<string, unknown>
type Filter = [string, unknown[]]
export type SoKind = 'target' | 'canonical' | 'batch'
export type Req = { table: string; filters: Filter[]; range: [number, number] | null; kind: SoKind | null; ordinal: number; orders: string[]; cols: string | null; descending?: string[]; /** rows the request returned (after filters, range and the 1,000 cap): set when it settles */ returned?: number }
export type FakeOpts = {
  tables: Record<string, Row[]>
  /** Replace the rows a request starts from (before filters / range apply). `ordinal` counts non-batch sa_soundoffs requests, 1-based. */
  intercept?: (q: Req) => Row[] | undefined
  failWhen?: (q: Req) => boolean
  /** A request that never reached the server: supabase-js RESOLVES { data: null, error: null, status: 0 } (no throw, no error). */
  lostWhen?: (q: Req) => boolean
}

const num = (v: unknown) => (typeof v === 'string' ? Date.parse(v) : NaN)
function cmp(a: unknown, b: unknown): number {
  const x = num(a), y = num(b)
  if (Number.isFinite(x) && Number.isFinite(y)) return x - y
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
}

// A small PostgREST logic-tree evaluator for or=(...): leaves `col.op.val` / `col.not.op.val` (ops: is.null, gte, lte, lt, like with * wildcards, match = POSIX regex) and nested and(...) / or(...). A value may be "double-quoted" (PostgREST's escape for reserved characters such as parentheses).
// `col` may be a jsonb text path (`target_snapshot->>submitted_at`). Text values compare as TEXT (like PostgREST on a ->> path); timestamptz columns by instant.
const jsonText = (r: Row, col: string): unknown => {
  const [base, key] = col.split('->>')
  if (key === undefined) return r[col]
  const v = (r[base] as Record<string, unknown> | null | undefined)?.[key]
  return v === undefined || v === null ? null : String(v)
}
function splitTop(s: string): string[] {
  const parts: string[] = []
  let depth = 0, cur = '', quoted = false
  for (const ch of s) {
    if (ch === '"') quoted = !quoted
    if (quoted) { cur += ch; continue }
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { parts.push(cur); cur = '' } else cur += ch
  }
  if (cur) parts.push(cur)
  return parts
}
function parseLogicTree(src: string): (r: Row) => boolean {
  const group = /^(and|or)\((.*)\)$/.exec(src)
  if (group) {
    const kids = splitTop(group[2]).map(parseLogicTree)
    return group[1] === 'and' ? (r) => kids.every((k) => k(r)) : (r) => kids.some((k) => k(r))
  }
  const m = /^(.+?)\.(not\.)?(is|gte|lte|lt|like|match)\.(.*)$/.exec(src)
  if (!m) throw new Error(`fake-admin: unsupported or(): ${src}`)
  const [, col, neg, op, rawVal] = m
  const val = /^"(.*)"$/.exec(rawVal)?.[1] ?? rawVal
  const test = (r: Row): boolean => {
    const v = jsonText(r, col)
    if (op === 'is') return (v ?? null) === null
    if (v === null || v === undefined) return false   // SQL: a NULL comparison is never true (and NOT of it is not true either)
    if (op === 'match') return new RegExp(val).test(String(v))
    if (op === 'like') return new RegExp('^' + val.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(String(v))
    const c = col.includes('->>') ? (String(v) < val ? -1 : String(v) > val ? 1 : 0) : cmp(v, val)
    return op === 'gte' ? c >= 0 : op === 'lt' ? c < 0 : c <= 0
  }
  return neg ? (r) => { const v = jsonText(r, col); return v !== null && v !== undefined && !test(r) } : test
}

export function fakeAdmin(opts: FakeOpts) {
  const requests: Req[] = []
  let soOrdinal = 0
  const client = {
    from(table: string) {
      const req: Req = { table, filters: [], range: null, kind: null, ordinal: 0, orders: [], cols: null }
      let single = false
      const settle = () => {
        if (table === 'sa_soundoffs') {
          const isDel = req.filters.some(([op, a]) => op === 'is' && a[0] === 'deleted_at')
          const isTarget = req.filters.some(([op, a]) => op === 'eq' && a[0] === 'id')
          req.kind = isDel ? 'batch' : isTarget ? 'target' : 'canonical'
          if (req.kind !== 'batch') req.ordinal = ++soOrdinal
        }
        requests.push(req)
        if (opts.lostWhen?.(req)) return { data: null, error: null, status: 0 }
        if (opts.failWhen?.(req)) return { data: null, error: { message: `injected failure on ${table}`, code: 'XX000' } }
        let out = [...(opts.intercept?.(req) ?? opts.tables[table] ?? [])]
        for (const [op, a] of req.filters) {
          const col = a[0] as string
          if (op === 'eq') out = out.filter((r) => r[col] === a[1])
          else if (op === 'in') out = out.filter((r) => (a[1] as unknown[]).includes(r[col]))
          else if (op === 'is') out = out.filter((r) => (r[col] ?? null) === a[1])
          else if (op === 'gte') out = out.filter((r) => cmp(r[col], a[1]) >= 0)
          else if (op === 'lt') out = out.filter((r) => cmp(r[col], a[1]) < 0)
          else if (op === 'lte') out = out.filter((r) => cmp(r[col], a[1]) <= 0)
          else if (op === 'or') { // aliasMatchOr(uid): user_id.eq.<uid>,linked_user_ids.cs.{<uid>}
            const m = /^user_id\.eq\.([^,]+),linked_user_ids\.cs\.\{([^}]+)\}$/.exec(String(a[0]))
            if (m) out = out.filter((r) => r.user_id === m[1] || (Array.isArray(r.linked_user_ids) && r.linked_user_ids.includes(m[2])))
            else { const tree = parseLogicTree(`or(${String(a[0])})`); out = out.filter((r) => tree(r)) }
          }
        }
        for (const col of [...req.orders].reverse()) out.sort((x, y) => (req.descending?.includes(col) ? -1 : 1) * cmp(x[col], y[col]))
        if (req.range) out = out.slice(req.range[0], req.range[1] + 1)
        out = out.slice(0, 1000) // the silent PostgREST ceiling
        req.returned = out.length
        return { data: single ? (out[0] ?? null) : out, error: null }
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(settle()).then(res, rej)
          return (...a: unknown[]) => {
            if (prop === 'order') { req.orders.push(a[0] as string); if ((a[1] as { ascending?: boolean } | undefined)?.ascending === false) (req.descending ??= []).push(a[0] as string) }
            else if (prop === 'range') req.range = [a[0] as number, a[1] as number]
            else if (prop === 'select' && req.cols === null) req.cols = String(a[0])
            else if (prop === 'maybeSingle' || prop === 'single') single = true
            else if (['eq', 'in', 'is', 'gte', 'lt', 'lte', 'or'].includes(prop)) req.filters.push([prop, a])
            return b
          }
        },
      })
      return b
    },
  }
  const soundoffRequests = (kind: SoKind) => requests.filter((r) => r.table === 'sa_soundoffs' && r.kind === kind)
  return { client: client as never, requests, soundoffRequests }
}

// ---- fixtures ---------------------------------------------------------------------------------------------------
export const SA = '11111111-1111-4111-8111-111111111111'
export const OTHER_SA = '22222222-2222-4222-8222-222222222222'
export const uid = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`

export const PERIOD_1 = { id: 'p1', period_code: 'M1', start_date: '2026-05-01', end_date: '2026-05-15', payroll_batches: { batch_number: 2 } }
export const PERIOD_2 = { id: 'p2', period_code: 'M2', start_date: '2026-05-16', end_date: '2026-05-31', payroll_batches: { batch_number: 2 } }
export const PERIOD_3 = { id: 'p3', period_code: 'J1', start_date: '2026-06-01', end_date: '2026-06-15', payroll_batches: { batch_number: 2 } }
/** every window exists twice (batch 1 + batch 2), exactly as in production */
export const twins = (...ps: (typeof PERIOD_1)[]) => ps.flatMap((p) => [p, { ...p, id: `${p.id}-b1`, payroll_batches: { batch_number: 1 } }])

export const so = (n: number, type: 'start' | 'end', submitted_at: string, o: Partial<Row> = {}): Row => ({
  id: uid(n), sa_id: SA, submitted_at, type, status: 'on_duty', shift: 'DS', deleted_at: null, ...o,
})

/** A fake with the periods + empty activity sources every correction read needs; `soundoffs` is the SA's table. */
export function fakeWith(soundoffs: Row[], extra: Partial<FakeOpts> & { tables?: Record<string, Row[]> } = {}) {
  return fakeAdmin({
    ...extra,
    tables: {
      sa_soundoffs: soundoffs,
      payroll_periods: twins(PERIOD_1, PERIOD_2, PERIOD_3),
      app_settings: [],
      sa_inspections_sp: [], sa_inspections_planet_sports_sp: [], sa_inspections_det: [], sa_inspections_planet_sports_det: [],
      sa_other_activities: [], sa_critical_incidents: [], dtr_entries: [], sa_payroll_dmcs: [],
      ...extra.tables,
    },
  })
}
