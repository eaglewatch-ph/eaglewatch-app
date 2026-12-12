// Matchers and pure analysis for the clock-render guard
// (`scripts/check-clock-render.mjs` / `npm run lint:clock-render`).
//
// WHY THIS EXISTS. React hydration error #418 (Sentry EWIAPP-28): a client
// component that reads the clock DURING RENDER produces different output on
// the server (UTC, Vercel) than on the client (the guard's phone, which is
// routinely skewed) — the two disagree and hydration fails. PR #1236 fixed
// ~45 sites with one pattern: the server computes today/nowMs ONCE and passes
// it down as a plain prop; helpers take `now` as a REQUIRED argument so there
// is no clock-reading default left to fall back to. This guard stops new ones
// of both shapes:
//
//   R1 — a useState/useMemo/useRef/useReducer INITIALIZER in a 'use client'
//        file that reads the clock (direct argument or a lazy `() => …`
//        initializer, multi-line included). Not just a hydration-safety rule:
//        several real hits here (the four guard-request forms' `date_submitted`
//        default) never SSR at all — they mount inside a click-opened modal —
//        but still seed a real business record off a guard's possibly-skewed
//        phone clock instead of the server's. See RequestConsecutiveDayOffForm
//        et al.
//   R2 — a parameter default that reads the clock, in a module reachable
//        (directly or transitively) from a 'use client' file. lib/datetime/pht.ts
//        used to default `phtNowLocal(nowMs = Date.now())` and
//        `formatPhtRelative(ts, nowSec = Math.floor(Date.now() / 1000))` —
//        both dozens of 'use client' imports away from the clock read that
//        actually executes.
//   R2b — the same fallback spelled in the BODY rather than as a default
//        (`opts.now ?? Date.now()`, `x || new Date()`, `??=` / `||=`), in a
//        client-reachable module. Two real hits when it landed:
//        parse-idof-form.ts (a client-side preview fell back to the admin's
//        device todayPHT() for a blank start_date — now a required `today`
//        argument) and the showcase soundoff feed (stamped a realtime row
//        missing submitted_at with the viewer's clock — now dropped). The
//        TERNARY spelling counts too when the other branch re-uses the tested
//        value (`opts.now != null ? opts.now : Date.now()`, `x ? x : clock`).
//   R3 — a clock-seeded LOCAL passed to a hook seed, in a 'use client' file:
//        `const today = new Date().toISOString().split('T')[0]` then
//        `useState(today)` — MovementPanel's shape before #1245, which R1
//        could not see because the hook argument is just a name. Covers
//        typed hooks (`useState<string>(today)`), useReducer's initial arg
//        and init function, and a useMemo factory body; follows copies
//        (`const ymd = d.toISOString()…`) to a fixpoint.
//
// All four rules are grep-grade (no AST), like every guard in this family — see
// scripts/lib/timezone-hydration-matchers.mjs's header for why that trade-off
// is made repo-wide and what it costs. WHAT THIS GUARD CANNOT SEE:
//   • R1 only recognizes FOUR clock-read shapes inside an initializer's
//     argument text: `Date.now()`, zero-arg `new Date()`, `todayPHT()`, and
//     zero-arg `phtNowLocal()` — plus the same three functions passed UNCALLED
//     as a whole argument (`useState(Date.now)`, a lazy initializer). A
//     locally-aliased re-export of one of these under a different name is
//     invisible.
//   • R2b sees only a clock read that is the DIRECT right operand of `??` /
//     `||` (`x ?? Date.now()`) or the head of a TERNARY branch whose other
//     branch re-uses the tested value (see "R2b, ternary spelling" below); a
//     ternary that does not (`live ? Date.now() : frozen`), a clock buried in a
//     branch (`x ? x : fmt(Date.now())`) and an `if (!now) now = Date.now()`
//     slip past. It skips an operand that is really a comparison
//     (`!valid || Date.now() - t > ttl` — `||` binds looser than `>`), so a
//     clock value compared inside a fallback is not reported either.
//   • R2b runs on the whole client-reachable MODULE, so a fallback inside an
//     event handler or effect (post-mount, harmless for hydration) is still
//     reported — by design: it still stamps a record with the device clock.
//     Fix it the same way (required argument / server value), don't opt out.
//   • R3 matches names FILE-WIDE, not by scope — a handler-local `now` and a
//     render-level `now` in two functions of one file are the same name. Two
//     mitigations keep that from false-positiving on the real tree: a clock
//     read inside a nested function body of the initializer is ignored
//     (`setInterval(() => setNow(new Date()))` reads nothing at render), and
//     a name the hook argument binds itself (`rows.map((g) => g.id)`) is not
//     the seeded local. The first costs a real miss: a clock read inside an
//     IMMEDIATELY-invoked callback (`rows.map((r) => r.at ?? Date.now())`)
//     does not seed the local. The second is coarse the other way: ONE
//     binding of the name anywhere in the hook argument shadows it for the
//     whole argument, so `useState(() => { list.map((x, today) => x);
//     return fmt(today) })` is missed (a same-named nested parameter inside
//     the seed — not seen on the real tree). Destructured locals (`const { a } = …`) and
//     a clock value that reaches a hook through a helper's RETURN
//     (`const d = makeDraft()` where makeDraft reads the clock) are not
//     tracked.
//   • The comment/string masks are not regex-literal-aware. A ' or " with no
//     partner on its own line, or one glued to a preceding identifier character or
//     right after a closer `) ] }` / `>` (JSX text such as `Don't`, `{who}'s`), is treated as NOT a string (see
//     isQuoteOpener), so a quote in a regex or JSX text costs at most that one line; a
//     BACKTICK inside a regex literal (`/\`/`) would still open a template
//     literal and blank code until the next backtick (no known instance).
//   • R1's balanced-paren extraction is quote-aware but not comment-aware
//     mid-argument — a clock call spelled inside a STRING inside the
//     initializer (vanishingly unlikely) would false-positive.
//   • R2's "client-reachable" computation is a real (if approximate) import
//     graph — see computeClientReachableSet below — but it only follows
//     static `import`/`export … from`/dynamic `import(` specifiers textually;
//     a `require()` or a computed import path is invisible.
//   • R2's default-value regex looks for `= <clockExpr>` immediately before a
//     `,`, `)` or `}` on the SAME LINE — a default whose clock expression is
//     itself wrapped across multiple lines is invisible (no known instance;
//     every fix in this PR sits on one line, matching the rest of the file).
//
// Opt-out: `// clock-render-ok: <reason>` on the violating line or the
// comment line directly above it (same placement rule as `tz-ok:` /
// `day-bounds-ok:`). The reason is REQUIRED. R2b also accepts it on the
// operator's line when the clock expression wraps; R3 accepts it on the
// declaration line OR the hook line.

