// Library behind scripts/check-postgrest-embeds.mjs: extract the literal PostgREST selects from app code,
// probe them against a replayed stack, and judge the outcomes. Pure functions except `probeOne` / `waitForReady`,
// which take an injected `fetchImpl` / `sleep` so the tests never touch a network.
//
// WHY THIS EXISTS (#1553, plan 2026-10-29-replay-parity-batch T1/T2): an embed such as
// `temp_out_guards … detachments(name)` resolved on prod, where the foreign key exists, and logged PGRST200 on every
// replayed stack, because no migration ever created that foreign key. Nothing in CI executes the page's query against
// the replayed schema, so the gap stayed invisible. This probes every literal `.from('<t>')…select(<literal>)` chain
// against the replay with `GET /rest/v1/<t>?select=<sel>&limit=0`, which makes PostgREST resolve the embed (and every
// column) without reading a single row.
import ts from 'typescript'

// ── extraction ───────────────────────────────────────────────────────────────

function scriptKindFor(file) {
  if (file.endsWith('x')) return file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.JSX
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function unwrap(node) {
  let n = node
  while (
    ts.isParenthesizedExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isTypeAssertionExpression(n) ||
    ts.isSatisfiesExpression(n)
  ) {
    n = n.expression
  }
  return n
}

/**
 * The string an expression evaluates to, or null when it is not a pure literal. Folds `'a' + 'b'` (a long select is
 * often split over lines), parentheses, and — through `consts` — an identifier or a `${NAME}` substitution that names a
 * same-file `const NAME = <literal>`. Anything else (a call, a parameter, a property read) is null.
 */
export function literalText(node, consts = new Map()) {
  const n = unwrap(node)
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text
  if (ts.isIdentifier(n)) return consts.has(n.text) ? consts.get(n.text) : null
  if (ts.isTemplateExpression(n)) {
    let out = n.head.text
    for (const span of n.templateSpans) {
      const v = literalText(span.expression, consts)
      if (v === null) return null
      out += v + span.literal.text
    }
    return out
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = literalText(n.left, consts)
    const r = l === null ? null : literalText(n.right, consts)
    return l !== null && r !== null ? l + r : null
  }
  return null
}

/**
 * Same-file `const NAME = <literal>` bindings, in source order so a const may build on an earlier one. A name declared
 * twice (different scopes) with different values, or at all as a non-literal, is ambiguous and left unresolved.
 */
function collectConsts(sf) {
  const consts = new Map()
  const ambiguous = new Set()
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.parent) &&
      (node.parent.flags & ts.NodeFlags.Const) !== 0
    ) {
      const name = node.name.text
      const v = literalText(node.initializer, consts)
      if (v === null || (consts.has(name) && consts.get(name) !== v)) ambiguous.add(name)
      else consts.set(name, v)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      ambiguous.add(node.name.text)
    } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      ambiguous.add(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  for (const name of ambiguous) consts.delete(name)
  return consts
}

/** Whitespace-insensitive form of a select: PostgREST ignores whitespace, so two spellings are one probe. */
export function normalizeSelect(select) {
  return String(select).replace(/\s+/g, ' ').trim()
}

/** The identity of a probe, shared by the baseline file and the report. */
export const probeKey = (table, select) => `${table}\u0000${normalizeSelect(select)}`

/**
 * Walk a `.select(...)` call's receiver chain down to its `.from(...)`.
 * Returns { kind: 'table', table } | { kind: 'dynamic-table' } | { kind: 'skip', why } | null (not a supabase chain).
 */
function resolveChain(receiver, consts) {
  let cur = receiver
  let from = null
  let skip = null
  for (;;) {
    cur = unwrap(cur)
    if (!ts.isCallExpression(cur) || !ts.isPropertyAccessExpression(cur.expression)) break
    const name = cur.expression.name.text
    if (name === 'rpc') skip = 'rpc'
    // A non-public schema is not what `GET /rest/v1/<t>` reaches (`.schema()` sits below `.from()` in the chain).
    else if (name === 'schema') skip ??= 'schema'
    else if (name === 'from' && from === null) from = cur
    cur = cur.expression.expression
  }
  if (skip) return { kind: 'skip', why: skip }
  if (from === null) return null
  const arg = from.arguments[0]
  const table = arg ? literalText(arg, consts) : null
  return table === null ? { kind: 'dynamic-table' } : { kind: 'table', table }
}

