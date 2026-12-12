// Matchers and pure text helpers for the timezone-hydration guard
// (`scripts/check-timezone-hydration.mjs` / `npm run lint:tz`).
//
// They live in their own module for the same reason `tap-target-matchers.mjs`
// does: **this guard's bugs are silent by construction.** It exists to catch a
// timestamp rendered without `timeZone: 'Asia/Manila'` — CLAUDE.md invariant
// #5 — and a matcher that fails to match prints the exact same cheerful ✔ as
// one that inspected everything. There is no failing test to notice; there is
// only an 8-hours-wrong timestamp that ships to a real user and nobody finds
// out until someone eyeballs a screenshot. Four were found while splitting
// this module out and are fixed here (see the exports below for detail):
//
//   1. The "skip a call after a line comment" check was `before.includes('//')`
//      — a plain substring test, so a `//` inside a STRING earlier on the same
//      line (a URL: `const u = 'https://x'; d.toLocaleDateString()`) silently
//      swallowed a real, uncommented violation. False NEGATIVE.
//   2. The `tz-ok` escape hatch required no reason — `// tz-ok` alone silenced
//      the guard exactly the way a bare `tap-ok:` once did in the sibling
//      guard, before that one was fixed to require a real reason. `TZ_OK_RE`
//      now requires `tz-ok: <reason>`.
//   3. A named options const's definition was resolved with `lines.findIndex`
//      — the FIRST `const <name>` anywhere in the WHOLE file. Two unrelated
//      functions declaring their own local `OPTS` (one curated WITH
//      `timeZone`, one without) meant the file-first definition silenced a
//      call whose *actual*, later-declared `OPTS` had no `timeZone` at all.
//      False NEGATIVE. Fixed by resolving the NEAREST preceding definition —
//      still a heuristic (no real scope analysis), but it matches how a
//      `const` a call actually reads is spelled in this codebase: declared
//      just above its use, not divined from elsewhere in the file.
//   4. The noon-anchor receiver check — `new Date\([^)]*T12:00:00` — cannot
//      cross a `)`, so a noon anchor written with any nested call before the
//      marker (`new Date(getStr(d) + 'T12:00:00Z')`) failed to resolve, and a
//      genuinely date-only, hydration-safe render was flagged. False
//      POSITIVE. Fixed with a balanced-paren extraction of the `new Date(…)`
//      arguments before testing for the anchor.
//
// None of the four announced themselves — each one either under- or
// over-reported by exactly one call site, buried in whatever file happened to
// hit the shape. So `scripts/__tests__/timezone-hydration-matchers.test.ts`
// is dominated by NEGATIVE assertions (what must *not* match, and what must
// still be flagged despite looking similar to an exemption) rather than happy
// path checks, which would have passed against all four bugs above.
//
// `git ls-files`, file reading, reporting and `process.exit` stay in the
// guard script; this module holds only pure functions over an in-memory
// string.

/** `.toLocaleDateString(` / `.toLocaleTimeString(` / `.toLocaleString(` — the
 * three timezone-sensitive formatters. Module-level `/g` regex: every caller
 * that loops with `.exec()` MUST reset `lastIndex = 0` first (analyzeSource
 * does, once per line) or a second call in the same process silently resumes
 * mid-string instead of restarting. */
