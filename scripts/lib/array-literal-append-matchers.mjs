// Matchers for `npm run lint:array-literal-append`
// (`scripts/check-array-literal-append.mjs`).
//
// THE RULE: in a migration, never append (or prepend) a BARE string literal to an
// array-typed plpgsql variable with `||`.
//
//     problems text[] := '{}';
//     problems := problems || 'worker_x has no row';          -- BROKEN
//     problems := problems || format('worker_x has no row');  -- ok
//     problems := problems || 'worker_x has no row'::text;    -- ok
//
// WHY. An untyped literal next to an array makes Postgres resolve `||` as
// array || array, so the sentence is parsed as an ARRAY LITERAL and the very
// first problem raises `malformed array literal: "worker_x has no row"`. That is
// exactly the wrong failure for a postcondition block whose job is to LIST every
// failure: it dies on the first one with an error that names none of them. And
// it can only fire when a check actually fails, so CI's replay of the migration
// (where every check passes) never reaches it — the bug ships green and detonates
// on the one run that matters. The working idioms are `format('…')` (dominant in
// this repo) and `'…'::text`.
//
// SCOPE: `supabase/migrations/*.sql`, comments stripped first via the hardened
// `stripSqlComments` from view-invoker-matchers.mjs (so a migration that DISCUSSES
// the pattern is not flagged, and `--` inside a string literal is not mistaken
// for a comment). That shared stripper ignores backslash escapes, so an
// `E'it\'s -- x'` literal would lose its closing quote and hide an append;
// `stripComments` below masks `\'` inside E-strings around the call (local to
// this guard, so the other guards that share the stripper are unaffected).
//
// WHAT IT FLAGS (after `:=`, so only genuine assignments):
//   • append:   <target> := <array var> || <bare literal>   (also chained: the
//     first operator of `v || 'a' || x` is array || literal)
//   • prepend:  <target> := <bare literal> || <array var>
// where <array var> may carry a tail that keeps it an ARRAY: a cast to an array
// type (`arr::text[]`, `arr::text ARRAY`) or a slice (`arr[1:2]`). `::` and `[`
// bind tighter than `||`, so such a tail is part of the operand.
// where a bare literal is `'…'` (doubled-quote escapes), `E'…'` (backslash
// escapes) or a dollar-quoted `$tag$…$tag$` NOT immediately followed by a `::`
// cast. The target need not be the same variable: `x := arr || 'lit'` fails the
// same way.
//
// WHAT IT DELIBERATELY DOES NOT FLAG: `format(…)`, `'…'::text`, `ARRAY['…']`,
// `array_append(…)`, a literal inside parentheses, an element reference such as
// `problems[1] || 'x'` or `problems::text || 'x'` (that is text), text-typed accumulators (`msg text;
// msg := msg || 'x'`), and anything inside a comment.
//
// APPROXIMATION (stated, not hidden): array-typed names are collected PER FILE —
// any `<name> <type>[]` or `<name> <type> ARRAY` declaration, in a DECLARE block,
// a function parameter or a table column alike. Two functions in one file that
// reuse a name with different types (one `x text[]`, one `x text`) would be
// conflated and the text one could be flagged; the opt-out below covers that.
// The scan also covers only `:=`, not plpgsql's rarer `=` assignment.

import { stripSqlComments } from './view-invoker-matchers.mjs'

// A type as it can appear before `[]` / `ARRAY`: a few multi-word built-ins,
// else a (possibly schema-qualified or quoted) identifier, with an optional
// `(n)` / `(p,s)` modifier.
const TYPE_RE = String.raw`(?:double\s+precision|character\s+varying|bit\s+varying|(?:timestamp|time)(?:\s*\(\d+\))?(?:\s+with(?:out)?\s+time\s+zone)?|[a-z_][\w.]*|"[^"]+")(?:\s*\([^)]*\))?`

// `name type[]`, `name type[3]`, `name type ARRAY`, `name type ARRAY[3]`.
const ARRAY_DECL_RE = new RegExp(String.raw`(?<![\w.])([a-z_]\w*)\s+${TYPE_RE}\s*(?:\[|\bARRAY\b(?!\s*\[\s*[^\d\s\]]))`, 'gi')