import { isClientFile, hasDirective, hasLineCommentBefore } from './timezone-hydration-matchers.mjs'
import { posix as pathPosix } from 'node:path'

// ---------------------------------------------------------------------------
// Shared: opt-out + comment-line helpers (same shape as the sibling guards)
// ---------------------------------------------------------------------------

export const OK_RE = /\/\/\s*clock-render-ok:\s*\S/

export function isCommentLine(text) {
  const t = text.trim()
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')
}

/** Opt-out applies if the marker (with a reason) is on this line, or on the
 *  comment line directly above. */
export function optOutApplies(lines, i) {
  if (OK_RE.test(lines[i])) return true
  const prev = lines[i - 1]
  return prev != null && isCommentLine(prev) && OK_RE.test(prev)
}

// ---------------------------------------------------------------------------
// R1 — useState/useMemo/useRef/useReducer initializer reads the clock
// ---------------------------------------------------------------------------

// The type argument may nest one level (`useState<Map<string, number>>(…)`).
const HOOK_RE = /\b(useState|useMemo|useRef|useReducer)\s*(?:<(?:[^<>]|<[^<>]*>)*>)?\s*\(/g

// Each clock-read shape, checked independently (in this priority order) so a
// violation can be tagged with WHICH shape matched. Zero-arg only for
// `new Date()` / `phtNowLocal()` — `new Date(x)` and `phtNowLocal(nowMs)` are
// explicitly fine (a real value, not a clock read).
const CLOCK_FORMS = [
  ['Date.now()', /Date\.now\(\)/],
  ['new Date()', /\bnew\s+Date\(\s*\)/],
  ['todayPHT()', /\btodayPHT\(\)/],
  ['phtNowLocal()', /\bphtNowLocal\(\s*\)/],
]

// A clock function passed UNCALLED as a hook argument — `useState(Date.now)`
// — is a lazy initializer React calls during the first render, so it is the
// same read. Matched only as a whole top-level argument, never as a
// substring, so `useMemo(() => fmt(Date.now), …)`-style code stays the
// province of CLOCK_FORMS.
const BARE_CLOCK_REF_RE = /^\s*(Date\.now|todayPHT|phtNowLocal)\s*$/

/** '<fn> (reference)' when one of the call's top-level arguments is a bare
 *  clock-function reference, else null. */
function bareClockRef(argText) {
  let depth = 0, start = 0
  const args = []
  for (let i = 0; i < argText.length; i++) {
    const c = argText[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === ',' && depth === 0) { args.push(argText.slice(start, i)); start = i + 1 }
  }
  args.push(argText.slice(start))
  for (const a of args) {
    const m = a.match(BARE_CLOCK_REF_RE)
    if (m) return `${m[1]} (reference)`
  }
  return null
}

/**
 * The text between the `(` at `text[openIdx]` and its balanced closing `)`,
 * tracking single/double/template-literal quotes (escape-aware) so a paren
 * inside a string doesn't unbalance the count. Multi-line — unlike the
 * sibling guards' single-line `extractBalancedParenArgs`, an initializer
 * argument routinely wraps (`useState(\n  init?.x ?? todayPHT()\n)`).
 * Returns `null` if `text` never closes it.
 */
export function extractBalancedParens(text, openIdx) {
  let depth = 0
  let quote = null
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return text.slice(openIdx + 1, i)
    }
  }
  return null
}

/** True when `argText` (trimmed) opens with a zero-arg arrow function —
 *  `() => …` — i.e. a LAZY initializer rather than a direct one. */
function isLazyInitializer(argText) {
  return /^\s*\(\s*\)\s*=>/.test(argText)
}

/**
 * True when the ' or " at `text[i]` has an (unescaped) partner before the
 * end of its line. A '…' / "…" string literal cannot span a line in JS, so
 * a quote with no partner on its line is NOT a string opener — it is JSX
 * text (`<p>Open today's DAR</p>`, detachments/[id]/page.tsx) or sits in a
 * regex literal (`/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i`,
 * ChasePackButton.tsx). Treating it as one used to make maskStrings blank
 * the REST OF THE FILE (and maskComments stop masking it) — silently
 * blinding R2b/R3 for every line below; 9 tracked files had that shape when
 * this was found. With this check the worst case is garbage within one
 * line. (Template literals legitimately span lines and are not checked.)
 */
function closesOnLine(text, i) {
  const q = text[i]
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j]
    if (c === '\n') return false
    if (c === '\\') { j++; continue }
    if (c === q) return true
  }
  return false
}

