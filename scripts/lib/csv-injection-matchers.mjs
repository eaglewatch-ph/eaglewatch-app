// Matchers and pure analysis for the csv-injection guard
// (`scripts/check-csv-injection.mjs` / `npm run lint:csv`).
//
// They live in their own module for the reason `tap-target-matchers.mjs`
// documents for its guard: **a matcher that matches nothing prints the same
// cheerful ✔ as a matcher that matches everything.** For THIS guard the failure
// mode is worse than a missed lint nit — a false "no violations" here means a
// hand-rolled CSV cell can carry an un-neutralized `=`/`+`/`-`/`@` formula
// straight into a spreadsheet (OWASP CSV/formula injection). Two silencers were
// found while this module was split out, both fixed here, both regression-tested:
//
//   * `SHARED_IMPORT_RE` used to run against the RAW file text, so a file that
//     merely *mentions* `escapeCsvCell` in a comment or a string (e.g. a
//     `// csv-ok: … escaped via escapeCsvCell in workforce-export.ts …` marker,
//     or an error message quoting the name) counted as "imports the shared
//     escaper" and silently suppressed RULE B — even in a file that never
//     imports anything. Fixed by testing against `blankCommentsAndStrings`
//     output instead of the raw text.
//   * The `csv-ok` escape hatch accepted a bare marker with no reason — unlike
//     every sibling guard's opt-out (`wide-scope-ok:`, `replay-ok:`,
//     `authz-ok:`, `tap-ok:`), which all require a non-empty reason on the
//     line. `// csv-ok` alone (no colon, no reason) used to satisfy it. Fixed
//     to require `csv-ok:` followed by a real reason, matching the siblings.
//     Checked against the tree: all 3 existing markers already carry a reason,
//     so this is a pure tightening — zero real-file impact.
//
//   * RULE B's "has an escaper" test was ONE file-wide boolean (any shared-escaper
//     name anywhere in the file, any `csv-ok:` anywhere in the file), so one
//     correct export silenced a second, hand-rolled `.join(',')` export in the
//     same file. Fixed: RULE B now runs per `.join(',')` site and the `csv-ok:`
//     opt-out is per site (the site's line, or the comment block directly above it).
//   * The per-site test was still per top-level FUNCTION: `safe.map(escapeCsvCell)
//     .join(',')` next to `raw.join(',')` in one function (or two nested handlers in
//     one component) both passed. Fixed (#130): the evidence must belong to the
//     individual join — its RECEIVER expression must be escaped (see
//     `joinIsEscaped`): a ternary whose every branch is, `.map(<escaper>)` (after
//     skipping filter/slice/reverse/sort), an array literal whose every element is a
//     constant / escaper call / escaped spread / identifier with an escaped binding,
//     such an identifier (one declaration before the join, no writes, every push
//     escaped), or a call to a same-file helper that escapes.
//   * `\bname\b` made a parameter, local or `row.cell` property that merely shares a
//     helper's name count as the helper (#131). Fixed: inside a unit an escaper name
//     is evidence only when every use of it (not after a `.`) is a call or a
//     `.map(NAME)` argument.
//   * A star-led or `//`-led line inside a multi-line template literal marked the
//     live `${rows.join(',')}` on it dead (#142). Fixed: a join is dead only when the
//     raw-line test AND the blanker agree it is not code.
//
// Known limits (all fail-closed: reported, never silently passed): a value laundered
// through a function parameter or an object property is not traced; a binding in a
// different top-level unit, a nested helper function, a cast (`as T`), a `||`/`??`
// fallback or a template-literal cell is not recognised; the parser is a bracket-
// matching heuristic, not a TypeScript AST. Mark a real non-CSV join with `csv-ok:`.
//
// The file-discovery loop (`git ls-files`), file reading, reporting and
// `process.exit` stay in the guard script.

const CANONICAL = 'lib/csv.ts'

/**
 * The quote-doubling fingerprint of a hand-rolled CSV escaper:
 * `replace(/"/g, '""')` (or the double-quoted spelling, `"\"\""`), with any
 * amount of whitespace/newlines around the arguments. Deliberately does NOT
 * match `.replace(/"/g, '')` (not doubling — a different, unrelated cleanup)
 * or `replace(/'/g, "''")` (doubles single quotes, not the double quote CSV
 * needs escaped).
 *
 * The optional `,?` before the closing paren is load-bearing, and it pairs with
 * the whole-text scan below: a call only acquires a trailing comma when it is
 * WRAPPED across lines, which is precisely the form the line-at-a-time scan
 * could not see. The two gaps compounded — the wrapped shape a formatter
 * produces was invisible twice over.
 */
