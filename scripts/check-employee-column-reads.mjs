#!/usr/bin/env node
// Static guard: no `authenticated`-role read of public.employees may name a
// column outside AUTHENTICATED_EMPLOYEE_COLUMNS.
//
// THE EXPOSURE. `employees`'s SELECT policy is `is_active_user()` — true for
// ANY active login — and `authenticated` holds SELECT on all 110 columns (112 on
// prod today, the two placeholder keys being closed). RLS filters rows, never
// columns, so all 697 plain-guard logins can read the government-ID, bank-account, family and HR-scoring columns of all 11,318
// rows. A column privilege is the only mechanism in Postgres that closes a
// column, and `authenticated` is ONE role covering guards, supervisors, SAs and
// admins alike — so closing a column closes it for admins too. This guard is
// how we know, before the REVOKE lands, that nothing signed-in still reads one.
//
// WHY A GREP-GRADE GUARD IS THE RIGHT SHAPE HERE. Three things were measured on
// prod inside a rolled-back transaction, and each one rules out a cheaper check:
//
//   1. A column in WHERE or ORDER BY needs the grant exactly like a column in
//      SELECT — `where sss_number is not null` returns 42501 with `sss_number`
//      ungranted even though it appears in no target list. So auditing
//      `.select()` strings alone is not enough; `.eq()/.in()/.or()/.order()`
//      count, and this guard reads them.
//   2. `select *` is 42501 under ANY partial grant. There is no "star minus the
//      closed columns" — the star is checked against all 110.
//   3. A `security_invoker` view whose own target list is `e.*` is checked
//      against all 110 base columns even when the caller selects two safe ones.
//      Hence the three view names below are scanned like the table itself.
//
// WHAT IT DOES NOT SEE, stated so nobody mistakes a clean run for proof:
//   • Column references inside SECURITY INVOKER function bodies. pg_depend does
//     not track them either — that surface is enumerated by hand in the PR that
//     introduced this guard, not here.
//   • A select built entirely at runtime. Those are reported as
//     `unparseable-select` rather than passed over, which is the point.
//   • `.rpc()` payloads. A definer RPC runs as its owner and is unaffected; an
//     invoker RPC is covered by the hand audit above.
//
// Escape hatch — for a read that has deliberately moved to the service-role
// client behind an admin gate. Grep-able at review time, and it must sit on the
// line IMMEDIATELY above the read; a stale marker further up must not silence a
// read added later:
//   // pii-read: service-role — <why, and which gate>
//
// Grep-grade by design, like its sibling guards: pure text analysis, no DB and
// no TS compilation.
// Usage: node scripts/check-employee-column-reads.mjs

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const COLUMNS_FILE = 'lib/employees/authenticated-columns.ts'

/**
 * Relations that are permission-checked against public.employees' columns.
 * The three views are `select e.*` `security_invoker` views: their column needs
 * ARE the caller's column needs, so a caller naming a closed column through one
 * of them is the same violation as naming it on the table.
 */
const SCANNED_RELATIONS = [
  'employees',
  'v_employees_with_effective_detachment',
  'v_employee_name_hygiene',
  'v_employee_profile_completeness',
]

/**
 * supabase-js methods whose FIRST string argument is a column name. `not` and
 * `filter` take the column first too (`.not('col','is',null)`), so they belong
 * here rather than in a special case.
 */
const COLUMN_FIRST_ARG = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte',
  'like', 'ilike', 'likeAllOf', 'likeAnyOf', 'ilikeAllOf', 'ilikeAnyOf',
  'is', 'in', 'contains', 'containedBy',
  'rangeGt', 'rangeGte', 'rangeLt', 'rangeLte', 'rangeAdjacent',
  'overlaps', 'textSearch', 'not', 'filter', 'order',
])

/** The reason must sit on the same line as the marker. */
const OPT_OUT = /^\s*(?:\/\/|\/\*|\*)\s*pii-read:\s*service-role\b/