const OPENER_KEYWORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'void', 'yield', 'await', 'else', 'do', 'throw', 'delete', 'instanceof', 'from', 'import', 'default', 'extends'])

/** A ' or " can only OPEN a string where an expression may start, so it is
 *  judged by the nearest non-blank character before it on its line:
 *    • an identifier character GLUED to the quote (`Don't`) — JSX text, since
 *      two adjacent expressions are invalid code — unless the word is a
 *      keyword that legally precedes an expression (`return'x'`). A word and
 *      the quote SEPARATED by a space is left an opener: `said "hi"` in JSX
 *      text is indistinguishable from `b 'x'`, and real apostrophes are glued;
 *    • a closer `)` `]` `}` (`{who}'s shift`, `<b>Guard</b>'s`) — JSX text;
 *    • `>` glued to the quote (`<b>x</b>'s`) — JSX text, but `=>'x'` and a
 *      spaced comparison `a > 'b'` are code;
 *    • anything else (an operator, `(` `,` `[` `{` `:` `=`, the start of the line)
 *      — an opener.
 *  Without this, two apostrophes on one JSX line pair up and mask the code
 *  between them (`<p>Don't {Date.now()} won't</p>` hid a clock read — PR 7
 *  extra 7; `<p>{who}'s {opts.now ?? Date.now()} {other}'s</p>` the same) or,
 *  worse, pair with the quote of a REAL string further along the line and
 *  leave that string's contents unmasked as code. */
export function isQuoteOpener(text, i) {
  if (!closesOnLine(text, i)) return false
  let j = i - 1
  while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) j--
  if (j < 0 || text[j] === '\n') return true
  const prev = text[j]
  if (/[A-Za-z0-9_$]/.test(prev)) {
    if (j !== i - 1) return true
    let s = j
    while (s >= 0 && /[A-Za-z0-9_$]/.test(text[s])) s--
    return OPENER_KEYWORDS.has(text.slice(s + 1, j + 1))
  }
  if (prev === ')' || prev === ']' || prev === '}') return false
  if (prev === '>') return text[j - 1] === '=' || j !== i - 1
  return true
}

/**
 * Blank out `//` line comments and `/* *\/` block comments in `text`
 * (quote-aware — a `//` or `/*` inside a string/template literal is left
 * alone), replacing their content with spaces so a clock-read MENTION in a
 * comment doesn't false-positive a real violation. Found while writing this
 * guard: `RefresherLensClient.tsx`'s own explanatory comment — "avoids React
 * error #418 from a Date.now() read" — sits inside a useMemo body whose real
 * code reads no clock at all, and without this mask the guard flagged it.
 * Deliberately does NOT mask string/template-literal CONTENTS (only skips
 * over them while scanning) — a clock call spelled inside a template
 * literal's `${…}` interpolation is a real call and must still be seen.
 */
export function maskComments(text) {
  let out = ''
  let quote = null
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (quote) {
      out += c
      if (c === '\\' && i + 1 < text.length) { out += text[i + 1]; i += 2; continue }
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === '`' || ((c === '"' || c === "'") && isQuoteOpener(text, i))) { quote = c; out += c; i++; continue }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') { out += ' '; i++ }
      continue // leaves the '\n' itself to be copied on the next loop iteration
    }
    if (c === '/' && text[i + 1] === '*') {
      out += '  '
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out += text[i] === '\n' ? '\n' : ' '
        i++
      }
      if (i < text.length) { out += '  '; i += 2 } // consume the closing '*/'
      continue
    }
    out += c
    i++
  }
  return out
}

/**
 * R1: every useState/useMemo/useRef/useReducer initializer in `text` whose
 * argument (direct or inside a lazy `() => …`) reads the clock. Only runs
 * when `text` is a 'use client' file — a 'use client' directive is checked
 * the same way `isClientFile` checks it everywhere else in this guard family
 * (a real directive line in the first 8 lines, not a mention in a comment or
 * string). Returns `[]` for a non-client file.
 */