const METHOD_RE = /\.(toLocaleDateString|toLocaleTimeString|toLocaleString)\s*\(/g

/**
 * 2nd argument is a named options const, e.g. `…, ABS_FMT)` — or a DOTTED
 * reference into one, `…, NS.FMT)`. The dotted form used not to be captured at
 * all, so a curated, `timeZone`-carrying namespace object never cleared its own
 * call and the guard reported a correct render. `analyzeSource` resolves the
 * ROOT segment (`NS`), which is the binding a reader actually looks up.
 */
const NAMED_OPTS_RE =
  /\.toLocale(?:Date|Time)?String\(\s*(?:['"][\w-]+['"]\s*,\s*)?([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\)/

/** A date-only render anchored to noon (UTC or local) is the same calendar day
 * in any host timezone — docs/agent-guide/architecture.md#a5's `new Date(d + 'T12:00:00Z')`
 * idiom. Deliberately loose (no `new Date(` requirement): it is also used as a
 * whole-window text test where the surrounding call already establishes context. */
const NOON_ANCHOR_RE = /T12:00:00/

/** Any options object naming `timeZone` — inline, or in a referenced const. */
const TZ_RE = /timeZone/

/**
 * The `// tz-ok: <reason>` escape hatch. Requires a real reason, matching the
 * sibling `OPT_OUT` in `tap-target-matchers.mjs` and `wide-scope-ok:` in
 * `check-wide-scope-filters.mjs` — both were tightened for the identical
 * reason: an opt-out with no reason defeats the one property that makes it
 * auditable (a reviewer greps `tz-ok` and reads why). `[^\S\n]*` — spaces and
 * tabs, not a newline — keeps the reason on the marker's own line, so a
 * dangling `tz-ok:` can't be satisfied by whatever code happens to follow on
 * the next line.
 *
 * A BLOCK comment is accepted too (and a bare `*`, for a JSDoc continuation
 * line), matching `trigger-rls-ok:` and `replay-ok:`. The `(?!\*\/)` is the
 * other half of that, exactly as in those two: without it a reasonless block
 * marker satisfies `\S` with the comment terminator — the bug
 * check-action-authz.mjs and check-wide-scope-filters.mjs both shipped.
 */
const TZ_OK_RE = /(?:\/\/|\/\*|\*)\s*tz-ok:[^\S\n]*(?!\*\/)\S/

// A bare string-literal statement — `'use strict'`, `'use server'`, etc. —
// the shape a directive itself takes, and the only "statement" other than a
// comment or blank line that may precede one in the PROLOGUE. It must end the
// statement: a `;`, end of line, or a comment — so `'use strict' + x` is an
// expression, not a directive. Group 2 is the directive text.
const STRING_STATEMENT_RE = /^(['"])([^'"]*)\1\s*(?:;|$|(?=\/[/*]))/

/**
 * True when `directive` (e.g. `'use client'`, `'use server'`) appears as a
 * real directive-prologue statement of the file: before the first real
 * statement, where only blank lines, `//` line comments, block comments
 * (`/* … *\/`, multi-line included), and OTHER directive-string statements
 * may precede it. Stops at the first real statement, so a directive spelled
 * inside a function body or after an import is NOT a file directive — it is
 * just a string expression.
 *
 * This replaces an EIGHT-LINE scan (`isClientFile` / `isServerActionFile`
 * used to look at `lines.slice(0, 8)` only) that silently missed a directive
 * sitting after a longer file-header comment — found on 8 real `'use
 * server'` action files (e.g. `lib/dashboard/actions/launchpad.ts`, directive
 * on line 10 after a 9-line `//` header) AND on ~50 real `'use client'`
 * components (e.g. `components/post-proposals/ReviewPanel.tsx`, line 21).
 * Every one of those was invisible to `computeClientReachableSet` and to
 * `analyzeClockRenderInit`/`findR3Violations`'s own `isClientFile` gate —
 * not a hypothetical edge case.
 *
 * Takes either the full source text or an array of lines (both call shapes
 * are in use across the guard family).
 */
function hasDirective(textOrLines, directive) {
  const lines = Array.isArray(textOrLines) ? textOrLines : textOrLines.split('\n')

  let inBlockComment = false
  // A shebang may only sit on line 1 and precedes the prologue.
  for (let i = lines[0]?.startsWith('#!') ? 1 : 0; i < lines.length; i++) {
    let rest = lines[i]

    if (inBlockComment) {
      const end = rest.indexOf('*/')
      if (end === -1) continue // still inside the block comment
      rest = rest.slice(end + 2)
      inBlockComment = false
    }

    // Consume the line piece by piece: comments (possibly several, tracking
    // a block comment left open at EOL) and string-statement directives —
    // a trailing `// why` or a second directive on the same line
    // (`"use strict"; "use client";`) must not hide the one we want.
    for (;;) {
      const trimmed = rest.trim()
      if (trimmed === '' || trimmed.startsWith('//')) break
      if (trimmed.startsWith('/*')) {
        const close = trimmed.indexOf('*/', 2)
        if (close === -1) { inBlockComment = true; break }
        rest = trimmed.slice(close + 2)
        continue
      }
      const m = STRING_STATEMENT_RE.exec(trimmed)
      if (!m) return false // the first real statement — the prologue is over
      if (m[2] === directive) return true
      rest = trimmed.slice(m[0].length) // another directive, e.g. 'use strict'
    }
  }
  return false
}

/**
 * True only when `'use client'` appears as a real directive statement in the
 * file's prologue (see `hasDirective`), NOT merely mentioned in a comment or
 * string. Not used to gate the scan — the guard covers client AND server
 * files (a server-rendered timestamp ships a static 8h-off value with no
 * hydration error at all) — kept exported for callers/diagnostics that do
 * care whether a specific violation sits in a client component.
 */
function isClientFile(lines) {
  return hasDirective(lines, 'use client')
}

/**
 * Does a `//` line-comment start somewhere in `text` OUTSIDE of a string
 * literal? Used to answer "does the call itself sit after a comment token,
 * i.e. is it dead code rather than a real call".
 *
 * Regression for bug #1 above: a naive `text.includes('//')` treats a `//`
 * inside a STRING (a URL: `'https://x'`) as a comment start, so a real call
 * later on the same line — `const u = 'https://x'; d.toLocaleDateString()` —
 * was silently skipped. This walks the text tracking quote state (single,
 * double, template — escape-aware, not nesting-aware, which is enough for a
 * single line) and only counts a `//` seen while no quote is open.
 */
function hasLineCommentBefore(text) {
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '/' && text[i + 1] === '/') return true
  }
  return false
}

/**
 * The text between the `(` at `openIdx` and its balanced closing `)`, or
 * `null` if `text` doesn't close it (single-line, not quote-aware — matching
 * the grep-grade rest of this guard).
 *
 * Regression for bug #4 above: without balancing, a regex like
 * `new Date\([^)]*T12:00:00` cannot cross the `)` of a NESTED call —
 * `new Date(getStr(d) + 'T12:00:00Z')` — because `[^)]*` stops at the first
 * `)`, which belongs to `getStr(d)`, not to `new Date(`.
 */
function extractBalancedParenArgs(text, openIdx) {
  let depth = 0
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i]
    if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return text.slice(openIdx + 1, i)
    }
  }
  return null
}

/**
 * Is `name` assigned somewhere in `lines` from a noon-anchored `new Date(…)`
 * — e.g. `const s = new Date(start + 'T12:00:00Z')`, read many lines later as
 * `s.toLocaleDateString(...)`? A date-only render off such a receiver is
 * stable in any timezone (same reasoning as `NOON_ANCHOR_RE` inline), so it's
 * resolved the same way a named options const is resolved.
 *
 * Uses `extractBalancedParenArgs` rather than a `[^)]*` regex — see bug #4.
 */
function isNoonAnchoredReceiver(lines, name) {
  const assignRe = new RegExp(`\\b${name}\\b\\s*=\\s*new Date\\(`)
  for (const l of lines) {
    const m = assignRe.exec(l)
    if (!m) continue
    const openIdx = m.index + m[0].length - 1 // index of the '(' itself
    const args = extractBalancedParenArgs(l, openIdx)
    if (args != null && NOON_ANCHOR_RE.test(args)) return true
  }
  return false
}

/**
 * Resolve which `const/let/var <optsName> = …` a call at `callLineIdx` means,
 * searching from the call line BACKWARD first (the nearest preceding
 * definition — how a reader actually resolves an identifier: declared above
 * its use, in the same or an enclosing scope), then forward as a fallback for
 * unusual ordering. Returns -1 if `optsName` is never defined in this file at
 * all (imported/external — trust it).
 *
 * Regression for bug #3 above: the original resolved with `lines.findIndex`,
 * i.e. the FIRST `const <name>` in the whole file, regardless of which
 * function the call actually sits in. Two unrelated functions each declaring
 * their own local `OPTS` — one WITH `timeZone`, one without — meant the
 * file-first (WITH `timeZone`) definition silenced a call whose real,
 * later-declared `OPTS` had none. Nearest-preceding fixes the common case;
 * it is still a heuristic, not a scope analysis.
 */
function resolveNamedOptsDefIndex(lines, callLineIdx, optsName) {
  // Two spellings of the same local binding. The destructured one —
  // `const { FMT } = FORMATS` — used to be invisible, and an unfound name is
  // treated as IMPORTED and therefore TRUSTED, so a local options object with
  // no `timeZone` silently cleared every call that read it. That is this
  // guard's silent direction, and the one shape here that hid a real violation
  // rather than inventing a false one.
  const re = new RegExp(
    `(?:const|let|var)\\s+${optsName}\\b` +
      `|(?:const|let|var)\\s*\\{[^}]*\\b${optsName}\\b[^}]*\\}\\s*=`,
  )
  for (let k = callLineIdx; k >= 0; k--) {
    if (re.test(lines[k])) return k
  }
  for (let k = callLineIdx + 1; k < lines.length; k++) {
    if (re.test(lines[k])) return k
  }
  return -1
}

/**
 * Scan `text` (one file's full source) for `toLocale*` calls on a timestamp
 * that lack `timeZone: 'Asia/Manila'` in their options. Pure — no filesystem,
 * no process exit. Returns `{ line, method, text }[]` with 1-based line
 * numbers, so a test can drive the whole heuristic with synthetic sources
 * instead of `git ls-files` + the real tree, and the guard script can attach
 * the file path itself.
 */
/**
 * Does a `tz-ok:` marker annotate the call that starts on line `callLineIdx`
 * and closes on `endLineIdx`?
 *
 * Three placements, all of which a reader writes naturally and only the first
 * of which used to work:
 *   • on the call's own line;
 *   • on the CLOSING line of a wrapped call — `…,\n) // tz-ok: …` — which is
 *     where the marker has to go once the arguments are broken out;
 *   • in the contiguous comment block directly above, the placement
 *     `check-action-authz.mjs:optOutReason` already accepts.
 *
 * The backward walk stops at the first line that is neither blank nor a
 * comment: a marker separated from the call by real code annotates that code,
 * not this call, and adopting it would silence a site nobody reviewed.
 */
function optOutApplies(lines, callLineIdx, endLineIdx) {
  for (let k = callLineIdx; k <= endLineIdx && k < lines.length; k++) {
    if (TZ_OK_RE.test(lines[k])) return true
  }
  for (let k = callLineIdx - 1; k >= 0; k--) {
    const t = lines[k].trim()
    if (t === '') continue
    if (TZ_OK_RE.test(t)) return true
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.endsWith('*/')) continue
    return false
  }
  return false
}