// ---------------------------------------------------------------------------
// Offset-preserving scanners (the pattern from check-wide-scope-filters.mjs:
// characters become spaces rather than disappearing, so an index into the
// scrubbed text is still an index into the original and line numbers are
// trustworthy).
// ---------------------------------------------------------------------------

/**
 * @param {string} src
 * @param {boolean} blankTemplates blank the INSIDE of backtick literals too
 */
function scrub(src, blankTemplates) {
  const out = src.split('')
  const n = src.length
  let i = 0
  const blank = (a, b) => {
    for (let k = a; k < Math.min(b, n); k++) if (out[k] !== '\n') out[k] = ' '
  }

  while (i < n) {
    const c = src[i]
    const d = src[i + 1]

    if (c === '/' && d === '/') {
      let j = src.indexOf('\n', i)
      if (j === -1) j = n
      blank(i, j)
      i = j
      continue
    }
    if (c === '/' && d === '*') {
      const j = src.indexOf('*/', i + 2)
      const end = j === -1 ? n : j + 2
      blank(i, end)
      i = end
      continue
    }
    // Quoted strings are stepped OVER, not blanked: `.select('id, sss_number')`
    // is the very thing being read, so its content must survive. Stepping over
    // them is also what stops a `//` inside a URL constant from being read as a
    // comment opener and blanking the rest of a line — the defect the sibling
    // guard's scanner records having shipped with.
    if (c === "'" || c === '"') {
      let j = i + 1
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue }
        if (src[j] === c) { j++; break }
        if (src[j] === '\n') break // unterminated — bail rather than eat the newline
        j++
      }
      i = j
      continue
    }
    if (c === '`') {
      let j = i + 1
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue }
        if (src[j] === '`') break
        j++
      }
      // For chain detection the interior must go: a `${…}` there is code, and
      // reading it as a select string would invent columns. For the embed scan
      // it must stay: the static half of a template select still names real
      // employees columns, and blanking it would hide them entirely.
      if (blankTemplates) blank(i + 1, j)
      i = j + 1
      continue
    }
    i++
  }
  return out.join('')
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length

/** [start, end) of the balanced parenthesis group opening at `open`. */
function balancedRange(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')') {
      depth--
      if (depth === 0) return [open, i + 1]
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// The keep-list, read from the TypeScript source of truth
// ---------------------------------------------------------------------------

/**
 * Parsed out of `lib/employees/authenticated-columns.ts` rather than duplicated
 * here, so the guard, the PR3 migration and the application can never disagree
 * about which columns are open. Comments are scrubbed first — a `]` inside one
 * would otherwise truncate the array.
 */
function loadColumnLists() {
  const file = path.join(REPO_ROOT, COLUMNS_FILE)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    throw new Error(`${COLUMNS_FILE} is missing — it is the source of truth for this guard`)
  }
  const src = scrub(raw, true)
  const arrayOf = (name) => {
    const decl = src.indexOf(`export const ${name} = [`)
    if (decl === -1) throw new Error(`${COLUMNS_FILE} no longer exports ${name}`)
    const open = src.indexOf('[', decl)
    const close = src.indexOf(']', open)
    if (close === -1) throw new Error(`${COLUMNS_FILE}: ${name} array is unterminated`)
    return [...raw.slice(open, close).matchAll(/'([A-Za-z_][\w]*)'/g)].map((m) => m[1])
  }
  const allowed = new Set(arrayOf('AUTHENTICATED_EMPLOYEE_COLUMNS'))
  const all = new Set(arrayOf('ALL_EMPLOYEE_COLUMNS'))
  // Fail loud rather than scan with an empty keep-list — that would report
  // every read in the repo, and a guard nobody can read the output of gets
  // switched off.
  if (allowed.size === 0 || all.size === 0) {
    throw new Error(`${COLUMNS_FILE} parsed to an empty list — the guard cannot run`)
  }
  for (const c of allowed) {
    if (!all.has(c)) {
      throw new Error(
        `${COLUMNS_FILE}: '${c}' is in AUTHENTICATED_EMPLOYEE_COLUMNS but not in ALL_EMPLOYEE_COLUMNS — one of the two lists is wrong`,
      )
    }
  }
  return { allowed, all }
}