export function analyzeClockRenderInit(text) {
  const lines = text.split('\n')
  if (!isClientFile(lines)) return []

  // Mask comments over the WHOLE file first — same length as `text`, so every
  // index/line-number computed below still lines up — rather than only over
  // each extracted argument. Two real bugs from writing this guard against
  // the real tree forced this: (1) a clock-read MENTION in a comment inside
  // an initializer's body false-positived (RefresherLensClient.tsx's own
  // "avoids React error #418 from a Date.now() read"); (2) a single
  // apostrophe in a comment ("the shell's BulkResultDialog",
  // TrainingDashboardClient.tsx) entered extractBalancedParens' quote-tracker
  // into a STRING it never exited, so the paren count never returned to 0 and
  // the "argument" swallowed several hundred more lines of real JSX looking
  // for a closing paren that was never its own — reported as a violation on
  // whatever clock call it eventually tripped over, from an unrelated hook
  // call far below. Masking comments before any of this runs removes both
  // classes at the source instead of chasing individual apostrophes.
  const masked = maskComments(text)

  const out = []
  HOOK_RE.lastIndex = 0
  let m
  while ((m = HOOK_RE.exec(masked)) !== null) {
    const hook = m[1]
    const openIdx = m.index + m[0].length - 1 // index of the '(' itself
    const argText = extractBalancedParens(masked, openIdx)
    if (argText == null) continue // unbalanced (truncated fixture, etc.) — unresolvable

    const hit = CLOCK_FORMS.find(([, re]) => re.test(argText))
    const clockForm = hit ? hit[0] : bareClockRef(argText)
    if (!clockForm) continue

    const lineIdx = masked.slice(0, m.index).split('\n').length - 1
    const line = lines[lineIdx]
    if (optOutApplies(lines, lineIdx)) continue

    out.push({
      line: lineIdx + 1,
      hook,
      kind: isLazyInitializer(argText) ? 'lazy' : 'direct',
      clockForm,
      text: line.trim(),
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// R2 — a parameter default (incl. a destructured prop default) reads the clock
// ---------------------------------------------------------------------------

// `(?<![=!<>])=(?!=)` — a single `=`, not `==`/`===`/`!=`/`<=`/`>=`/`=>`: a
// real default-value assignment, not a comparison or an arrow. The clock
// expression must be immediately followed by the end of the parameter
// (`,`, `)`, or `}` for a destructured default) on the SAME LINE — see the
// module header for what that costs.
const PARAM_DEFAULT_RE = new RegExp(
  String.raw`(?<![=!<>])=(?!=)\s*` +
    String.raw`(Date\.now\(\)|new\s+Date\(\s*\)|todayPHT\(\)|phtNowLocal\(\s*\)|Math\.floor\(\s*Date\.now\(\)\s*\/\s*1000\s*\))` +
    String.raw`\s*(?=[,)}])`,
  'g',
)

/**
 * R2: every parameter / destructured-prop default in `text` that reads the
 * clock. Pure text scan — the CALLER (the guard script) is responsible for
 * only invoking this on a module it has determined is client-reachable; this
 * function does not gate on 'use client' itself (a default can live in a
 * plain lib/ helper that only BECOMES a problem once a client file imports
 * it — see computeClientReachableSet below).
 */
export function analyzeClockRenderDefaults(text) {
  const lines = text.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (isCommentLine(line)) continue
    if (optOutApplies(lines, i)) continue

    PARAM_DEFAULT_RE.lastIndex = 0
    let m
    while ((m = PARAM_DEFAULT_RE.exec(line)) !== null) {
      if (hasLineCommentBefore(line.slice(0, m.index))) continue
      out.push({ line: i + 1, clockForm: m[1], text: line.trim() })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// R2 support — a real (textual) import graph, so "client-reachable" means
// something more than "imported directly by a 'use client' file"
// ---------------------------------------------------------------------------

// `from '<spec>'` (static import/export-from), `import('<spec>')` (dynamic),
// `import '<spec>'` (side-effect only, no `from`).
const IMPORT_SPEC_RE =
  /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]|\bimport\s+['"]([^'"]+)['"]/g

// A WHOLLY type-only import/export — `import type { X } from '…'` or
// `export type { X } from '…'` — is erased at compile time and never loads
// the module at runtime, so it is not a real edge. `import { type X, y }
// from '…'` (a per-specifier `type` modifier, mixed with a real value `y`)
// IS a real edge and is deliberately NOT matched here — only `type`
// immediately after `import`/`export` covers the WHOLE statement.
// Found while writing this guard: lib/training/recert-admin.ts and
// lib/training/retro-admin.ts (both createAdminClient()-only, server-only)
// were false-flagged reachable purely because two client components import
// `type RefresherDueRow` from the former — no runtime edge at all.
// The clause after `type` is spelled out (`{ … }`, `*`, `* as NS`, or one
// default-import name, each directly followed by `from`): a looser
// `type [\s\S]*? from` also matched a type ALIAS (`export type T = { … }`) and
// ran on to the NEXT `from '…'`, swallowing a real import or re-export.
const TYPE_ONLY_IMPORT_RE =
  /\b(?:import|export)\s+type\s+(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+)\s*from\s*['"][^'"]+['"]/g

/** Every import specifier `text` references, in source order (duplicates kept
 *  out via the caller's visited-set, not here). Skips specifiers that belong
 *  to a wholly type-only import/export (see TYPE_ONLY_IMPORT_RE above). */
export function extractImportSpecifiers(text) {
  const typeOnlySpans = []
  TYPE_ONLY_IMPORT_RE.lastIndex = 0
  let tm
  while ((tm = TYPE_ONLY_IMPORT_RE.exec(text)) !== null) {
    typeOnlySpans.push([tm.index, tm.index + tm[0].length])
  }
  const inTypeOnlySpan = (idx) => typeOnlySpans.some(([start, end]) => idx >= start && idx < end)

  const out = []
  IMPORT_SPEC_RE.lastIndex = 0
  let m
  while ((m = IMPORT_SPEC_RE.exec(text)) !== null) {
    if (inTypeOnlySpan(m.index)) continue
    out.push(m[1] ?? m[2] ?? m[3])
  }
  return out
}

/**
 * Resolve an import `specifier` written in `fromFile` (a repo-root-relative
 * posix path, e.g. `components/foo/Bar.tsx`) against `existingPaths` (a Set
 * of repo-root-relative posix paths that actually exist — no disk access
 * here, so this is testable with a fixture graph). Handles the `@/*` tsconfig
 * alias (→ repo root) and relative (`./`, `../`) specifiers; tries the
 * specifier as-is, `.ts`, `.tsx`, `/index.ts`, `/index.tsx`. A bare package
 * specifier (`react`, `@/` excluded) resolves to `null` — packages are
 * ignored, per the guard's scope.
 */
export function resolveSpecifier(fromFile, specifier, existingPaths) {
  let base
  if (specifier.startsWith('@/')) {
    base = specifier.slice(2)
  } else if (specifier.startsWith('.')) {
    base = pathPosix.normalize(pathPosix.join(pathPosix.dirname(fromFile), specifier))
  } else {
    return null // bare package import — ignored
  }
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]
  for (const c of candidates) {
    if (existingPaths.has(c)) return c
  }
  return null
}

/**
 * The set of files reachable (directly or transitively) from ANY 'use
 * client' file in `files` — a Map/plain-object-like of
 * `repo-root-relative path -> source text`. A 'use client' file is itself
 * always in the returned set (its own defaults are in scope, per R2). Pure —
 * no fs, no git — so a test can drive the whole graph with an in-memory
 * fixture instead of the real tree; the guard script builds `files` from
 * `git ls-files` + `readFileSync` and calls this once.
 *
 * BFS follows import edges through ANY resolvable file (any directory) —
 * a client component can reach lib/datetime/pht.ts through an intermediate
 * hooks/ or types/ module just as easily as directly — but the guard script
 * only REPORTS R2 violations for files under app/, components/, lib/, per
 * the guard's stated scope.
 */
/** True when `lines` opens with a real `'use server'` directive, searched
 *  over the WHOLE prologue (see `hasDirective`), not just the first 8 lines —
 *  8 real action files (e.g. `lib/dashboard/actions/launchpad.ts`) put it
 *  after a multi-line `//` file-header comment. A 'use server' file compiles
 *  to a set of RPC stubs in the client bundle — Next.js strips the function
 *  BODIES and every import they pull in; none of it ships to the browser,
 *  even though a client component textually "imports" named exports from it.
 *  Treating it as a normal edge over-widens reachability: `actions.ts` (a
 *  'use server' file) importing `lib/training/recert-admin.ts` (server-only,
 *  createAdminClient()) does not make the latter client-reachable just
 *  because a 'use client' panel imports an action FROM actions.ts. */
export function isServerActionFile(lines) {
  return hasDirective(lines, 'use server')
}

export function computeClientReachableSet(files) {
  const entries = files instanceof Map ? files : new Map(Object.entries(files))
  const existingPaths = new Set(entries.keys())
  const reachable = new Set()
  const queue = []

  for (const [path, text] of entries) {
    if (isClientFile(text.split('\n'))) {
      reachable.add(path)
      queue.push(path)
    }
  }

  while (queue.length) {
    const cur = queue.shift()
    const text = entries.get(cur)
    if (text == null) continue
    for (const spec of extractImportSpecifiers(text)) {
      const resolved = resolveSpecifier(cur, spec, existingPaths)
      if (!resolved || reachable.has(resolved)) continue
      const resolvedText = entries.get(resolved)
      if (resolvedText != null && isServerActionFile(resolvedText.split('\n'))) continue
      reachable.add(resolved)
      queue.push(resolved)
    }
  }

  return reachable
}

// ---------------------------------------------------------------------------
// Shared: the clock expressions a fallback / seed can read
// ---------------------------------------------------------------------------

/** Replace the CONTENTS of '…' / "…" strings, and the literal text of a
 *  template literal, with spaces — same length, newlines kept, so indices and
 *  line numbers still line up. A template literal's `${…}` interpolation is
 *  real code and is kept verbatim. Pair with maskComments (run that first). */
export function maskStrings(text) {
  let out = ''
  let quote = null // "'" | '"' | '`'
  let interp = 0 // brace depth inside a template `${…}`
  const stack = [] // template nesting: interp depth to resume at
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote === "'" || quote === '"') {
      if (c === '\\' && i + 1 < text.length) { out += '  '; i++; continue }
      if (c === quote) { quote = null; out += c; continue }
      out += c === '\n' ? '\n' : ' '
      continue
    }
    if (quote === '`') {
      if (c === '\\' && i + 1 < text.length) { out += '  '; i++; continue }
      if (c === '`') { quote = null; out += c; continue }
      if (c === '$' && text[i + 1] === '{') {
        stack.push(interp)
        interp = 1
        quote = null
        out += '${'
        i++
        continue
      }
      out += c === '\n' ? '\n' : ' '
      continue
    }
    // code
    if (stack.length) {
      if (c === '{') interp++
      else if (c === '}') {
        interp--
        if (interp === 0) { interp = stack.pop(); quote = '`'; out += c; continue }
      }
    }
    if (c === '`' || ((c === '"' || c === "'") && isQuoteOpener(text, i))) quote = c
    out += c
  }
  return out
}

const CLOCK_EXPR_SRC =
  String.raw`Math\.floor\(\s*Date\.now\(\)\s*\/\s*1000\s*\)|Date\.now\(\)|new\s+Date\(\s*\)|todayPHT\(\)|phtNowLocal\(\s*\)`

function lineOf(text, idx) {
  return text.slice(0, idx).split('\n').length - 1
}

// ---------------------------------------------------------------------------
// R2b — a BODY-level clock fallback (`x ?? Date.now()`), the same hazard as an
// R2 parameter default spelled one statement later
// ---------------------------------------------------------------------------

// `??`, `||`, and their logical-assignment forms, immediately followed by a
// clock expression — the clock read is the FALLBACK operand. `\s*` spans
// newlines (the scan runs on the whole masked file), so a fallback wrapped
// onto the next line is still seen.
const FALLBACK_RE = new RegExp(String.raw`(\?\?=?|\|\|=?)\s*(${CLOCK_EXPR_SRC})`, 'g')

// A depth-0 comparison / logical-AND / instanceof / in, anywhere in the
// rest of the fallback operand: `!valid || Date.now() - t > ttl` parses as
// `!valid || ((Date.now() - t) > ttl)` — `||` binds looser than both `-`
// and `>` — so the clock read feeds a BOOLEAN, not a fallback value.
// Arithmetic and a member chain (`?? Date.now() + 60_000`,
// `?? new Date().toISOString()`) are still a clock-derived fallback.
const COMPARISON_RE = /(?<![=!<>])(?:[<>]=?|[=!]==?)(?![=>])|&&|\binstanceof\b|\bin\b/

/** True when the operand that starts at `from` (just past the clock
 *  expression) contains a depth-0 comparison before it ends. The operand
 *  ends at a depth-0 `,` `;` `?` `:` `||`, a closer that leaves the
 *  enclosing group, or a newline. Nested groups are skipped over. */
function operandIsComparison(text, from) {
  let depth = 0
  let flat = ''
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (c === '(' || c === '[' || c === '{') { depth++; continue }
    if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; continue }
    if (depth > 0) continue
    if (c === '\n' || c === ',' || c === ';' || c === '?' || c === ':') break
    if (c === '|' && text[i + 1] === '|') break
    flat += c
  }
  return COMPARISON_RE.test(flat)
}

