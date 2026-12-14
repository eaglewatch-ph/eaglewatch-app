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
//     same file. Fixed: RULE B now runs per `.join(',')` site, scoped to the
//     enclosing top-level function plus the same-file helpers it references
//     (resolved to a fixpoint), and the `csv-ok:` opt-out is per site (the
//     site's line, or the comment block directly above it).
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
const SHARED_IMPORT_RE =
  /\b(escapeCsvCell|toCsv|toCsvString|csvCell|buildStoresCsv|buildDiffCsv|escapeCsv)\b/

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
 * Does the `/` at `i` open a regex literal (rather than divide, or sit in JSX
 * prose)? Same previous-token idea as `opensString`, plus `>` for an arrow body
 * (`v => /x/.test(v)`). Callers have already ruled out `//` and `/*`.
 */
function opensRegex(src, i) {
  let k = i - 1
  while (k >= 0 && /\s/.test(src[k])) k--
  if (k < 0) return true
  if ('=(,[{:?+&|;>!*'.includes(src[k])) return true
  const word = /\w+$/.exec(src.slice(Math.max(0, k - 10), k + 1))
  return word !== null && EXPR_KEYWORDS.has(word[0])
}

/**
 * Blank the regex literal that opens at `i` (body and flags kept as spaces) and
 * return the index after it. A literal that never closes on its own line was not
 * one: leave it untouched. Used ONLY for escaper-name detection, so a name that
 * appears inside a regex (`!/escapeCsvCell/.test(v)`) is not read as a call.
 */
function blankRegex(src, out, i) {
  let k = i + 1
  let inClass = false
  while (k < src.length && src[k] !== '\n') {
    if (src[k] === '\\') k += 2
    else {
      if (src[k] === '[') inClass = true
      else if (src[k] === ']') inClass = false
      else if (src[k] === '/' && !inClass) break
      k++
    }
  }
  if (src[k] !== '/') return i + 1
  k++
  while (k < src.length && /[a-z]/.test(src[k])) k++
  for (let m = i; m < k; m++) if (out[m] !== '\n') out[m] = ' '
  return k
}

/**
 * Blank out `//` and `/* … *\/` comments AND the contents of real string /
 * template literals (JSX prose apostrophes left untouched via `opensString`),
 * preserving every byte offset and newline — so `SHARED_IMPORT_RE` only ever
 * sees code, never prose or a quoted example.
 *
 * Regex literals are blanked too: a name inside one is not a call. It is used
 * ONLY to look for shared-escaper names (and same-file helper
 * references). Whether a `.join(',')` site is live never depends on it: a
 * misread quote or slash can only hide an escaper name (a false positive), never
 * a join. See `joinIsLive`.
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
      } else if (c === '/' && opensRegex(src, i)) {
        i = blankRegex(src, out, i)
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

/**
 * Which top-level units route through a shared escaper? A unit does if its
 * code names one directly, or references another same-file unit that does —
 * resolved to a fixpoint, so a helper-of-a-helper counts.
 */
function escapingUnits(units, blankedLines) {
  const texts = units.map((u) => blankedLines.slice(u.start, u.end).join('\n'))
  const escaping = new Set()
  units.forEach((_, i) => { if (SHARED_IMPORT_RE.test(texts[i])) escaping.add(i) })
  const named = units.map((u, i) => [u.name, i]).filter(([n]) => n)
  for (let changed = true; changed; ) {
    changed = false
    for (let i = 0; i < units.length; i++) {
      if (escaping.has(i)) continue
      for (const [name, j] of named) {
        if (j === i || !escaping.has(j)) continue
        if (new RegExp(`\\b${name}\\b`).test(texts[i])) {
          escaping.add(i)
          changed = true
          break
        }
      }
    }
  }
  return escaping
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
 * Is the `.join(',')` at `index` live code? Decided WITHOUT string or regex
 * scanning, fail-closed: it is dead only when its line, up to the join, starts
 * (after whitespace) with `//`, or the join lies inside a `/* … *\/` block that
 * opens at the start of a line AND its own line starts with `*` or `/*`.
 * Anything else — JSX prose, a join inside a string, a trailing comment — counts as live, so a wrong guess can only add a
 * false positive (fixed with a reasoned per-site `csv-ok:`), never hide a join.
 */
function joinIsLive(text, index, ranges) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1
  const before = text.slice(lineStart, index)
  if (/^[ \t]*\/\//.test(before)) return false
  // A raw `/*` line can sit inside a multi-line template literal, so being in a
  // block range is not enough: the join's own line must also look like a comment
  // line (`*` or `/*` first), else it stays live.
  const inBlock = ranges.some(([from, to]) => index >= from && index < to)
  return !(inBlock && /^[ \t]*\/?\*/.test(before))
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
 *          escaper. Evaluated PER SITE: the enclosing top-level function (or a
 *          same-file helper it references, to a fixpoint) must name a shared
 *          escaper, checked against comment/string-blanked text. A site is
 *          opted out by `csv-ok: <reason>` on its own line or in the comment
 *          block directly above it; a marker elsewhere in the file does not
 *          cover it.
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
    const blankedLines = blanked.split('\n')
    // Unit boundaries come from the RAW lines: a misread quote must not merge a
    // declaration into the unit above it (that could lend it an escaper).
    const units = topLevelUnits(lines)
    const escaping = escapingUnits(units, blankedLines)
    const comments = blockCommentRanges(text)
    const ruleB = new RegExp(ROW_JOIN_RE.source, 'g')
    let b
    while ((b = ruleB.exec(text)) !== null) {
      if (!joinIsLive(text, b.index, comments)) continue
      const line = text.slice(0, b.index).split('\n').length
      const unit = units.findIndex((u) => line - 1 >= u.start && line - 1 < u.end)
      if (unit !== -1 && escaping.has(unit)) continue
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