const { allowed: ALLOWED, all: ALL_COLUMNS } = loadColumnLists()

/**
 * Tokens that are legitimately NOT columns of public.employees: the columns the
 * invoker views DERIVE on top of `e.*`, keyed by view. The column grant cannot
 * close them (they are computed, not stored on employees), so a read of one is
 * clean. An explicit list rather than a shrug: a token that is neither an
 * employees column nor listed here is reported as `unknown-column`, because the
 * old behaviour — treat every stranger as "probably an alias" — is how a typo, a
 * renamed column or a brand-new employees column that nobody triaged into
 * ALL_EMPLOYEE_COLUMNS slipped through as clean. A new derived column on one of
 * these views goes here, in the PR that adds it.
 */
const DERIVED_COLUMNS = {
  employees: [],
  // 20260915190000_employee_office_cohort_lens.sql (latest definition).
  v_employees_with_effective_detachment: [
    'effective_detachment_id', 'effective_detachment_name',
    'experience_ew_days', 'experience_outside_days', 'experience_has_usable_start',
  ],
  // 20260907250000_narrow_employee_star_views.sql.
  v_employee_name_hygiene: ['reasons'],
  v_employee_profile_completeness: ['missing'],
  // `employees(…)` embedded from another table: the embed is the table itself.
  embed: [],
}

/**
 * 'closed'  — a REAL employees column that is NOT in the keep-list (a violation).
 * 'unknown' — not an employees column and not a listed derived column of
 *             `relation` (a violation: the guard cannot vouch for it).
 * null      — an open employees column, or a listed derived column.
 */
function classify(token, relation) {
  // `detachments.status` in a filter is a dotted path into an EMBEDDED table
  // (`.eq('detachments.status', …)`), not a column of this relation.
  if (token.includes('.')) return null
  if (ALL_COLUMNS.has(token)) return ALLOWED.has(token) ? null : 'closed'
  if ((DERIVED_COLUMNS[relation] ?? []).includes(token)) return null
  return 'unknown'
}

// ---------------------------------------------------------------------------
// Select-string and filter parsing
// ---------------------------------------------------------------------------

/** Split a PostgREST select string on commas that are not inside an embed. */
function topLevelParts(sel) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i]
    if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === ',' && depth === 0) {
      parts.push(sel.slice(start, i))
      start = i + 1
    }
  }
  parts.push(sel.slice(start))
  return parts
}

/**
 * Column tokens named directly by a select string on the scanned relation.
 * Embed tokens (`detachments!detachment_id(name)`) are deliberately skipped —
 * their columns belong to another table. An embed OF employees is caught by the
 * file-wide embed scan instead, which finds it at any nesting depth and in
 * files that never mention `.from('employees')` at all.
 */
function selectColumns(sel) {
  const out = []
  for (const rawPart of topLevelParts(sel)) {
    let t = rawPart.trim()
    if (!t) continue
    // The aggregate strip runs BEFORE the embed check on purpose: both shapes
    // contain a paren, so stripping second made this line unreachable and
    // `sss_number.count()` was waved through as if it were an embed.
    t = t.replace(/\.(?:sum|avg|count|max|min)\(\)$/, '')
    if (t.includes('(')) continue // embed — handled file-wide
    if (t.startsWith('...')) continue // spread embed
    // The cast goes first: `status::text` would otherwise read as an alias `status:` over a
    // column named `:text`, losing the real column.
    t = t.replace(/::.*$/, '') // column::cast
    t = t.replace(/^[A-Za-z_$][\w$]*\s*:\s*/, '') // alias:column
    t = t.replace(/->.*$/, '') // json path: col->key / col->>key
    t = t.trim()
    if (!t) continue
    out.push(t)
  }
  return out
}

