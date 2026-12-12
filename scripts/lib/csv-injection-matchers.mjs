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
    if (hasOptOutOnLine(t)) return true
    if (t === '' || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue
    break
  }
  return false
}

/** Does `csv-ok: <reason>` appear anywhere in the file? (RULE B scope — the
 *  marker sits near the CSV-emitting call, not necessarily on its own line.) */
function hasOptOutInFile(text) {
  return OPT_OUT.test(text)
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
  return '=(,[{:?+&|;>!*'.includes(src[k])
}

/**
 * Blank out `//` and `/* … *\/` comments AND the contents of real string /
 * template literals (JSX prose apostrophes left untouched via `opensString`),
 * preserving every byte offset and newline — so `SHARED_IMPORT_RE` only ever
 * sees code, never prose or a quoted example.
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
  let i = 0
  while (i < src.length) {
    const c = src[i]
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
        if (src[k] === quote) {
          out[k] = ' '
          k++
          break
        }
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
  return out.join('')
}

/**
 * Run both rules against one file's already-read text. Pure — no fs, no
 * process. Returns the same violation shape the guard reports:
 * `{ path, line, rule, text }`.
 *
 * RULE A — a hand-rolled quote-doubling escaper (skipped for the canonical
 *          file, and per-LINE `csv-ok:` opts a line out).
 * RULE B — emits CSV + builds rows inline via a literal `.join(',')` AND
 *          imports none of the shared escapers (checked against
 *          comment/string-blanked text) — opted out by a `csv-ok:` marker
 *          ANYWHERE in the file, matching the original whole-file scope.
 */
function analyzeSource(filePath, text) {
  const violations = []
  if (isCanonicalFile(filePath)) return violations

  const lines = text.split('\n')
  const importsShared = SHARED_IMPORT_RE.test(blankCommentsAndStrings(text))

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
  if (!importsShared && CSV_OUTPUT_RE.test(text) && ROW_JOIN_RE.test(text)) {
    if (!hasOptOutInFile(text)) {
      const idx = lines.findIndex((l) => CSV_OUTPUT_RE.test(l))
      violations.push({ path: filePath, line: idx + 1, rule: 'B', text: lines[idx].trim() })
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
  hasOptOutInFile,
  isCanonicalFile,
  opensString,
  blankCommentsAndStrings,
  analyzeSource,
}