/**
 * Every `.from('<t>')…select(<arg>)` chain in one source text.
 * `found`: literal table + literal select. `unresolved`: a chain that reaches `.from(` but whose table or select is
 * not a literal (report-only). `skipped`: `.rpc(` / `.schema(` chains. A `.select()` with no argument selects `*` and
 * embeds nothing, so it is neither found nor unresolved. Views are filtered later by `isViewName`.
 */
export function extractSelects(sourceText, fileName = 'file.ts') {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, scriptKindFor(fileName))
  const consts = collectConsts(sf)
  const found = []
  const unresolved = []
  const skipped = []
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'select' &&
      node.arguments.length > 0
    ) {
      const chain = resolveChain(node.expression.expression, consts)
      if (chain) {
        const where = { file: fileName, line: lineOf(node) }
        if (chain.kind === 'skip') skipped.push({ ...where, why: chain.why })
        else if (chain.kind === 'dynamic-table') unresolved.push({ ...where, table: null, reason: 'table name is not a literal' })
        else {
          const select = literalText(node.arguments[0], consts)
          if (select === null) unresolved.push({ ...where, table: chain.table, reason: 'select is not a literal' })
          else found.push({ ...where, table: chain.table, select: normalizeSelect(select) })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { found, unresolved, skipped }
}

// Repo convention: every view is named `v_…` (the CREATE VIEW list in supabase/migrations). The two exceptions are
// named here. A view is skipped, not probed: its embeds resolve through the base tables' relationships, which the
// probes of those tables already cover.
const VIEW_NAMES = new Set(['detachment_areas', 'sa_other_activities_with_prev'])
export const isViewName = (table) => /^v_/.test(table) || VIEW_NAMES.has(table)

/** Merge per-file extractions into distinct probes (table + normalized select), each with where it was written. */
export function collectProbes(extractions) {
  const probes = new Map()
  const unresolved = []
  const skipped = []
  const views = []
  let foundCount = 0
  for (const ex of extractions) {
    unresolved.push(...ex.unresolved)
    skipped.push(...ex.skipped)
    for (const f of ex.found) {
      foundCount++
      if (isViewName(f.table)) {
        views.push(f)
        continue
      }
      const key = probeKey(f.table, f.select)
      const at = `${f.file}:${f.line}`
      const cur = probes.get(key)
      if (cur) cur.locations.push(at)
      else probes.set(key, { table: f.table, select: f.select, locations: [at] })
    }
  }
  return { probes: [...probes.values()], unresolved, skipped, views, foundCount }
}

// ── probe + classification ───────────────────────────────────────────────────

// PostgREST error codes that mean "this table/column/relationship does not exist in the schema" — what a missing
// foreign key or column on the replay looks like. PGRST205 (table not in the schema cache) is what a current PostgREST
// answers for an unknown table, where older ones used 42P01; both are the same fault.
export const SCHEMA_CODES = new Set(['PGRST200', 'PGRST201', 'PGRST100', 'PGRST205', '42703', '42P01'])

/**
 * Judge one probe response. `res` = { status, body (text) } or { error: 'timeout' | 'transport' }.
 * Passes ONLY on HTTP 2xx. Everything else fails: a schema code is a "schema" failure (baselinable); 401/403, 5xx,
 * a timeout, a transport error, a non-JSON body or an unknown code is an "infrastructure" failure (never baselinable,
 * because it says nothing about the schema and a baseline entry would hide it).
 */
export function classifyProbe(res) {
  if (res.error) return { ok: false, class: 'infrastructure', code: res.error, detail: res.error }
  const status = res.status
  if (status >= 200 && status < 300) return { ok: true }
  if (status === 401 || status === 403 || status >= 500 || status < 200) {
    return { ok: false, class: 'infrastructure', code: `http-${status}`, detail: `HTTP ${status}` }
  }
  let body
  try {
    body = JSON.parse(res.body)
  } catch {
    return { ok: false, class: 'infrastructure', code: 'non-json', detail: `HTTP ${status}, body is not JSON` }
  }
  const code = body && typeof body === 'object' && typeof body.code === 'string' ? body.code : null
  const message = body && typeof body === 'object' && typeof body.message === 'string' ? body.message : ''
  if (code !== null && SCHEMA_CODES.has(code)) return { ok: false, class: 'schema', code, detail: message }
  return { ok: false, class: 'infrastructure', code: code ?? 'no-code', detail: `HTTP ${status}, unknown error code ${code ?? '(none)'}` }
}

/**
 * What postgrest-js puts on the wire for `.select(columns)`: every whitespace character outside double quotes is
 * dropped (so `employees ( id )` reaches PostgREST as `employees(id)`, the only spelling its parser accepts).
 * The probe must send the same bytes the app sends, or it would fail selects the app runs fine.
 */
export function wireSelect(select) {
  let quoted = false
  let out = ''
  for (const ch of String(select)) {
    if (ch === '"') quoted = !quoted
    if (/\s/.test(ch) && !quoted) continue
    out += ch
  }
  return out
}

export function probeUrl(base, table, select) {
  const root = String(base).replace(/\/+$/, '')
  return `${root}/rest/v1/${encodeURIComponent(table)}?select=${encodeURIComponent(wireSelect(select))}&limit=0`
}

/** One GET. Never throws: a timeout or network error becomes { error }. */
export async function probeOne({ base, key, table, select, fetchImpl = fetch, timeoutMs = 15000 }) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const r = await fetchImpl(probeUrl(base, table, select), {
      headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: ctl.signal,
    })
    return { status: r.status, body: await r.text() }
  } catch (e) {
    return { error: e && e.name === 'AbortError' ? 'timeout' : 'transport' }
  } finally {
    clearTimeout(timer)
  }
}