/**
 * R2b: every `<expr> ?? <clock>` / `<expr> || <clock>` (and `??=` / `||=`)
 * in `text`. Like analyzeClockRenderDefaults it is scope-blind — the guard
 * script only calls it on client-reachable files. Comments and string
 * contents are masked first. The reported line is the clock expression's
 * line; an opt-out on that line, the operator's line, or the comment line
 * above either applies.
 */
export function findR2bViolations(text) {
  const lines = text.split('\n')
  const masked = maskStrings(maskComments(text))
  const out = []
  FALLBACK_RE.lastIndex = 0
  let m
  while ((m = FALLBACK_RE.exec(masked)) !== null) {
    if (operandIsComparison(masked, m.index + m[0].length)) continue
    const opLine = lineOf(masked, m.index)
    const clockLine = lineOf(masked, m.index + m[0].length - m[2].length)
    if (optOutApplies(lines, opLine) || optOutApplies(lines, clockLine)) continue
    out.push({
      line: clockLine + 1,
      op: m[1],
      clockForm: m[2].replace(/\s+/g, ' '),
      text: lines[clockLine].trim(),
    })
  }
  out.push(...findTernaryFallbacks(masked, lines))
  return out.sort((a, b) => a.line - b.line)
}

// ---- R2b, ternary spelling: `x != null ? x : Date.now()` ---------------------
// The same fallback with a conditional instead of `??`. A ternary whose
// branches have nothing to do with each other (`live ? Date.now() : frozen`)
// is a plain conditional read, not a fallback, so it is flagged only when the
// OTHER branch re-uses a value the condition tests (`opts.now != null ?
// opts.now : clock`, `now === undefined ? clock : now`, `x ? x : clock`).
//
// PRECISELY: "re-uses the tested value" = the other branch mentions (as a whole
// identifier / member path, or a member of it) ANY path that appears in the
// condition — so `dateFrom ? base + '_' + dateFrom : todayPHT()` IS flagged — EXCEPT
// when that branch is itself a string or template literal
// (`dateFrom ? \`from_\${dateFrom}\` : todayPHT()`, an export-filename suffix), which
// is a different value built from the test, not the tested value falling back.