/**
 * Positions of the quote in every `\'` escape inside an `E'…'` literal. A tiny
 * scanner that skips comments, plain strings, quoted identifiers and dollar
 * delimiters just far enough to know where E-strings start.
 */
function eStringEscapedQuotes(sql) {
  const found = []
  let i = 0
  while (i < sql.length) {
    const c = sql[i]
    if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
    } else if (c === '/' && sql[i + 1] === '*') {
      let depth = 1
      i += 2
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2 } else if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2 } else i++
      }
    } else if (c === '"' || c === "'") {
      const isE = c === "'" && i > 0 && (sql[i - 1] === 'E' || sql[i - 1] === 'e') && !/[\w$]/.test(sql[i - 2] ?? '')
      i++
      while (i < sql.length) {
        if (isE && sql[i] === '\\') {
          if (sql[i + 1] === "'") found.push(i + 1)
          i += 2
        } else if (sql[i] === c) {
          if (sql[i + 1] === c) { i += 2 } else { i++; break }
        } else i++
      }
    } else i++
  }
  return found
}

/**
 * `stripSqlComments` made E-string aware: each `\'` inside an E-string is
 * masked (same length) so the shared stripper sees one intact string, then put
 * back. Length and newlines are preserved, as the callers rely on.
 */
export function stripComments(sql) {
  const quotes = eStringEscapedQuotes(sql)
  if (quotes.length === 0) return stripSqlComments(sql)
  const masked = sql.split('')
  for (const q of quotes) masked[q] = '_'
  const out = stripSqlComments(masked.join('')).split('')
  for (const q of quotes) if (out[q] === '_') out[q] = "'"
  return out.join('')
}

/** Lower-cased names declared with an array type anywhere in the (stripped) SQL. */
export function arrayVariableNames(code) {
  const names = new Set()
  for (const m of code.matchAll(ARRAY_DECL_RE)) names.add(m[1].toLowerCase())
  return names
}

/**
 * End index (exclusive) of the string literal starting at `i`, or -1 if `i` does
 * not start one (or it is unterminated). Handles `'…'` with `''`, `E'…'` with
 * backslash escapes, and `$tag$…$tag$`.
 */
export function literalEnd(code, i) {
  const c = code[i]
  if ((c === 'E' || c === 'e') && code[i + 1] === "'") {
    let k = i + 2
    while (k < code.length) {
      if (code[k] === '\\') { k += 2; continue }
      if (code[k] === "'") {
        if (code[k + 1] === "'") { k += 2; continue }
        return k + 1
      }
      k++
    }
    return -1
  }
  if (c === "'") {
    let k = i + 1
    while (k < code.length) {
      if (code[k] === "'") {
        if (code[k + 1] === "'") { k += 2; continue }
        return k + 1
      }
      k++
    }
    return -1
  }
  if (c === '$') {
    const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(code.slice(i, i + 80))
    if (!m) return -1
    const end = code.indexOf(m[0], i + m[0].length)
    return end === -1 ? -1 : end + m[0].length
  }
  return -1
}