/** Up to `tries` known-good probes `delayMs` apart; true as soon as one answers 2xx. */
export async function waitForReady({ probe, tries = 10, delayMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  for (let i = 0; i < tries; i++) {
    if (classifyProbe(await probe()).ok) return true
    if (i < tries - 1) await sleep(delayMs)
  }
  return false
}

// ── verdict ──────────────────────────────────────────────────────────────────

/**
 * Combine probe outcomes with the baseline into the run's verdict.
 *   probes    [{ table, select, locations }]
 *   outcomes  Map(probeKey -> classifyProbe result)
 *   baseline  [{ table, select, reason }]
 *   foundCount  literal chains found (every occurrence, views included); extracted = foundCount + unresolved
 * Fails on: a new schema failure; any infrastructure failure; zero successful probes; a stale baseline entry (it now
 * passes, or no longer appears in the code); a baseline entry without a reason. A baselined entry that FAILS with an
 * infrastructure class is an infrastructure failure, never excused.
 */
export function judge({ probes, outcomes, baseline, unresolved = [], skipped = [], views = [], foundCount = probes.length }) {
  const baselineByKey = new Map()
  const problems = []
  for (const b of baseline) {
    if (!b || typeof b.table !== 'string' || typeof b.select !== 'string') {
      problems.push('baseline entry without a table and select')
      continue
    }
    if (typeof b.reason !== 'string' || b.reason.trim() === '') {
      problems.push(`baseline entry ${b.table} ${JSON.stringify(b.select)} has no reason`)
    }
    baselineByKey.set(probeKey(b.table, b.select), b)
  }
  const passed = []
  const baselined = []
  const newSchema = []
  const infra = []
  const probedKeys = new Set()
  for (const p of probes) {
    const key = probeKey(p.table, p.select)
    probedKeys.add(key)
    const out = outcomes.get(key)
    if (!out) {
      infra.push({ ...p, code: 'not-probed', detail: 'no outcome recorded' })
    } else if (out.ok) {
      passed.push(p)
    } else if (out.class === 'infrastructure') {
      infra.push({ ...p, code: out.code, detail: out.detail })
    } else if (baselineByKey.has(key)) {
      baselined.push({ ...p, code: out.code, detail: out.detail })
    } else {
      newSchema.push({ ...p, code: out.code, detail: out.detail })
    }
  }
  const stale = []
  for (const [key, b] of baselineByKey) {
    if (!probedKeys.has(key)) stale.push({ ...b, why: 'no longer appears in app/ or lib/' })
    else if (outcomes.get(key)?.ok) stale.push({ ...b, why: 'now passes' })
  }
  const failed = newSchema.length + infra.length
  const counts = {
    extracted: foundCount + unresolved.length,
    probed: probes.length,
    passed: passed.length,
    baselined: baselined.length,
    unresolved: unresolved.length,
    failed,
  }
  const noSuccess = probes.length > 0 ? passed.length === 0 : true
  const ok = failed === 0 && stale.length === 0 && problems.length === 0 && !noSuccess
  return { ok, counts, passed, baselined, newSchema, infra, stale, problems, noSuccess, unresolved, skipped, views }
}

export function formatCounts(c, extra = {}) {
  const tail = Object.entries(extra)
    .map(([k, v]) => `, ${k} ${v}`)
    .join('')
  return `extracted ${c.extracted} / probed ${c.probed} / passed ${c.passed} / baselined ${c.baselined} / unresolved ${c.unresolved} / failed ${c.failed}${tail}`
}