function analyzeSource(text) {
  const lines = text.split('\n')
  const violations = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    METHOD_RE.lastIndex = 0
    let m
    while ((m = METHOD_RE.exec(line)) !== null) {
      const method = m[1]
      const col = m.index
      // Skip if the call sits after a line comment (i.e. is not real code).
      const before = line.slice(0, col)
      if (hasLineCommentBefore(before)) continue

      // Window: a few lines back (receiver assignment / noon anchor) + forward
      // (multiline options object).
      const window = lines.slice(Math.max(0, i - 3), i + 9).join('\n')

      // `timeZone` clears this call ONLY if it is this call's own option, and an
      // inline options object can only sit AFTER the method's opening paren. The
      // window above reaches 3 lines backward, so a `timeZone: 'Asia/Manila'`
      // belonging to a PRECEDING call cleared the one below it — the guard's own
      // failure mode, silent by construction ([[reference_static_guards_fail_silently]]).
      // Scope the timeZone test to the call's own argument list instead. A named
      // options const is not affected: NAMED_OPTS_RE resolves that separately.
      const callArgs = extractBalancedParenArgs(
        lines.slice(i, i + 9).join('\n'),
        line.indexOf('(', col),
      )

      // The opt-out is scoped to THIS call: its own line, through the line its
      // argument list closes on, plus the comment block directly above.
      const endLineIdx = i + (callArgs == null ? 0 : (callArgs.match(/\n/g) ?? []).length)
      if (optOutApplies(lines, i, endLineIdx)) continue

      if (callArgs != null ? TZ_RE.test(callArgs) : TZ_RE.test(window)) continue

      // The noon anchor legitimately looks BACKWARD — the receiver is built
      // above the render — so it keeps the wider window.
      if (NOON_ANCHOR_RE.test(window)) continue

      // Receiver is a simple identifier assigned from a noon-anchored Date
      // elsewhere in the file (e.g. `const s = new Date(start + 'T12:00:00Z')`
      // then `s.toLocaleDateString(...)` many lines later — a date-only render,
      // stable in any zone). Resolve it the way we resolve named option consts.
      const recv = before.trimEnd().match(/([A-Za-z_$][\w$]*)$/)
      if (recv && !/\)\s*$/.test(before.trimEnd())) {
        const name = recv[1]
        if (isNoonAnchoredReceiver(lines, name)) continue
      }

      // Named options const passed as 2nd arg (e.g. `, ABS_FMT)`). Resolve its
      // definition in-file: trust it only if curated WITH timeZone, or if it's
      // imported (defined elsewhere). A local const WITHOUT timeZone still flags.
      const named = line.slice(col).match(NAMED_OPTS_RE)
      if (named) {
        // `NS.FMT` resolves through its ROOT binding — that is the `const` a
        // reader looks up, and the only one this file can see.
        const optsName = named[1].split('.')[0].trim()
        const defIdx = resolveNamedOptsDefIndex(lines, i, optsName)
        if (defIdx === -1) continue // imported/external options object — trust it
        if (TZ_RE.test(lines.slice(defIdx, defIdx + 8).join('\n'))) continue
        // falls through: local options const lacks timeZone → flag
      }

      if (method === 'toLocaleString') {
        // Numbers dominate `toLocaleString`; only flag an inline Date receiver.
        if (!/new Date\([^)]*\)\s*\.toLocaleString\s*\(/.test(line.slice(0, col + 20)) &&
            !before.includes('new Date(')) {
          continue
        }
      }
      violations.push({ line: i + 1, method, text: line.trim() })
    }
  }
  return violations
}

export {
  METHOD_RE,
  NAMED_OPTS_RE,
  NOON_ANCHOR_RE,
  TZ_RE,
  TZ_OK_RE,
  isClientFile,
  hasDirective,
  hasLineCommentBefore,
  extractBalancedParenArgs,
  isNoonAnchoredReceiver,
  resolveNamedOptsDefIndex,
  optOutApplies,
  analyzeSource,
}