/**
 * Column tokens in an `.or()` / `.and()` filter string. Each clause is
 * `column.operator.value`, optionally wrapped in `and(…)` / `or(…)`. Taking the
 * identifier that opens a clause is enough — a dotted `detachments.name.ilike…`
 * yields `detachments`, which is not an employees column and is ignored.
 */
function logicTreeClauses(arg) {
  return [...arg.matchAll(/(?:^|[,(])\s*([A-Za-z_][\w]*)\s*\.\s*([A-Za-z_][\w]*)?/g)].map((m) => ({
    col: m[1],
    next: m[2] ?? '',
  }))
}

/** PostgREST filter operators — the segment that follows the column in a logic-tree clause. */
const LOGIC_OPERATORS = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'match', 'imatch', 'is', 'isdistinct', 'in',
  'cs', 'cd', 'sl', 'sr', 'nxl', 'nxr', 'adj', 'ov', 'fts', 'plfts', 'phfts', 'wfts', 'not',
])

/** Offset just past the first top-level argument in an argument-list body. */
function splitTopLevelArg(inner) {
  let depth = 0
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === ',' && depth === 0) return i
    else if (c === "'" || c === '"' || c === '`') {
      const q = c
      i++
      while (i < inner.length && inner[i] !== q) { if (inner[i] === '\\') i++; i++ }
    }
  }
  return inner.length
}