const TERNARY_NON_PATHS = new Set(['typeof', 'void', 'null', 'undefined', 'true', 'false', 'NaN', 'Infinity', 'new', 'in', 'of', 'instanceof', 'return', 'await', 'yield', 'case', 'this'])

/** Normalised identifier / member-chain paths in `s` (`opts?.now` → `opts.now`). */
function ternaryPaths(s) {
  const out = []
  for (const m of s.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*/g)) {
    const p = m[0].replace(/[\s?]/g, '')
    if (!TERNARY_NON_PATHS.has(p)) out.push(p)
  }
  return out
}

/** True when `other` (a branch) re-uses a path the condition `cond` tests —
 *  equal, or a member of it (`opts.now` tested, `opts.now.getTime` used). */
function branchReusesTested(cond, other) {
  // A string/template built FROM the tested value (`${dateTo}_x` as a filename
  // suffix chain) is a different value, not the value falling back.
  if (/^\s*[`'"]/.test(other)) return false
  const tested = ternaryPaths(cond)
  return ternaryPaths(other).some((o) => tested.some((t) => o === t || o.startsWith(t + '.')))
}

/** Index of the `?` that opens the ternary whose `:` is at `colon` — walking
 *  back over the then-branch — or -1 (an object-literal / case colon). */
function ternaryQuestionBefore(text, colon) {
  let depth = 0
  let nested = 0
  for (let k = colon - 1; k >= 0; k--) {
    const c = text[k]
    if (c === ')' || c === ']' || c === '}') depth++
    else if (c === '(' || c === '[' || c === '{') { if (depth === 0) return -1; depth-- }
    else if (depth > 0) continue
    else if (c === ';') return -1
    else if (c === ':') nested++
    else if (c === '?') {
      if (text[k + 1] === '?' || text[k - 1] === '?') continue
      if (text[k + 1] === '.' && !/\d/.test(text[k + 2] ?? '')) continue
      if (nested === 0) return k
      nested--
    }
  }
  return -1
}

/** Index of the `:` closing the ternary whose `?` was just before `from`. */
function ternaryColonAfter(text, from) {
  let depth = 0
  let nested = 0
  for (let k = from; k < text.length; k++) {
    const c = text[k]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) return -1; depth-- }
    else if (depth > 0) continue
    else if (c === ';' || c === ',') return -1
    else if (c === '?') {
      if (text[k + 1] === '?' || text[k - 1] === '?') continue
      if (text[k + 1] === '.' && !/\d/.test(text[k + 2] ?? '')) continue
      nested++
    } else if (c === ':') { if (nested === 0) return k; nested-- }
  }
  return -1
}

/** The condition text ending just before the `?` at `q`: back to an
 *  assignment, `=>`, `,`, `;`, an unbalanced opener or a statement
 *  boundary (a newline the line does not continue across). */
function ternaryCondition(text, q) {
  let depth = 0
  let k = q - 1
  for (; k >= 0; k--) {
    const c = text[k]
    if (c === ')' || c === ']' || c === '}') depth++
    else if (c === '(' || c === '[' || c === '{') { if (depth === 0) break; depth-- }
    else if (depth > 0) continue
    else if (c === ';' || c === ',') break
    else if (c === '=') {
      if (text[k + 1] === '>') break
      if (text[k + 1] === '=' || /[=!<>]/.test(text[k - 1] ?? '')) continue
      break
    } else if (c === '\n') {
      const nl = text.indexOf('\n', k + 1)
      const after = text.slice(k + 1, nl === -1 ? text.length : nl)
      const before = text.slice(text.lastIndexOf('\n', k - 1) + 1, k)
      if (!/^\s*[?:&|.=!<>+\-*/%]/.test(after) && !/[&|?:(,+\-*/<>!]\s*$/.test(before)) break
    }
  }
  return text.slice(k + 1, q).replace(/^\s*(?:return|case|yield|await|throw)\b/, '')
}

const CLOCK_RE_G = new RegExp(CLOCK_EXPR_SRC, 'g')

function findTernaryFallbacks(masked, lines) {
  const out = []
  CLOCK_RE_G.lastIndex = 0
  let m
  while ((m = CLOCK_RE_G.exec(masked)) !== null) {
    let b = m.index - 1
    while (b >= 0 && /\s/.test(masked[b])) b--
    const lead = masked[b]
    if (lead !== ':' && lead !== '?') continue
    let q, other
    if (lead === ':') {
      q = ternaryQuestionBefore(masked, b)
      if (q < 0) continue
      other = masked.slice(q + 1, b)
    } else {
      if (masked[b - 1] === '?') continue
      q = b
      const colon = ternaryColonAfter(masked, m.index + m[0].length)
      if (colon < 0) continue
      other = masked.slice(colon + 1, expressionBodyEnd(masked, colon + 1))
    }
    if (operandIsComparison(masked, m.index + m[0].length)) continue
    if (!branchReusesTested(ternaryCondition(masked, q), other)) continue
    const opLine = lineOf(masked, q)
    const clockLine = lineOf(masked, m.index)
    if (optOutApplies(lines, opLine) || optOutApplies(lines, clockLine)) continue
    out.push({ line: clockLine + 1, op: '?:', clockForm: m[0].replace(/\s+/g, ' '), text: lines[clockLine].trim() })
  }
  return out
}

// ---------------------------------------------------------------------------
// R3 — a clock-seeded LOCAL passed to a hook initializer (MovementPanel's
// pre-#1245 shape: `const today = new Date()…; useState(today)`)
// ---------------------------------------------------------------------------

// `const|let|var NAME [: Type] =` — a single simple identifier (destructuring
// is out of scope). The annotation may not contain `=`, so `=>` in a
// function type simply fails to match (a function-valued local reads
// nothing anyway — blankFunctionBodies empties its body).
const DECL_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=(?![=>])/g

// What may continue an expression onto the next line.
const CONTINUES_RE = /^\s*(?:[.?:+\-*/%&|^,]|\?\?)/

/** The initializer text starting at `start` (just past the `=`): up to a
 *  depth-0 `;`, `,` (next declarator) or unbalanced closer, or a depth-0
 *  newline that the next line does not continue. Runs on masked text. */
function extractInitializer(text, start) {
  let depth = 0
  let i = start
  for (; i < text.length; i++) {
    const c = text[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) break
      depth--
    } else if (depth === 0 && (c === ';' || c === ',')) break
    else if (depth === 0 && c === '\n') {
      const soFar = text.slice(start, i)
      if (!soFar.trim() || /(?:[=?:+\-*/%&|^,(]|\?\?|=>)\s*$/.test(soFar)) continue
      const nl = text.indexOf('\n', i + 1)
      const next = text.slice(i + 1, nl === -1 ? text.length : nl)
      if (CONTINUES_RE.test(next)) continue
      break
    }
  }
  return text.slice(start, i)
}

/** Top-level (depth-0) comma split of a call's argument text. */
function splitTopLevelArgs(argText) {
  let depth = 0, start = 0
  const args = []
  for (let i = 0; i < argText.length; i++) {
    const c = argText[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === ',' && depth === 0) { args.push({ text: argText.slice(start, i), offset: start }); start = i + 1 }
  }
  args.push({ text: argText.slice(start), offset: start })
  return args
}

const identRe = (name) => new RegExp(String.raw`(?<![.\w$])${name.replace(/\$/g, '\\$')}(?![\w$])`)

/** Index just past the `}` matching the `{` at `openIdx` (masked text, so no
 *  quote tracking needed), or `text.length` if it never closes. */
function skipBraces(text, openIdx) {
  let depth = 0
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) return i + 1
  }
  return text.length
}

/** End of an arrow's EXPRESSION body starting at `start`: a depth-0 `,` or
 *  `;`, a closer that leaves the enclosing group, or a newline the next line
 *  does not continue. */
function expressionBodyEnd(text, start) {
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) return i; depth-- }
    else if (depth === 0 && (c === ',' || c === ';')) return i
    else if (depth === 0 && c === '\n' && i > start && text.slice(start, i).trim()) {
      const nl = text.indexOf('\n', i + 1)
      if (!CONTINUES_RE.test(text.slice(i + 1, nl === -1 ? text.length : nl))) return i
    }
  }
  return text.length
}

/**
 * `text` with every nested function BODY (arrow block or expression body,
 * `function (…) { … }`) blanked to spaces — same length, newlines kept. A
 * clock read inside a callback is not evaluated when the initializer is —
 * `const id = setInterval(() => setNow(new Date()), 30_000)` reads nothing
 * at render, and without this it seeded `id`, which a DIFFERENT `id` in an
 * onChange handler of DARMobileCards.tsx then inherited through the
 * file-wide fixpoint. The cost: a clock read inside an IMMEDIATELY-invoked
 * callback (`rows.map((r) => r.at ?? Date.now())`) is invisible to R3.
 */
function blankFunctionBodies(text) {
  const chars = text.split('')
  const blank = (from, to) => {
    for (let i = from; i < to; i++) if (chars[i] !== '\n') chars[i] = ' '
  }
  const re = /=>|\bfunction\b[^{]*\{/g
  let m
  while ((m = re.exec(text)) !== null) {
    if (m[0] === '=>') {
      let b = m.index + 2
      while (b < text.length && /\s/.test(text[b]) && text[b] !== '\n') b++
      while (b < text.length && /\s/.test(text[b])) b++
      const end = text[b] === '{' ? skipBraces(text, b) : expressionBodyEnd(text, b)
      blank(b, end)
      re.lastIndex = Math.max(re.lastIndex, end)
    } else {
      const open = m.index + m[0].length - 1
      const end = skipBraces(text, open)
      blank(open + 1, end - 1)
      re.lastIndex = Math.max(re.lastIndex, end)
    }
  }
  return chars.join('')
}

/** True when `text` itself BINDS `name` — a declaration, a `for (const x
 *  of …)`, an arrow/function parameter (destructured included), a catch
 *  binding — so a reference to it inside `text` is that binding, not the
 *  file-level clock-seeded local of the same name. Coarse by design: one
 *  binding anywhere shadows the name for the whole argument. */
function bindsName(text, name) {
  const id = identRe(name)
  const n = name.replace(/\$/g, '\\$')
  if (new RegExp(String.raw`\b(?:const|let|var)\s+${n}(?![\w$])`).test(text)) return true
  if (new RegExp(String.raw`(?<![.\w$])${n}\s*=>`).test(text)) return true
  if (new RegExp(String.raw`\bcatch\s*\(\s*${n}\s*\)`).test(text)) return true
  for (const pm of text.matchAll(/\(([^()]*)\)\s*(?::[^=()]*)?=>|\bfunction\b[\w$\s]*\(([^()]*)\)/g)) {
    if (id.test(pm[1] ?? pm[2] ?? '')) return true
  }
  for (const pm of text.matchAll(/\b(?:const|let|var)\s*[{[]([^}\]]*)[}\]]/g)) {
    if (id.test(pm[1])) return true
  }
  return false
}

// Which arguments of each hook are evaluated (or called) during RENDER:
// useState/useRef's initial value (or lazy initializer); useReducer's initial
// arg and optional init function — NOT the reducer (it runs on dispatch);
// useMemo's factory — NOT the deps array.
const SEED_ARGS = { useState: [0], useRef: [0], useReducer: [1, 2], useMemo: [0] }

/**
 * R3: in a 'use client' file, every simple `const|let|var NAME = …` whose
 * initializer reads the clock — directly (the four R1 shapes, anywhere in
 * the initializer: `new Date().toISOString().split('T')[0]`) or through
 * another clock-seeded local (followed to a fixpoint) — and which is then
 * referenced in a render-time hook argument (see SEED_ARGS), typed or not.
 * One finding per (local, hook call); `line` is the declaration, `hookLine`
 * the hook call. Opt-out on either line (or the comment line above) applies.
 *
 * Grep-grade, like the rest of this file: names are matched file-wide, not
 * by scope, so a handler-local `now` and a render-level `now` in two
 * different functions of the same file are the same name here. Function
 * bodies inside an initializer are ignored (see blankFunctionBodies — which
 * also makes a function-valued local, `const f = () => Date.now()`, read
 * nothing, since defining it reads nothing), and a name
 * the hook argument binds itself (`rows.map((g) => g.id)`) is not the
 * seeded local.
 */
export function findR3Violations(text) {
  const lines = text.split('\n')
  if (!isClientFile(lines)) return []
  const masked = maskStrings(maskComments(text))

  const decls = []
  DECL_RE.lastIndex = 0
  let m
  while ((m = DECL_RE.exec(masked)) !== null) {
    const init = extractInitializer(masked, m.index + m[0].length)
    decls.push({ name: m[1], init: blankFunctionBodies(init), lineIdx: lineOf(masked, m.index) })
  }

  const clockRe = new RegExp(CLOCK_EXPR_SRC)
  const seeded = new Map() // name -> decl
  let grew = true
  while (grew) {
    grew = false
    for (const d of decls) {
      if (seeded.has(d.name)) continue
      if (clockRe.test(d.init) || [...seeded.keys()].some((n) => identRe(n).test(d.init))) {
        seeded.set(d.name, d)
        grew = true
      }
    }
  }
  if (!seeded.size) return []

  const out = []
  HOOK_RE.lastIndex = 0
  while ((m = HOOK_RE.exec(masked)) !== null) {
    const hook = m[1]
    const openIdx = m.index + m[0].length - 1
    const argText = extractBalancedParens(masked, openIdx)
    if (argText == null) continue
    const args = splitTopLevelArgs(argText)
    const seedText = SEED_ARGS[hook].map((i) => args[i]?.text ?? '').join('\n')
    const hookLineIdx = lineOf(masked, m.index)
    for (const [name, d] of seeded) {
      if (!identRe(name).test(seedText) || bindsName(seedText, name)) continue
      if (optOutApplies(lines, d.lineIdx) || optOutApplies(lines, hookLineIdx)) continue
      out.push({
        line: d.lineIdx + 1,
        name,
        hook,
        hookLine: hookLineIdx + 1,
        text: lines[d.lineIdx].trim(),
      })
    }
  }
  return out
}