const ASSIGN_RE = /(?<![\w.])([a-z_]\w*)\s*:=\s*/gi
const IDENT_RE = /([a-z_]\w*)(?![\w.(])/iy
const CONCAT_RE = /\s*\|\|\s*/y
const CAST_RE = /\s*::/y
// `::<type>[]` / `::<type> ARRAY` — a cast TO an array type (`::` binds tighter than `||`).
const ARRAY_CAST_RE = new RegExp(String.raw`\s*::\s*${TYPE_RE}(?:(?:\s*\[[^\]]*\])+|\s+ARRAY\b(?:\s*\[[^\]]*\])?)`, 'iy')
const SCALAR_CAST_RE = /\s*::/y
const SUBSCRIPT_RE = /\s*\[/y
const SLICE_COLON_RE = /(?<!:):(?!:)/

function sticky(re, code, at) {
  re.lastIndex = at
  return re.exec(code)
}

/**
 * The operand `<ident><tail>` at `at`, or null when no identifier starts there.
 * `isArray` says whether the whole operand still has an ARRAY value, which is
 * what decides if `||` with a bare literal breaks:
 *   problems            array
 *   problems::text[]    array   (cast TO an array type: `[]`, `[][]`, ` ARRAY`)
 *   problems[1:2]       array   (a slice: the subscript contains a lone `:`)
 *   problems::text      text    problems[1] / problems [1]   element, text
 * `::` and `[` bind tighter than `||`, so the tail belongs to the operand.
 */
function operandAt(code, at) {
  const id = sticky(IDENT_RE, code, at)
  if (!id) return null
  const name = id[1].toLowerCase()
  let end = id.index + id[0].length
  const arrayCast = sticky(ARRAY_CAST_RE, code, end)
  if (arrayCast) return { name, end: arrayCast.index + arrayCast[0].length, isArray: true }
  const cast = sticky(SCALAR_CAST_RE, code, end)
  if (cast) return { name, end: cast.index + cast[0].length, isArray: false }
  let sub = sticky(SUBSCRIPT_RE, code, end)
  if (!sub) return { name, end, isArray: true }
  let slice = false
  while (sub) {
    let k = sub.index + sub[0].length
    const from = k
    for (let depth = 1; k < code.length; k++) {
      if (code[k] === '[') depth++
      else if (code[k] === ']' && --depth === 0) break
    }
    if (k >= code.length) return { name, end: from, isArray: false }
    if (SLICE_COLON_RE.test(code.slice(from, k))) slice = true
    end = k + 1
    sub = sticky(SUBSCRIPT_RE, code, end)
  }
  // A cast AFTER the subscripts decides the final type: `problems[1:2]::text` is
  // text, `problems[1]::text[]` is an array.
  const tailArray = sticky(ARRAY_CAST_RE, code, end)
  if (tailArray) return { name, end: tailArray.index + tailArray[0].length, isArray: true }
  const tailCast = sticky(SCALAR_CAST_RE, code, end)
  if (tailCast) return { name, end: tailCast.index + tailCast[0].length, isArray: false }
  return { name, end, isArray: slice }
}

function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === '\n') line++
  return line
}

/**
 * File-level opt-out: `-- array-literal-append-ok: <function> — <why>`.
 * Subject AND reason are mandatory; every gap is `[^\S\n]` (horizontal
 * whitespace only) — the #1081 fail-open fix, copied from
 * serialization-raise-matchers.mjs rather than re-derived.
 */
const OPT_OUT_RE =
  /(?:--|\/\*)[^\S\n]*array-literal-append-ok:[^\S\n]*([A-Za-z0-9_."]+)[^\S\n]*[-—–:][^\S\n]*(?!\*\/)\S/g

export function optOuts(sql) {
  const found = []
  for (const m of sql.matchAll(OPT_OUT_RE)) found.push(m[1])
  return found
}

/**
 * Every bare-literal append/prepend onto an array-typed variable in one
 * migration's SQL. `stripSqlComments` preserves length and newlines, so the
 * reported lines refer to the original text.
 */
export function findArrayLiteralAppends(sql) {
  const code = stripComments(sql)
  const arrays = arrayVariableNames(code)
  if (arrays.size === 0) return []
  const hits = []
  for (const a of code.matchAll(ASSIGN_RE)) {
    const start = a.index
    const opStart = a.index + a[0].length
    let kind = null
    let end = -1

    const operand = operandAt(code, opStart)
    if (operand && arrays.has(operand.name)) {
      const op = operand.isArray ? sticky(CONCAT_RE, code, operand.end) : null
      if (op) {
        const litAt = op.index + op[0].length
        const e = literalEnd(code, litAt)
        if (e !== -1 && !sticky(CAST_RE, code, e)) { kind = 'append'; end = e }
      }
    } else {
      const e = literalEnd(code, opStart)
      if (e !== -1) {
        const op = sticky(CONCAT_RE, code, e)
        if (op) {
          // `arr::text` / `arr[1]` / `arr [1]` are scalars; `arr::text[]` / `arr[1:2]` are not.
          const rhs = operandAt(code, op.index + op[0].length)
          if (rhs && rhs.isArray && arrays.has(rhs.name)) { kind = 'prepend'; end = rhs.end }
        }
      }
    }
    if (kind) {
      const text = code.slice(start, end).replace(/\s+/g, ' ').trim()
      hits.push({ kind, line: lineOf(code, start), text: text.length > 140 ? `${text.slice(0, 137)}...` : text })
    }
  }
  return hits
}