/** Drop one enclosing pair of quote/backtick delimiters, if present. */
function unquote(text) {
  const t = text.trim()
  if (t.length >= 2 && /['"`]/.test(t[0]) && t[t.length - 1] === t[0]) return t.slice(1, -1)
  return t.replace(/^['"`]/, '').replace(/['"`]$/, '')
}

/** The first single- or double-quoted literal in an argument list. */
function firstStringArg(argText) {
  const m = argText.match(/^\s*\(\s*(['"])((?:\\.|(?!\1).)*)\1/)
  return m ? m[2] : null
}

/**
 * Same-file `const COLS = 'id, full_name'` bindings, so a select that has
 * ALREADY been hoisted to a module constant can still be read.
 *
 * WHY THIS IS NOT OPTIONAL POLISH. 13 of this repo's employees reads pass a
 * named constant rather than an inline string, and without resolution every one
 * of them came back `unparseable-select` — 13 read sites the audit could not
 * see, told to "hoist it to a module constant" when that is exactly what they
 * had already done. A guard that is also the enumeration cannot have a hole
 * that shape.
 *
 * Deliberately literal-only: concatenations of string literals, and template
 * literals whose every interpolation is itself a resolved constant. A value
 * that depends on a parameter or a branch stays unresolved and is reported as
 * `unparseable-select`, which is the honest answer.
 */
function stringConstants(text) {
  const decls = new Map()
  for (const m of text.matchAll(/(?:^|[;{}\n])\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=;]+)?=\s*/g)) {
    decls.set(m[1], m.index + m[0].length)
  }
  const cache = new Map()
  const resolve = (name, seen = new Set()) => {
    if (cache.has(name)) return cache.get(name)
    if (seen.has(name) || !decls.has(name)) return undefined
    seen.add(name)
    const value = readConcat(text, decls.get(name), (n) => resolve(n, seen))
    cache.set(name, value)
    return value
  }
  return resolve
}

/** A chain of string literals / resolvable identifiers joined by `+`. */
function readConcat(text, start, resolve) {
  let i = start
  let out = ''
  const ws = () => { while (i < text.length && /\s/.test(text[i])) i++ }
  for (;;) {
    ws()
    const c = text[i]
    if (c === "'" || c === '"') {
      let j = i + 1
      let buf = ''
      while (j < text.length) {
        if (text[j] === '\\') { buf += text[j + 1] ?? ''; j += 2; continue }
        if (text[j] === c) { j++; break }
        if (text[j] === '\n') return undefined // unterminated
        buf += text[j]; j++
      }
      out += buf
      i = j
    } else if (c === '`') {
      let j = i + 1
      let buf = ''
      while (j < text.length) {
        if (text[j] === '\\') { buf += text[j + 1] ?? ''; j += 2; continue }
        if (text[j] === '`') { j++; break }
        if (text[j] === '$' && text[j + 1] === '{') {
          const close = text.indexOf('}', j + 2)
          if (close === -1) return undefined
          const inner = text.slice(j + 2, close).trim()
          if (!/^[A-Za-z_$][\w$]*$/.test(inner)) return undefined
          const v = resolve(inner)
          if (v === undefined) return undefined
          buf += v
          j = close + 1
          continue
        }
        buf += text[j]; j++
      }
      out += buf
      i = j
    } else if (/[A-Za-z_$]/.test(c ?? '')) {
      const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i))
      const v = resolve(m[0])
      if (v === undefined) return undefined
      out += v
      i += m[0].length
    } else {
      return undefined
    }
    ws()
    if (text[i] === '+') { i++; continue }
    return out
  }
}

/**
 * Walk the `.method(...)` chain that follows a `.from(...)` call.
 * @returns {Array<{name:string, start:number, end:number}>}
 */
function methodChain(text, afterFrom) {
  const chain = []
  let i = afterFrom
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++
    if (text[i] === '?' && text[i + 1] === '.') i += 2
    else if (text[i] === '.') i += 1
    else break
    while (i < text.length && /\s/.test(text[i])) i++
    const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i))
    if (!m) break
    let j = i + m[0].length
    while (j < text.length && /\s/.test(text[j])) j++
    if (text[j] === '<') { // .select<Row>(…)
      let depth = 0
      while (j < text.length) {
        if (text[j] === '<') depth++
        else if (text[j] === '>') { depth--; if (depth === 0) { j++; break } }
        j++
      }
      while (j < text.length && /\s/.test(text[j])) j++
    }
    if (text[j] !== '(') break
    const range = balancedRange(text, j)
    if (!range) break
    chain.push({ name: m[0], start: range[0], end: range[1] })
    i = range[1]
  }
  return chain
}

// ---------------------------------------------------------------------------
// Per-file analysis
// ---------------------------------------------------------------------------

/**
 * @param {string} file path used in the reported violations
 * @param {string} src raw TS/TSX source
 * @returns {Array<{file:string, line:number, column:string|null, reason:string, detail:string}>}
 */
export function scanSource(file, src) {
  const code = scrub(src, true) // chain detection: comments AND template interiors gone
  const embedText = scrub(src, false) // embed scan: comments gone, strings intact
  // Resolved against embedText: template literals must still be intact here,
  // and its offsets are identical to `code`'s.
  const resolveConst = stringConstants(embedText)
  const lines = src.split('\n')
  // Same split over the COMMENT-SCRUBBED text (templates left intact). A real
  // `//` comment is all-spaces here; a `// pii-read:` that happens to sit
  // inside a backtick literal is NOT, because `scrub` steps over templates
  // rather than reading `//` inside them. That difference is the whole test
  // below — see `isRealComment`.
  const codeLines = embedText.split('\n')
  const found = []

  /**
   * Is line `n` (1-based) a genuine JS comment, or text that merely LOOKS like
   * one because it is inside a string?
   *
   * 🚨 This is a fail-open of the same family as the four fixed before this
   * one, and it shipped: two AWOL selects carried `// pii-read: service-role`
   * INSIDE a multi-line `.select(\`…\`)` template. JS does not treat `//` as a
   * comment there, so postgrest-js sent the marker text to PostgREST as part
   * of the column list (it strips unquoted whitespace, gluing the comment to
   * the next field) — PGRST100, and neither call site checks `.error`, so the
   * AWOL due-list and every letter/rider PDF silently returned nothing. The
   * guard reported those two files CLEAN, because it matched the marker
   * against the RAW line and never asked whether JS would have parsed it as a
   * comment at all.
   */
  const isRealComment = (n) => {
    const scrubbed = codeLines[n - 1]
    return scrubbed !== undefined && scrubbed.trim() === ''
  }

  /**
   * Resolve a call's FIRST argument to a string, honouring `'a' + 'b'`,
   * module constants and templates whose interpolations resolve.
   *
   * 🚨 `readConcat` runs FIRST and `firstStringArg` is only the fallback.
   * Tried the other way round — which is how this shipped — a concatenation
   * written INLINE matched on its opening literal and the rest of the chain
   * was dropped in silence: `select('id, full_name, ' + 'sss_number')`
   * returned no finding at all, not even `unparseable-select`, while the
   * identical single-literal form was flagged. That is the exact shape this
   * repo uses for its long selects (EMPLOYEE_EXPORT_COLUMNS), so it is the
   * natural way the next one gets written.
   *
   * Returns `raw` (the argument's source text, template interiors intact) so
   * a caller that can still read something useful out of an unresolved
   * argument — a logic tree names its columns in plain sight — can do so.
   */
  const firstArgLiteral = (call, argText) => {
    const inner = embedText.slice(call.start + 1, call.end - 1)
    const raw = inner.slice(0, splitTopLevelArg(inner))
    return { raw, lit: readConcat(raw, 0, resolveConst) ?? firstStringArg(argText) }
  }

  const add = (index, column, reason, detail) => {
    const line = lineOf(src, index)
    // One line up ONLY. A marker further away must not silence a read added
    // after it was written — and it has to be a REAL comment, not marker-shaped
    // text inside a string literal (see `isRealComment`).
    const above = lines[line - 2]
    if (above !== undefined && OPT_OUT.test(above) && isRealComment(line - 1)) return
    found.push({ file, line, column, reason, detail })
  }

  /** Classify one column token read on `relation` and report it if it is a violation. */
  const flag = (index, token, relation, detail) => {
    const kind = classify(token, relation)
    if (kind === 'closed') add(index, token, 'not-granted', detail)
    else if (kind === 'unknown') add(index, token, 'unknown-column', detail)
  }

  // --- reads on employees (and the three `e.*` invoker views over it) --------
  for (const relation of SCANNED_RELATIONS) {
    const re = new RegExp(`\\.from\\s*\\(\\s*(['"])${relation}\\1\\s*\\)`, 'g')
    let m
    while ((m = re.exec(code))) {
      // Anchor every violation in this chain at the `.from(` line: that is the
      // read site a reviewer acts on, and it is where the escape-hatch comment
      // goes for a multi-line select.
      const anchor = m.index
      for (const call of methodChain(code, m.index + m[0].length)) {
        const argText = code.slice(call.start, call.end)
        if (call.name === 'select') {
          const raw = src.slice(call.start, call.end)
          const { lit } = firstArgLiteral(call, argText)
          if (lit === null) {
            // A backtick or a variable: the column set is not knowable
            // statically. Reported rather than skipped — silence here is
            // exactly how a `select('*')` would slip through as "clean".
            // `.select()` with NO argument is not a narrow read — supabase-js
            // sends `select=*`, so it is the star case wearing different
            // clothes and 42501s under any partial grant just the same.
            if (/^\s*\(\s*\)\s*$/.test(argText)) {
              add(anchor, '*', 'select-star', `select() with no argument on ${relation} defaults to '*'`)
              continue
            }
            add(anchor, null, 'unparseable-select', `select(${raw.slice(1, 40).trim()}…) is built at runtime`)
            continue
          }
          if (topLevelParts(lit).some((p) => p.trim() === '*')) {
            add(anchor, '*', 'select-star', `select('*') on ${relation} reads all ${ALL_COLUMNS.size} columns`)
            continue
          }
          for (const col of selectColumns(lit)) {
            flag(anchor, col, relation, `select() on ${relation}`)
          }
        } else if (call.name === 'or' || call.name === 'and') {
          // A logic tree names its COLUMNS in plain sight even when the VALUES
          // interpolate, so an unresolved argument falls back to its raw source
          // rather than being skipped. Most `.or()` calls on employees in this
          // repo are template literals (`full_name.ilike.%${q}%,…`), and a
          // WHERE column needs the grant exactly like a selected one — silently
          // `continue`-ing on them was a hole the width of the whole shape.
          const { raw: argRaw, lit } = firstArgLiteral(call, argText)
          // Unwrap the delimiters before matching. `logicTreeClauses` anchors
          // its first clause on `^`, so a raw `\`bir_tin.eq.1,…\`` loses that
          // clause to the leading backtick and reports only the columns after
          // a comma — a half-read that is worse than no read, because it looks
          // like it worked.
          const tree = lit ?? unquote(argRaw)
          for (const { col, next } of logicTreeClauses(tree)) {
            // `col.op.value`: a first segment followed by anything that is not
            // an operator is a dotted foreign path (`detachments.name.ilike…`),
            // not a column of this relation. A real employees column is checked
            // regardless, as before.
            if (ALL_COLUMNS.has(col) || LOGIC_OPERATORS.has(next)) {
              flag(anchor, col, relation, `.${call.name}() on ${relation}`)
            }
          }
          // A clause whose COLUMN side is itself interpolated is not knowable
          // statically — `logicTreeClauses` cannot see past the `${`.
          //
          // The trailing `\.` is what makes this test mean "column", and it is
          // not optional: a logic tree interpolates its VALUES constantly
          // (`user_id.in.(${ids.join(',')})`), and `(` opens a value list as
          // well as an `and(…)` group, so testing for `${` after `^|,|(`
          // alone reported both of this repo's id-list filters as unparseable.
          // Requiring the `.` that opens the operator mirrors the shape
          // `logicTreeClauses` matches on, so the two agree by construction.
          if (/(?:^|[,(])\s*\$\{[^}]*\}\s*\./.test(tree)) {
            add(anchor, null, 'unparseable-filter', `.${call.name}() builds a clause column at runtime`)
          }
        } else if (COLUMN_FIRST_ARG.has(call.name)) {
          const { raw: argRaw, lit } = firstArgLiteral(call, argText)
          if (lit !== null) {
            flag(anchor, lit, relation, `.${call.name}() on ${relation}`)
          } else if (argRaw.trim() !== '') {
            add(anchor, null, 'unparseable-filter', `.${call.name}(${argRaw.trim().slice(0, 40)}…) names its column at runtime`)
          }
        } else if (call.name === 'match') {
          for (const k of argText.matchAll(/(?:^|[{,])\s*(?:(['"])([\w]+)\1|([A-Za-z_][\w]*))\s*:/g)) {
            const key = k[2] ?? k[3]
            flag(anchor, key, relation, `.match() on ${relation}`)
          }
        }
      }
    }
  }

  // --- employees embedded from another table --------------------------------
  // `employees(…)`, `employees!fk(…)`, `alias:employees(…)` — at any nesting
  // depth, in any file, including one that never names `.from('employees')`.
  // These joins are subject to the same column grant as the table itself.
  const embedRe = /(?<![\w$])employees(?:!\w+)*\s*\(/g
  let e
  while ((e = embedRe.exec(embedText))) {
    const open = embedText.indexOf('(', e.index)
    const range = balancedRange(embedText, open)
    if (!range) continue
    // `employees(${COLS})`: substitute a same-file constant so its columns are
    // read like an inline list; an interpolation that cannot be resolved is
    // reported, not skipped.
    const body = embedText
      .slice(range[0] + 1, range[1] - 1)
      .replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (m, name) => resolveConst(name) ?? m)
    for (const col of selectColumns(body)) {
      if (col.includes('${')) {
        add(e.index, null, 'unparseable-select', 'employees(…) PostgREST embed is built at runtime')
        continue
      }
      flag(e.index, col, 'embed', 'employees(…) PostgREST embed')
    }
    if (topLevelParts(body).some((p) => p.trim() === '*')) {
      add(e.index, '*', 'select-star', 'employees(*) PostgREST embed reads all columns')
    }
  }

  // Deduplicate: the same column named twice in one statement is one finding.
  const seen = new Set()
  return found.filter((v) => {
    const k = `${v.line}|${v.column}|${v.reason}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const SCAN_DIRS = ['app', 'lib', 'components']
const EXT = new Set(['.ts', '.tsx'])
const SKIP_DIRS = new Set(['node_modules', '.next', '__tests__', 'dist', 'build'])

// Recursive walk, NOT `git ls-files 'lib/**/*.ts'` — that pathspec silently
// skips top-level files (reference_git_pathspec_doublestar_skips_toplevel).
function sourceFiles(dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      sourceFiles(full, out)
    } else if (EXT.has(path.extname(entry.name))) {
      out.push(full)
    }
  }
  return out
}

const HOW_TO_FIX = `
How to clear these:

  not-granted        The read names a column the shared \`authenticated\` role
                     will not hold after the column grant lands. Either the
                     column is roster-safe and belongs in
                     AUTHENTICATED_EMPLOYEE_COLUMNS (${COLUMNS_FILE}),
                     or the read must move to the service-role client behind
                     its existing admin gate.

  unknown-column     The read names a token that is neither a column of employees
                     (ALL_EMPLOYEE_COLUMNS in ${COLUMNS_FILE}) nor a listed derived
                     column of the view it reads (DERIVED_COLUMNS in this script).
                     A typo or a renamed column: fix the read. A new column on
                     employees: triage it into ALL_EMPLOYEE_COLUMNS (and the keep-list
                     only if guards genuinely need it). A new derived column on one of
                     the invoker views: add it to DERIVED_COLUMNS.

  select-star        \`select('*')\` is 42501 under ANY partial column grant —
                     there is no "star minus the closed columns". Replace it
                     with the explicit list the consumer actually renders.

  unparseable-select The column set is assembled at runtime, so no static check
                     can clear it. A same-file \`const COLS = 'id, …'\` (including
                     concatenations and template literals over other constants)
                     IS resolved, so a report here means the value genuinely
                     depends on a parameter or a branch — make the column set a
                     constant, or split the branches into two selects.

Once a read has genuinely moved to the service-role client, mark it on the line
IMMEDIATELY above:

  // pii-read: service-role — admin-gated by requireAdmin() at line NN
`

function main() {
  const files = SCAN_DIRS.flatMap((d) => sourceFiles(path.join(REPO_ROOT, d)))
  const violations = []
  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file)
    violations.push(...scanSource(rel, fs.readFileSync(file, 'utf8')))
  }

  if (violations.length === 0) {
    console.log(
      `employees column-read guard: 0 violations across ${files.length} files ` +
        `(${ALLOWED.size} of ${ALL_COLUMNS.size} columns granted to authenticated)`,
    )
    return
  }

  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
  console.error(
    `employees column-read guard: ${violations.length} violation(s) across ${files.length} files\n`,
  )
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}  [${v.reason}] ${v.column ?? ''}  — ${v.detail}`)
  }

  const byColumn = new Map()
  for (const v of violations) {
    if (v.reason !== 'not-granted') continue
    byColumn.set(v.column, (byColumn.get(v.column) ?? 0) + 1)
  }
  if (byColumn.size) {
    console.error('\nDistinct closed columns still read, by hit count:')
    for (const [col, n] of [...byColumn].sort((a, b) => b[1] - a[1])) {
      console.error(`  ${String(n).padStart(4)}  ${col}`)
    }
  }
  console.error(HOW_TO_FIX)
  process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