const QUOTE_DOUBLE_RE = /replace\(\s*\/"\/g\s*,\s*['"]""['"]\s*,?\s*\)/

/** Names of the canonical escapers/builders — importing any of these means a
 *  file is routing through the sanctioned path rather than hand-rolling one. */
const SHARED_NAMES = [
  'escapeCsvCell', 'toCsv', 'toCsvString', 'csvCell', 'buildStoresCsv', 'buildDiffCsv', 'escapeCsv',
]
const SHARED_IMPORT_RE = new RegExp(`\\b(${SHARED_NAMES.join('|')})\\b`)

/** A file emitting CSV: either the MIME type on a `Blob`/`Response`, or the
 *  shared `csvResponse(` helper. */
const CSV_OUTPUT_RE = /text\/csv|csvResponse\s*\(/

/**
 * A cell-joining call that builds a CSV row inline: `.join(',')` / `.join(",")`
 * — the argument is *exactly* the single comma character.
 *
 * Deliberately narrow, and deliberately does NOT match `.join(', ')` (comma
 * + space), `.join(sep)`, or `.join(DELIM)` — a variable or a formatted
 * separator. This was investigated as a possible hole (RULE B could miss an
 * inline row-join spelled either way) and is NOT one in practice: every
 * `.join(', ')` / `.join(' · ')` / `.join('; ')` site in the tree today is
 * either (a) building a human-readable display string, not a CSV row, or (b)
 * living in a file whose actual CSV construction is delegated to an imported
 * builder (`buildDisagreeCsv`, `rosterToCsv`, `exportBySupervisorCsv`, …) —
 * widening this regex to catch those separators would false-positive on both.
 * `.join(',')` with no space is the actual idiom every genuine inline-CSV
 * violation in this codebase's history has used. If a future hand-rolled
 * builder uses a formatted separator, RULE A (the quote-doubling fingerprint)
 * is still there to catch the escaper itself.
 */
const ROW_JOIN_RE = /\.join\(\s*['"],['"]\s*\)/

/**
 * `csv-ok` opt-out — requires a colon and a real reason on the line, mirroring
 * `wide-scope-ok:` / `replay-ok:` / `authz-ok:` / `tap-ok:`. A bare `// csv-ok`
 * with nothing after it used to satisfy the old regex (no colon, no reason
 * required) — the one property that makes an opt-out auditable (a reviewer
 * greps `csv-ok` and reads *why*) was undocumented rather than enforced. All 3
 * markers in the tree already carry a reason, so this tightening changes no
 * real file's outcome.
 */
const OPT_OUT = /\/\/[ \t]*csv-ok:[ \t]*\S/

/** Does `csv-ok: <reason>` appear anywhere on this line? (RULE A scope.) */
function hasOptOutOnLine(line) {
  return OPT_OUT.test(line)
}

/** Does `csv-ok: <reason>` sit on 1-based `line`, or in the comment block
 *  directly above it? Contiguous comment/blank lines only — it must not reach
 *  back into an unrelated statement's comment. */
function optedOutNear(lines, line) {
  if (hasOptOutOnLine(lines[line - 1] ?? '')) return true
  for (let k = line - 2; k >= 0; k--) {
    const t = (lines[k] ?? '').trim()
    // A line above counts only when it is comment-only: a trailing marker on a
    // CODE line belongs to that statement and must not exempt the next one.
    const commentOnly = t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')
    if (commentOnly && hasOptOutOnLine(t)) return true
    if (t === '' || commentOnly) continue
    break
  }
  return false
}

/**
 * Is `filePath` the canonical escaper home (`lib/csv.ts`) — the one file
 * allowed to contain the quote-doubling fingerprint?
 *
 * Exact match on the normalized (forward-slash) path, NOT `endsWith`. The
 * original guard used `path.endsWith(CANONICAL)`, which would also exempt
 * `app/foo/lib/csv.ts` or `packages/x/lib/csv.ts` — any file that happens to
 * sit in a directory named `lib` next to a file named `csv.ts`. No such file
 * exists in the tree today (the other two `csv.ts` files are
 * `lib/mcdo-stores/csv.ts` and `.../dtr-divergence/csv.ts`, neither of which
 * ends with `lib/csv.ts`), so this tightening is also a zero-impact fix — but
 * `endsWith` on a security exemption is exactly the shape of bug this guard
 * exists to catch in application code, so it should not carry it itself.
 */
function isCanonicalFile(filePath) {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '')
  return normalized === CANONICAL
}

/**
 * Does the quote at `i` open a JS string, or is it an apostrophe in JSX text?
 *
 * Borrowed unmodified from the heuristic `tap-target-matchers.mjs` uses (see
 * `opensString` there): a string literal only ever begins where an expression
 * may begin, so look at the previous non-space character — `=`, `(`, `,`,
 * `[`, `{`, `:`, `?`, `+`, `&`, `|`, `;`, `>`, `!`, `=`, `*`, or start-of-file.
 * In JSX prose an apostrophe is preceded by a letter (`couldn't`,
 * `McDonald's`), which none of those match. Getting this wrong in the other
 * direction — reading JSX prose as a string — would blank live code, not just
 * suppress a false SHARED_IMPORT_RE match, so this file keeps its own copy
 * rather than depending on the exact heuristic another module happens to ship.
 */
function opensString(src, i) {
  let k = i - 1
  while (k >= 0 && /\s/.test(src[k])) k--
  if (k < 0) return true
  if ('=(,[{:?+&|;>!*'.includes(src[k])) return true
  // An expression keyword ends in a letter, but an expression starts right after
  // it: `return 'https://x/' + cells.join(',')`.
  const word = /\w+$/.exec(src.slice(Math.max(0, k - 10), k + 1))
  return word !== null && EXPR_KEYWORDS.has(word[0])
}

// Opening a string too eagerly (JSX prose after `in`/`of`) only blanks code, which
// can make Rule B stricter, never looser; opening one too late would leave an
// escaper NAME inside a string visible as code. So over-matching here is the safe side.
const EXPR_KEYWORDS = new Set([
  'return', 'case', 'typeof', 'else', 'throw', 'yield', 'await', 'default',
  'in', 'of', 'void', 'delete', 'new',
])

/**
 * Blank out `//` and `/* … *\/` comments AND the contents of real string /
 * template literals (JSX prose apostrophes left untouched via `opensString`),
 * preserving every byte offset and newline — so `SHARED_IMPORT_RE` only ever
 * sees code, never prose or a quoted example.
 *
 * It is the structural view for Rule B: escaper names, identifiers and brackets
 * are read from it, never from raw text. A `.join(',')` site is dead only when
 * this view AND the raw-line test in `joinIsLive` both agree it is not code, so a
 * misread quote or slash here can only make a join live (a false positive), never
 * hide one.
 *
 * String-aware for the same reason `stripComments` in `tap-target-matchers.mjs`
 * is: a naive scan for `/*`/`//` in raw bytes would misfire on either inside a
 * string (a URL, a `'//'` separator literal), and CSV cells routinely contain
 * both. Unlike that sibling function — which only needs to protect JSX tags
 * from being read out of prose, so it leaves string CONTENTS intact — this one
 * also blanks what's *inside* a real string, because the bug it exists to
 * prevent is a shared-escaper NAME appearing inside a string (an error
 * message, a stale example) rather than as a real imported identifier.
 */
function blankCommentsAndStrings(src) {
  const out = src.split('')
  // Blank from `i`; when `inInterp`, stop after the `}` that closes a template
  // `${ … }` and return the index after it. Interpolation expressions stay CODE
  // (strings/comments inside them are still blanked): a live `${cells.join(',')}`
  // must remain visible to the Rule B check.
  const scan = (start, inInterp) => {
    let i = start
    let depth = 0
    while (i < src.length) {
      const c = src[i]
      if (inInterp) {
        if (c === '{') depth++
        else if (c === '}') {
          if (depth === 0) {
            out[i] = ' '
            return i + 1
          }
          depth--
        }
      }
      if ((c === '"' || c === "'" || c === '`') && opensString(src, i)) {
        const quote = c
        out[i] = ' '
        let k = i + 1
        while (k < src.length) {
          if (src[k] === '\\') {
            if (out[k] !== '\n') out[k] = ' '
            k++
            if (k < src.length && out[k] !== '\n') out[k] = ' '
            k++
            continue
          }
          if (quote === '`' && src[k] === '$' && src[k + 1] === '{') {
            out[k] = ' '
            out[k + 1] = ' '
            k = scan(k + 2, true)
            continue
          }
          if (src[k] === quote) {
            out[k] = ' '
            k++
            break
          }
          // '…' and "…" cannot span lines: one misread quote must never blank
          // past its own line.
          if (quote !== '`' && src[k] === '\n') break
          if (out[k] !== '\n') out[k] = ' '
          k++
        }
        i = k
        continue
      }
      const two = src.slice(i, i + 2)
      if (two === '/*') {
        const end = src.indexOf('*/', i + 2)
        const stop = end === -1 ? src.length : end + 2
        for (let k = i; k < stop; k++) if (out[k] !== '\n') out[k] = ' '
        i = stop
      } else if (two === '//') {
        let k = i
        while (k < src.length && src[k] !== '\n') {
          out[k] = ' '
          k++
        }
        i = k
      } else {
        i++
      }
    }
    return i
  }
  scan(0, false)
  return out.join('')
}

/** Column-0 line that starts a new top-level declaration (or comment/import). */
const UNIT_START_RE = /^(?:export\s|const\s|let\s|var\s|function\s|async\s|class\s|type\s|interface\s|import\s|enum\s|declare\s|abstract\s|['"]use )/
const UNIT_NAME_RE = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class)\s+(\w+)/

/**
 * Split source into top-level units: one per column-0 declaration,
 * running up to the next one. Comments directly above a declaration belong to
 * the previous unit's tail, which is harmless — they are blanked already.
 * Returns `[{ name, start, end }]` as 0-based line indexes (end exclusive);
 * lines before the first declaration form an unnamed leading unit.
 */
function topLevelUnits(blankedLines) {
  const units = []
  let cur = { name: null, start: 0 }
  for (let i = 0; i < blankedLines.length; i++) {
    if (!UNIT_START_RE.test(blankedLines[i])) continue
    if (i > cur.start) units.push({ ...cur, end: i })
    cur = { name: UNIT_NAME_RE.exec(blankedLines[i])?.[1] ?? null, start: i }
  }
  units.push({ ...cur, end: blankedLines.length })
  return units
}

// ---------------------------------------------------------------------------
// RULE B evidence: is THIS join's receiver expression escaped?
//
// Everything below works on two same-length views of the file: `blanked`
// (comments and string contents spaces — used for structure: balanced brackets,
// identifiers, calls) and `text` (raw — used only to recognise a literal element).
// The design is FAIL-CLOSED: anything this code does not positively recognise is
// "not escaped", so a wrong guess can only add a finding, never hide one.
// ---------------------------------------------------------------------------

const MAX_DEPTH = 6
const WS = /\s/
const isWord = (ch) => ch !== undefined && /[\w$]/.test(ch)
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Array methods that keep the cells themselves (filter/reorder/slice) — skipped
 *  when looking at what a receiver chain ends in. */
const PASS_THROUGH = new Set(['filter', 'slice', 'reverse', 'sort', 'toSorted', 'toReversed'])

/** A word before `(` that makes the paren a grouping/condition, not a call. */
const NOT_CALLEE = new Set([
  'return', 'case', 'typeof', 'else', 'throw', 'yield', 'await', 'default', 'in', 'of',
  'void', 'delete', 'if', 'while', 'for', 'switch', 'catch', 'with', 'do', 'instanceof', 'as',
])

/** An author-written constant: string, template WITHOUT interpolation, number, boolean, null. */
const LITERAL_RE =
  /^(?:'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\$]|\\.|\$(?!\{))*`|[+-]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|true|false|null)$/

const ASSIGN_RE = /^(?:\*\*|\?\?|\|\||&&|>>>|>>|<<|[-+*/%&|^])?=(?![=>])/

function skipWsBack(b, i) {
  while (i > 0 && WS.test(b[i - 1])) i--
  return i
}
function skipWsFwd(b, i) {
  while (i < b.length && WS.test(b[i])) i++
  return i
}
function wordBack(b, i) {
  let j = i
  while (j > 0 && isWord(b[j - 1])) j--
  return j
}

/** Index of the opener matching the closer at `close` (all bracket kinds), or -1. */
function matchBack(b, close) {
  let depth = 0
  for (let i = close; i >= 0; i--) {
    const c = b[i]
    if (c === ')' || c === ']' || c === '}') depth++
    else if (c === '(' || c === '[' || c === '{') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** Index of the closer matching the opener at `open`, or -1. */
function matchFwd(b, open) {
  let depth = 0
  for (let i = open; i < b.length; i++) {
    const c = b[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function trimRange(b, s, e) {
  while (s < e && WS.test(b[s])) s++
  while (e > s && WS.test(b[e - 1])) e--
  return [s, e]
}

/** Split [s, e) at top-level commas. */
function splitTop(b, s, e) {
  const parts = []
  let depth = 0
  let from = s
  for (let i = s; i < e; i++) {
    const c = b[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === ',' && depth === 0) {
      parts.push([from, i])
      from = i + 1
    }
  }
  parts.push([from, e])
  return parts
}

/**
 * Parse the member/call chain that ENDS at `end` (exclusive), walking backwards:
 * identifiers, `.`/`?.`, balanced `(...)` and `[...]`. Returns
 * `{ start, segs }` (segs in source order: primary first) or null when something
 * unrecognisable (a string, a `}`, an operator) sits where a segment must be.
 * A leading spread (`...x`) is not part of the chain.
 */
function parseChain(b, end) {
  const rev = []
  let i = end
  for (;;) {
    i = skipWsBack(b, i)
    const c = b[i - 1]
    if (c === ')') {
      const o = matchBack(b, i - 1)
      if (o < 0) return null
      const k = skipWsBack(b, o)
      const before = b[k - 1]
      let isCall = false
      if (before === ')' || before === ']') isCall = true
      else if (isWord(before)) isCall = !NOT_CALLEE.has(b.slice(wordBack(b, k), k))
      rev.push({ t: isCall ? 'call' : 'group', open: o, close: i - 1 })
      if (!isCall) return { start: o, segs: rev.reverse() }
      i = o
      continue
    }
    if (c === ']') {
      const o = matchBack(b, i - 1)
      if (o < 0) return null
      const before = b[o - 1]
      const isIndex = before !== undefined && (isWord(before) || before === ')' || before === ']')
      rev.push({ t: isIndex ? 'index' : 'array', open: o, close: i - 1 })
      if (!isIndex) return { start: o, segs: rev.reverse() }
      i = o
      continue
    }
    if (isWord(c)) {
      const j = wordBack(b, i)
      const name = b.slice(j, i)
      const k = skipWsBack(b, j)
      if (b[k - 1] === '.' && !(k >= 3 && b.slice(k - 3, k) === '...')) {
        rev.push({ t: 'member', name })
        i = k - 1
        if (b[i - 1] === '?') i--
        continue
      }
      rev.push({ t: 'ident', name, at: j })
      return { start: j, segs: rev.reverse() }
    }
    return null
  }
}

/** Top-level `c ? A : B` in [s, e): `{ q, colon }` or null. `?.` and `??` are not ternaries. */
function findTernary(b, s, e) {
  const isTernaryQ = (i) => {
    if (b[i + 1] === '?') return null // `??` — caller skips both
    if (b[i + 1] === '.' && !/\d/.test(b[i + 2] ?? '')) return false // `?.`
    return true
  }
  let depth = 0
  let q = -1
  for (let i = s; i < e; i++) {
    const c = b[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (depth === 0 && c === '?') {
      const t = isTernaryQ(i)
      if (t === null) i++
      else if (t) {
        q = i
        break
      }
    }
  }
  if (q < 0) return null
  depth = 0
  let nested = 0
  for (let i = q + 1; i < e; i++) {
    const c = b[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (depth === 0 && c === '?') {
      const t = isTernaryQ(i)
      if (t === null) i++
      else if (t) nested++
    } else if (depth === 0 && c === ':') {
      if (nested === 0) return { q, colon: i }
      nested--
    }
  }
  return null
}

/** Strip any number of whole-expression outer parens. */
function stripParens(b, s, e) {
  for (;;) {
    ;[s, e] = trimRange(b, s, e)
    if (b[s] === '(' && e - s >= 2 && matchFwd(b, s) === e - 1) {
      s++
      e--
      continue
    }
    return [s, e]
  }
}

/** Where does the initializer starting at `s` end? A `;`, a top-level `,`, a closer, or a
 *  newline that no continuation (operator at either side of the break) bridges. */
function exprEnd(b, s, limit) {
  let depth = 0
  for (let i = s; i < limit; i++) {
    const c = b[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return i
      depth--
    } else if (depth === 0) {
      if (c === ';' || c === ',') return i
      if (c === '\n') {
        let p = i
        while (p > s && WS.test(b[p - 1])) p--
        if (p === s) continue // nothing yet: `const x =\n  [...]`
        const n = skipWsFwd(b, i)
        const prev = b[p - 1]
        const next = b[n]
        const rest = b.slice(n, n + 12)
        if ('=+-*/%&|?:,<>!^~'.includes(prev)) continue
        if (next !== undefined && '.?:+-*/%&|,=<>(['.includes(next)) continue
        if (/^(?:as|satisfies|in|instanceof)\b/.test(rest)) continue
        return i
      }
    }
  }
  return limit
}

/**
 * Unmatched openers around `pos`, innermost first, walking out until the first `(`.
 * Used to classify an occurrence as a parameter / destructuring target.
 */
function enclosingOpeners(b, pos, lower) {
  const out = []
  let depth = 0
  for (let i = pos - 1; i >= lower; i--) {
    const c = b[i]
    if (c === ')' || c === ']' || c === '}') depth++
    else if (c === '(' || c === '[' || c === '{') {
      if (depth > 0) depth--
      else {
        out.push(i)
        if (c === '(') break
      }
    }
  }
  return out
}

/** Is the occurrence at `pos` a write, a parameter, or a second declaration of `name`? */
function isWriteLike(b, pos, name, lower) {
  const end = pos + name.length
  const a = skipWsFwd(b, end)
  if (ASSIGN_RE.test(b.slice(a, a + 6))) return true
  if (b.startsWith('=>', a)) return true
  if (b[a] === '[') {
    const c = matchFwd(b, a)
    if (c >= 0 && ASSIGN_RE.test(b.slice(skipWsFwd(b, c + 1), skipWsFwd(b, c + 1) + 6))) return true
  }
  if (/^\??\.\s*(?:splice|fill|copyWithin)\s*\(/.test(b.slice(a, a + 24))) return true
  const before = b.slice(Math.max(lower, pos - 24), pos)
  if (/\bfor\s*\(\s*$/.test(before) && /^(?:of|in)\b/.test(b.slice(a, a + 3))) return true
  for (const o of enclosingOpeners(b, pos, lower)) {
    const open = b[o]
    const p = skipWsBack(b, o)
    const prev = b[p - 1]
    if (open === '(') {
      const kw = isWord(prev) ? b.slice(wordBack(b, p), p) : ''
      if (kw === 'if' || kw === 'while' || kw === 'switch' || kw === 'with' || kw === 'for') return false
      if (kw === 'catch') return true
      const close = matchFwd(b, o)
      if (close < 0) return true
      let n = skipWsFwd(b, close + 1)
      if (b[n] === ':') {
        // `): ReturnType =>` / `): ReturnType {`
        const m = /^:[\w\s<>[\]|&.,?'"$:()-]*?(?:=>|\{)/.exec(b.slice(n, n + 200))
        return m !== null
      }
      return b.startsWith('=>', n) || b[n] === '{'
    }
    // `{` / `[`: a function/block body ends the search; a pattern followed by `=` is a write.
    if (open === '{') {
      const kw = isWord(prev) ? b.slice(wordBack(b, p), p) : ''
      const isBody = prev === '>' || prev === ')' || (kw !== '' && !['const', 'let', 'var', 'return', 'in', 'of', 'typeof', 'yield', 'await'].includes(kw))
      if (isBody) return false
    }
    const close = matchFwd(b, o)
    if (close >= 0) {
      const n = skipWsFwd(b, close + 1)
      if (ASSIGN_RE.test(b.slice(n, n + 6))) return true
    }
  }
  return false
}

/**
 * #131 — an escaper NAME is evidence inside a unit only if EVERY occurrence there
 * (not preceded by `.`) is a call `NAME(` or the bare argument of `.map(NAME)`.
 * A parameter, local, destructured name or `row.cell` property that merely shares
 * the helper's name makes the name ambiguous there, so it is not an escaper.
 */
function unambiguousEscapers(b, from, to, candidates) {
  const found = new Set()
  // An `import { name } from …` inside the span is the binding itself, not a use.
  const imports = []
  const importRe = /^[ \t]*import\b(?:[^\n{;]*\{[^}]*\}[^\n;]*|[^\n;{]*)\bfrom\b/gm
  importRe.lastIndex = from
  for (let m; (m = importRe.exec(b)) && m.index < to; ) imports.push([m.index, m.index + m[0].length])
  for (const name of candidates) {
    const re = new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`, 'g')
    re.lastIndex = from
    let any = false
    let ok = true
    for (let m; (m = re.exec(b)) && m.index < to; ) {
      if (precededByDot(b, m.index)) continue
      if (imports.some(([i0, i1]) => m.index >= i0 && m.index < i1)) continue
      any = true
      const a = skipWsFwd(b, m.index + name.length)
      const isCall = b[a] === '('
      const isMapArg = /\.map\(\s*$/.test(b.slice(Math.max(from, m.index - 12), m.index)) && /^[,)]/.test(b.slice(a, a + 1))
      if (!isCall && !isMapArg) {
        ok = false
        break
      }
    }
    if (any && ok) found.add(name)
  }
  return found
}

/** Is the previous non-space character a member-access dot (a spread `...` is not one)? */
function precededByDot(b, idx) {
  const k = skipWsBack(b, idx)
  return b[k - 1] === '.' && !(k >= 3 && b.slice(k - 3, k) === '...')
}

/**
 * Same-file helpers that route through an escaper: a top-level unit that CALLS a
 * shared escaper name, or another escaping helper (`NAME(`, or `.map(NAME)`),
 * resolved to a fixpoint so helper-of-helper works. A name that is ambiguous
 * inside the unit (#131) or is the unit's own name does not count as evidence.
 */
function escapingHelpers(units, blankedText, lineOffsets) {
  const helpers = new Set()
  const named = units.filter((u) => u.name)
  for (let changed = true; changed; ) {
    changed = false
    for (const u of named) {
      if (helpers.has(u.name)) continue
      const { from, to } = unitSpan(u, lineOffsets, blankedText.length)
      const candidates = [...SHARED_NAMES, ...helpers].filter((n) => n !== u.name)
      if (unambiguousEscapers(blankedText, from, to, candidates).size > 0) {
        helpers.add(u.name)
        changed = true
      }
    }
  }
  return helpers
}

function unitSpan(u, lineOffsets, total) {
  return { from: lineOffsets[u.start], to: u.end < lineOffsets.length ? lineOffsets[u.end] : total }
}

function argNamesEscaper(ctx, s, e) {
  if (ctx.escapers.size === 0) return false
  const [ts, te] = trimRange(ctx.b, s, e)
  const arg = ctx.b.slice(ts, te)
  if (/^[\w$]+$/.test(arg) && ctx.escapers.has(arg)) return true
  const re = new RegExp(`(?<![.\\w$])(?:${[...ctx.escapers].map(escapeRe).join('|')})\\s*\\(`)
  return re.test(arg)
}

function arrayEscaped(ctx, s, e, depth) {
  return splitTop(ctx.b, s, e).every(([es, ee]) => elementSafe(ctx, es, ee, depth + 1))
}

/** One array element: a constant, a whole-element escaper call, `...escapedArray`, or a bound identifier. */
function elementSafe(ctx, s, e, depth) {
  if (depth > MAX_DEPTH) return false
  const rawTrim = ctx.text.slice(s, e).trim()
  if (rawTrim === '') return true // hole / trailing comma
  if (LITERAL_RE.test(rawTrim)) return true
  // A string or template that is not a pure literal (`'=' + x`, `${x}`) is never safe.
  if (/^['"`]/.test(rawTrim)) return false
  ;[s, e] = stripParens(ctx.b, s, e)
  if (e <= s) return true // only strings/comments, all constants
  if (ctx.b.startsWith('...', s)) return exprEscaped(ctx, s + 3, e, depth + 1)
  const chain = parseChain(ctx.b, e)
  if (!chain || chain.start !== s) return false
  const { segs } = chain
  if (segs.length === 2 && segs[0].t === 'ident' && segs[1].t === 'call') return ctx.escapers.has(segs[0].name)
  if (segs.length === 1 && segs[0].t === 'ident') return bindingEscaped(ctx, segs[0].name, depth, 'element')
  return false
}

/** Is the (array-valued) expression in [s, e) made only of escaped cells? */
function exprEscaped(ctx, s, e, depth) {
  if (depth > MAX_DEPTH) return false
  ;[s, e] = stripParens(ctx.b, s, e)
  if (e <= s) return false
  const t = findTernary(ctx.b, s, e)
  if (t) return exprEscaped(ctx, t.q + 1, t.colon, depth + 1) && exprEscaped(ctx, t.colon + 1, e, depth + 1)
  const chain = parseChain(ctx.b, e)
  if (!chain || chain.start !== s) return false
  const { segs } = chain
  for (let k = segs.length - 1; k >= 0; ) {
    const seg = segs[k]
    if (seg.t === 'call') {
      const callee = segs[k - 1]
      if (!callee) return false
      if (callee.t === 'member') {
        if (PASS_THROUGH.has(callee.name)) {
          k -= 2
          continue
        }
        if (callee.name === 'map') return argNamesEscaper(ctx, seg.open + 1, seg.close)
        return false
      }
      // `rowCells(r).join(',')`: an input helper that returns escaped cells.
      return callee.t === 'ident' && k - 1 === 0 && ctx.escapers.has(callee.name)
    }
    if (k !== 0) return false
    if (seg.t === 'array') return arrayEscaped(ctx, seg.open + 1, seg.close, depth)
    if (seg.t === 'group') return exprEscaped(ctx, seg.open + 1, seg.close, depth + 1)
    if (seg.t === 'ident') return bindingEscaped(ctx, seg.name, depth, 'array')
    return false
  }
  return false
}

/**
 * Identifier `name` used as the receiver (`mode: 'array'`) or as one element
 * (`mode: 'element'`). Accepted only when it has exactly ONE declaration with an
 * initializer, before the join, and nothing else in the unit writes it (assignment,
 * indexed assignment, splice/fill, re-declaration, destructuring, parameter).
 * An array binding must also have every `.push/.unshift` argument be a safe element.
 */
function bindingEscaped(ctx, name, depth, mode) {
  const key = `${mode}:${name}`
  if (ctx.seen.has(key)) return false
  ctx.seen.add(key)
  try {
    const { b } = ctx
    const re = new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`, 'g')
    re.lastIndex = ctx.from
    const occ = []
    for (let m; (m = re.exec(b)) && m.index < ctx.to; ) {
      if (!precededByDot(b, m.index)) occ.push(m.index)
    }
    let decl = -1
    for (const pos of occ) {
      if (/(?:^|[^\w$.])(?:const|let|var)\s+$/.test(b.slice(Math.max(ctx.from, pos - 16), pos))) {
        if (decl >= 0) return false
        decl = pos
      } else if (isWriteLike(b, pos, name, ctx.from)) {
        return false
      }
    }
    if (decl < 0 || decl >= ctx.joinIdx) return false
    // initializer: `= INIT`, with an optional `: type` annotation before the `=`
    let i = skipWsFwd(b, decl + name.length)
    if (b[i] === ':') {
      let d = 0
      for (i++; i < ctx.to; i++) {
        const c = b[i]
        if (c === '(' || c === '[' || c === '{') d++
        else if (c === ')' || c === ']' || c === '}') d--
        else if (c === ';' || d < 0) return false
        else if (c === '=' && d === 0 && b[i + 1] !== '>' && b[i + 1] !== '=' && !'=!<>'.includes(b[i - 1])) break
      }
    }
    if (b[i] !== '=' || b[i + 1] === '=' || b[i + 1] === '>') return false
    const initS = i + 1
    const initE = exprEnd(b, initS, ctx.to)
    if (mode === 'element') return elementSafe(ctx, initS, initE, depth + 1)
    if (!exprEscaped(ctx, initS, initE, depth + 1)) return false
    for (const pos of occ) {
      const a = skipWsFwd(b, pos + name.length)
      const m = /^\??\.\s*(?:push|unshift)\s*\(/.exec(b.slice(a, a + 24))
      if (!m) continue
      const open = a + m[0].length - 1
      const close = matchFwd(b, open)
      if (close < 0) return false
      if (!splitTop(b, open + 1, close).every(([s, e]) => elementSafe(ctx, s, e, depth + 1))) return false
    }
    return true
  } finally {
    ctx.seen.delete(key)
  }
}

/** Ranges [start, end) of `/* … *\/` blocks that open at the start of a line. */
function blockCommentRanges(text) {
  const ranges = []
  const re = /^[ \t]*\/\*/gm
  let at = 0
  for (let m; (m = re.exec(text)); ) {
    if (m.index < at) continue
    const close = text.indexOf('*/', m.index + m[0].length)
    at = close === -1 ? text.length : close + 2
    ranges.push([m.index, at])
  }
  return ranges
}

/**
 * Is the `.join(',')` at `index` live code? Fail-closed: it is dead only when BOTH
 * independent readings agree it is not code —
 *   1. the raw-line test: its line, up to the join, starts (after whitespace) with
 *      `//`, or the join lies inside a `/* … *\/` block that opens at the start of
 *      a line AND its own line starts with `*` or `/*`; and
 *   2. `blankCommentsAndStrings` blanked the join (the `.join` at `index` is not
 *      visible in `blanked`).
 * Either reading alone can be fooled by a multi-line template literal
 * (`` `/* header\n* ${rows.join(',')}` `` executes the join; the raw-line test calls
 * it dead, the blanker keeps `${…}` code visible). A wrong guess by either side can
 * only make a join live — a false positive fixed with a reasoned per-site `csv-ok:`.
 */
function joinIsLive(text, blanked, index, ranges) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1
  const before = text.slice(lineStart, index)
  let rawDead = /^[ \t]*\/\//.test(before)
  if (!rawDead) {
    // A raw `/*` line can sit inside a multi-line template literal, so being in a
    // block range is not enough: the join's own line must also look like a comment
    // line (`*` or `/*` first), else it stays live.
    const inBlock = ranges.some(([from, to]) => index >= from && index < to)
    rawDead = inBlock && /^[ \t]*\/?\*/.test(before)
  }
  if (!rawDead) return true
  return blanked.startsWith('.join', index)
}

/**
 * Is the receiver of the `.join(',')` whose `.` sits at `dot` escaped?
 * `u` = { from, to } char span of the enclosing top-level unit (whole file if none).
 */
function joinIsEscaped(text, blanked, dot, u, escapers) {
  let end = dot
  if (blanked[end - 1] === '?') end-- // `?.join(`
  const chain = parseChain(blanked, end)
  if (!chain) return false
  const ctx = { b: blanked, text, from: u.from, to: u.to, joinIdx: dot, escapers, seen: new Set() }
  return exprEscaped(ctx, chain.start, end, 0)
}

/**
 * Run both rules against one file's already-read text. Pure — no fs, no
 * process. Returns the same violation shape the guard reports:
 * `{ path, line, rule, text }`.
 *
 * RULE A — a hand-rolled quote-doubling escaper (skipped for the canonical
 *          file, and per-LINE `csv-ok:` opts a line out).
 * RULE B — the file emits CSV (a `text/csv` MIME or `csvResponse(`) and a
 *          literal `.join(',')` row-join site is not routed through a shared
 *          escaper. Evaluated PER SITE, on the join's own RECEIVER expression
 *          (`joinIsEscaped`), over comment/string-blanked text: a ternary whose
 *          branches are all escaped; `….map(escaper)` (filter/slice/reverse/sort
 *          skipped); an array literal of constants, whole `escaper(…)` calls, escaped
 *          spreads and identifiers with an escaped binding; an identifier declared
 *          once before the join with an escaped initializer, no write, and only
 *          escaped `push`/`unshift` arguments; or a call to a same-file helper that
 *          escapes (resolved to a fixpoint). An escaper name only counts in a unit
 *          where every use of it is a call or `.map(NAME)` argument. Anything else —
 *          including a value laundered through a function parameter or an object
 *          property, which is not traced — is reported. A site is opted out by
 *          `csv-ok: <reason>` on its own line or in the comment block directly above
 *          it; a marker elsewhere in the file does not cover it.
 */
function analyzeSource(filePath, text) {
  const violations = []
  if (isCanonicalFile(filePath)) return violations

  const lines = text.split('\n')
  const blanked = blankCommentsAndStrings(text)

  // RULE A
  //
  // 🚨 Scanned over the WHOLE text, not line-at-a-time. QUOTE_DOUBLE_RE spells
  // its gaps `\s*`, which matches a newline — but splitting into lines first
  // means there is never a newline left inside a line for it to cross, so the
  // wrapped form a formatter produces the moment the call gets long,
  //
  //     .replace(
  //       /"/g,
  //       '""',
  //     )
  //
  // was invisible. That is a fail-OPEN on a hand-rolled CSV escaper — the one
  // thing this rule exists to find — and the module's own test already asserted
  // that QUOTE_DOUBLE_RE matches that string, so the assertion passed while the
  // driver could never reach the case. Same defect, and the same fix, as the
  // multi-line `.channel(` blind spot in the static-channel guard.
  const ruleA = new RegExp(QUOTE_DOUBLE_RE.source, 'g')
  let a
  while ((a = ruleA.exec(text)) !== null) {
    const line = text.slice(0, a.index).split('\n').length
    // The marker goes on the reported line, or in the comment block directly
    // above it. The lookback is not optional once the scan spans lines: the
    // reported line is where `replace(` STARTS, which for a wrapped call is
    // mid-expression, and a marker written above the statement — the only
    // readable place to put one — would otherwise be invisible. That is the
    // same defect this whole pass is about, and it would have been introduced
    // by the fix for it.
    if (optedOutNear(lines, line)) continue
    violations.push({ path: filePath, line, rule: 'A', text: (lines[line - 1] ?? '').trim() })
  }

  // RULE B
  if (CSV_OUTPUT_RE.test(text)) {
    // Unit boundaries come from the RAW lines: a misread quote must not merge a
    // declaration into the unit above it (that could lend it an escaper).
    const units = topLevelUnits(lines)
    const lineOffsets = []
    for (let off = 0, i = 0; i < lines.length; off += lines[i].length + 1, i++) lineOffsets.push(off)
    const helpers = escapingHelpers(units, blanked, lineOffsets)
    // Per-unit escaper names: shared + same-file helpers, minus any name the unit
    // also uses as a parameter/local/property (#131), and minus the unit's own name.
    const escapersByUnit = new Map()
    const escapersFor = (ui) => {
      if (!escapersByUnit.has(ui)) {
        const u = units[ui]
        const { from, to } = unitSpan(u, lineOffsets, text.length)
        const candidates = [...SHARED_NAMES, ...helpers].filter((n) => n !== u.name)
        escapersByUnit.set(ui, unambiguousEscapers(blanked, from, to, candidates))
      }
      return escapersByUnit.get(ui)
    }
    const comments = blockCommentRanges(text)
    const ruleB = new RegExp(ROW_JOIN_RE.source, 'g')
    let b
    while ((b = ruleB.exec(text)) !== null) {
      if (!joinIsLive(text, blanked, b.index, comments)) continue
      const line = text.slice(0, b.index).split('\n').length
      const ui = units.findIndex((u) => line - 1 >= u.start && line - 1 < u.end)
      const span = ui === -1 ? { from: 0, to: text.length } : unitSpan(units[ui], lineOffsets, text.length)
      const escapers = ui === -1 ? new Set() : escapersFor(ui)
      if (joinIsEscaped(text, blanked, b.index, span, escapers)) continue
      if (optedOutNear(lines, line)) continue
      violations.push({ path: filePath, line, rule: 'B', text: (lines[line - 1] ?? '').trim() })
    }
  }

  return violations
}

export {
  CANONICAL,
  QUOTE_DOUBLE_RE,
  SHARED_IMPORT_RE,
  CSV_OUTPUT_RE,
  ROW_JOIN_RE,
  OPT_OUT,
  hasOptOutOnLine,
  isCanonicalFile,
  opensString,
  blankCommentsAndStrings,
  analyzeSource,
}
