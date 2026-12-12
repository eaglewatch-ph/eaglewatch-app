// Matchers for the UTC-"today" guard (`npm run lint:utc-today`,
// scripts/check-utc-today.mjs). Unit tests: scripts/__tests__/utc-today-matchers.test.ts.
//
// WHY. `new Date().toISOString().slice(0, 10)` is the UTC calendar date. From
// 00:00 to 08:00 PHT that is YESTERDAY in Manila, so redirects to "today's
// DAR", the current payroll-period pick, trend windows and export filenames
// were all a day behind for 8 hours of every day (55 sites swept to zero in
// PR fix/utc-today-sweep). Use todayPHT() / addDaysPHT(todayPHT(), n)
// (lib/datetime/pht.ts) on the server or in a click handler, and useToday()
// (lib/datetime/today-context.tsx) in client render.
//
// Everywhere below, `Date.now()` also means `getRequestNow()` — the per-render
// server clock (lib/datetime/request-now.ts) every server page/layout reads
// through since lint:request-now; a Date built from it is still UTC.
//
// RULES (one finding per line, first rule that matches wins):
//   U1 — zero-arg `new Date()` / `new Date(Date.now())` → toISOString/toJSON →
//        a date slice (`slice(0,10)`, `substring(0,10)`, `substr(0,10)`,
//        `split('T')[0]`).
//   U2 — `new Date(Date.now() ± X)` → a date slice, where the arithmetic X does
//        not BEGIN with the +8h PHT term. `Date.now() + 8*3600*1000` (and
//        `+ 8*3600*1000 - 864e5`, PHT-yesterday) is the correct hand-rolled
//        idiom and is exempt; `Date.now() - 30*864e5` is UTC 30 days ago.
//   U3 — `const|let|var v = new Date()` (or `new Date(Date.now())`) and, anywhere
//        in the same file, `v.toISOString()` → a date slice. Mutations between
//        (`v.setDate(v.getDate() - 7)`) are still UTC. COPIES are followed to a
//        fixpoint: `const d = new Date(v)` / `new Date(v.getTime())` taints `d`
//        too — lib/guard-requests/decision-support.ts copied `today` into a
//        per-cutoff `d` and escaped the first version of this rule.
//   U4 — a CALENDAR PIECE read off a now-Date (direct, or a U3-tainted local):
//        `get[UTC]FullYear|Month|Date|Day|Hours()`. On a server the host zone
//        is UTC, so `new Date().getFullYear()` is last year from 00:00 to 08:00
//        PHT on 1 January (blotter case numbers), `now.getDate() >= 16` picks
//        the wrong half-month, and an age turns over 8 hours late. Exempt:
//        SELF-ARITHMETIC `v.setDate(v.getDate() - n)` (and Month/FullYear/Hours)
//        — that shifts an INSTANT; if the result is then sliced to a date, U3
//        flags the slice. Use todayPHT() and read the pieces off the string
//        (`Number(todayPHT().slice(0, 4))`, ageOnDate(birth, todayPHT())).
//        A SHIFTED now-Date (`new Date(Date.now() ± X).getXxx()`) is flagged too,
//        unless X BEGINS with the +8h term AND the getter is `getUTC*` — the
//        correct PHT idiom. `+8h` then a host-zone `getHours()` is right only on
//        a UTC host, so it is flagged.
//
// A chain broken across lines (`new Date()\n  .toISOString()\n  .slice(0, 10)`,
// `new Date()\n  .getFullYear()`) is joined into ONE logical line first (see
// logicalLines): a physical line starting with `.`/`?.` continues the one
// above, and so does the rest of a call left open on the head of such a chain
// (`.slice(\n 0,\n 10\n)`), or on `new Date(\n  Date.now() - 30 * 864e5,\n)` — any
// unclosed `new Date(` / chain call keeps joining whatever its arguments hold. A
// trailing `// comment` (quote-aware) and full-line `//` / `/* */` comment lines
// between the pieces are skipped. The finding is reported on the chain's FIRST
// line and an opt-out on ANY line of the chain (or the comment line above its
// head) applies.
// KNOWN LIMIT: a unit is capped at MAX_UNIT_LINES (8) physical lines — it bounds the
// cost of a runaway open paren — so a chain or wrapped argument longer than that
// is only partly joined and can be missed.
//
// WHAT THIS GUARD CANNOT SEE:
//   • a now-Date passed through a function or stored on an object before the
//     slice (`fmt(new Date())` where fmt slices);
//   • a Date parameter (`function f(now: Date) { now.getDate() }`) or a plain
//     alias (`const copy = now`) — only `new Date(...)` initialisers are tracked.
//   U3 is FILE-scoped, not scope-aware: a same-named local initialised from a
//   stored value in another function would false-positive — opt out with a
//   reason if that ever happens.
//
// NAMED GROUPS ONLY. A numbered backreference inside SLICE (`\1` for the quote
// of `split('T')`) silently renumbers when a rule adds its own capture group
// in front of it — that shipped in an early draft and made every U2 `split`
// spelling invisible (Codex plan review F12).
//
// Opt-out: `// utc-today-ok: <reason>` on the violating line, or on a
// comment line directly above it. The reason is REQUIRED and must be on the
// marker's own line (horizontal whitespace only — a bare `\s` would let the
// next line supply it, the #1081 shape).

export const OK_RE = /\/\/[^\S\n]*utc-today-ok:[^\S\n]*\S/

const SLICE =
  String.raw`\.(?:toISOString|toJSON)\(\)\s*\.\s*(?:` +
  String.raw`slice\(\s*0\s*,\s*10\s*,?\s*\)` +
  String.raw`|substring\(\s*0\s*,\s*10\s*,?\s*\)` +
  String.raw`|substr\(\s*0\s*,\s*10\s*,?\s*\)` +
  String.raw`|split\(\s*(?<q>['"\x60])T\k<q>\s*\)\s*\[\s*0\s*\])`

// `getRequestNow()` (lib/datetime/request-now.ts) is Date.now() memoized per server
// render — every server page reads the clock through it (lint:request-now).
const NOW_CALL = String.raw`(?:Date\.now|getRequestNow)\(\)`
const NOW_DATE = String.raw`new Date\(\s*(?:` + NOW_CALL + String.raw`\s*,?\s*)?\)`
const PIECE = String.raw`\.get(?:UTC)?(?:FullYear|Month|Date|Day|Hours)\(\)`
const U4_DIRECT_RE = new RegExp(NOW_DATE + PIECE)
const U4_SHIFTED_RE = new RegExp(
  String.raw`new Date\(\s*` + NOW_CALL + String.raw`\s*(?<arith>[-+](?:[^()]|\([^()]*\))*)\)\.get(?<utc>UTC)?(?:FullYear|Month|Date|Day|Hours)\(\)`,
  'g',
)
/** A shifted now-Date calendar read that is not `+8h…` followed by getUTC*. */
function hasBadShiftedRead(text) {
  for (const m of text.matchAll(U4_SHIFTED_RE)) {
    if (!(m.groups.utc && PHT_ARITH_RE.test(m.groups.arith.trim()))) return true
  }
  return false
}
// `v.setDate(v.getDate()` — the getter only feeds an instant shift of v itself.
const SELF_ARITH_RE = /(?<![\w$.])(?<v>[A-Za-z_$][\w$]*)\.set(?<p>(?:UTC)?(?:FullYear|Month|Date|Hours))\(\s*\k<v>\.get\k<p>\(\)/g
const U1_RE = new RegExp(NOW_DATE + SLICE)
// Arithmetic may hold one level of parentheses: `Date.now() - (days * 864e5)`.
const U2_RE = new RegExp(String.raw`new Date\(\s*` + NOW_CALL + String.raw`\s*(?<arith>[-+](?:[^()]|\([^()]*\))*)\)` + SLICE)
// Tested against the ARITHMETIC ONLY, never the whole line (a `// PHT_OFFSET`
// comment must not exempt), and only when it STARTS with the +8h term.
const PHT_ARITH_RE = /^\+\s*(?:8\s*\*\s*(?:3600|60\s*\*\s*60)\s*\*\s*1000|PHT_OFFSET(?:_MS)?)\b/
// Every `const|let|var x = new Date(ARG)` where ARG is empty, `Date.now()`, or
// an identifier (optionally `.getTime()`); the identifier case is a COPY.
const U3_DECL_RE = new RegExp(
  String.raw`\b(?:const|let|var)\s+(?<name>[A-Za-z_$][\w$]*)\s*=\s*new Date\(\s*` +
    String.raw`(?:(?<now>` + NOW_CALL + String.raw`)|(?<src>[A-Za-z_$][\w$]*)(?:\.getTime\(\))?)?\s*\)`,
  'g',
)

/** Names bound to a now-Date, directly or through any chain of copies. */
function nowDateLocals(src) {
  const decls = [...src.matchAll(U3_DECL_RE)].map((m) => m.groups)
  const tainted = new Set(decls.filter((g) => !g.src).map((g) => g.name))
  for (let grew = true; grew; ) {
    grew = false
    for (const g of decls) {
      if (g.src && tainted.has(g.src) && !tainted.has(g.name)) {
        tainted.add(g.name)
        grew = true
      }
    }
  }
  return tainted
}

function isCommentLine(text) {
  const s = text.trim()
  return s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')
}

function optedOut(lines, i) {
  if (OK_RE.test(lines[i])) return true
  const prev = lines[i - 1]
  return prev != null && isCommentLine(prev) && OK_RE.test(prev)
}

// A physical line that continues the expression above it: a member access
// (`.slice(`, `?.at`), not a spread (`...`) or a number (`.5`).
const CONTINUATION_RE = /^\s*\??\.(?![.\d])/
// An unclosed call that keeps a logical line going: `new Date(` or a chain call
// (`.toISOString(`, `.slice(`, `.getDate(` …) whose arguments wrap lines.
const OPEN_CALL_BEFORE_RE = /(?:\bnew Date|\.(?:toISOString|toJSON|slice|substring|substr|split|get(?:UTC)?\w+))\s*$/
const MAX_UNIT_LINES = 8
// A comment-only line that may sit between two pieces of one chain. Deliberately
// NOT a bare `*` line (that is arithmetic inside a wrapped argument).
const GAP_COMMENT_RE = /^\s*(?:\/\/|\/\*.*\*\/\s*$)/

/** Index of the `//` that starts a trailing comment (not one inside a quoted
 *  string / template on the line), or -1. */
function trailingCommentStart(text) {
  let q = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) {
      if (c === '\\') i++
      else if (c === q) q = null
    } else if (c === "'" || c === '"' || c === '`') q = c
    else if (c === '/' && text[i + 1] === '/') return i
  }
  return -1
}

/** Drop a trailing `// comment` so it cannot sit between two joined pieces. */
function stripTrailingComment(text) {
  const at = trailingCommentStart(text)
  return at < 0 ? text : text.slice(0, at).trimEnd()
}

/** True when `text` ends inside an unclosed `new Date(` / chain call (any
 *  enclosing paren qualifies, so an argument that itself holds calls is fine). */
function endsInsideOpenDateCall(text) {
  const stack = []
  let q = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) {
      if (c === '\\') i++
      else if (c === q) q = null
    } else if (c === "'" || c === '"' || c === '`') q = c
    else if (c === '(') stack.push(i)
    else if (c === ')') stack.pop()
  }
  return stack.some((at) => OPEN_CALL_BEFORE_RE.test(text.slice(0, at)))
}

/**
 * Group physical lines into logical lines. A line that starts with a member
 * access continues the line above; and while the accumulated text ends inside
 * an open `new Date(` / `.slice(` / … call, the following lines belong to it.
 * Comment-only lines in between are skipped. Everything else is its own unit,
 * so unrelated statements are never glued.
 *
 * @returns {{ start: number, end: number, text: string }[]} 0-based, inclusive
 */
function logicalLines(lines) {
  const units = []
  let i = 0
  while (i < lines.length) {
    const start = i
    let text = lines[i]
    i++
    if (!isCommentLine(text)) {
      for (;;) {
        let j = i
        while (j < lines.length && GAP_COMMENT_RE.test(lines[j])) j++
        if (j >= lines.length || j - start >= MAX_UNIT_LINES) break
        const next = lines[j]
        const cur = stripTrailingComment(text)
        if (CONTINUATION_RE.test(next)) text = cur + next.trim()
        else if (endsInsideOpenDateCall(cur)) text = cur + ' ' + next.trim()
        else break
        i = j + 1
      }
    }
    units.push({ start, end: i - 1, text })
  }
  return units
}

function escapeRe(s) {
  return s.replace(/[$]/g, '\\$&')
}

/**
 * @param {string} src
 * @returns {{ line: number, rule: 'U1'|'U2'|'U3'|'U4', text: string }[]} 1-based lines
 */
export function findUtcTodayViolations(src) {
  const lines = src.split('\n')
  const out = []
  const u3Names = nowDateLocals(src)
  const u3Res = [...u3Names].map((name) => new RegExp(String.raw`(?<![\w$.])` + escapeRe(name) + SLICE))
  const u4Res = [U4_DIRECT_RE, ...[...u3Names].map((name) => new RegExp(String.raw`(?<![\w$.])` + escapeRe(name) + PIECE))]
  for (const { start, end, text } of logicalLines(lines)) {
    if (isCommentLine(text)) continue
    let optOut = optedOut(lines, start)
    for (let k = start + 1; k <= end; k++) optOut ||= OK_RE.test(lines[k])
    if (optOut) continue
    let rule = null
    if (U1_RE.test(text)) {
      rule = 'U1'
    } else {
      const m = text.match(U2_RE)
      if (m && !PHT_ARITH_RE.test(m.groups.arith.trim())) rule = 'U2'
      else if (!m && u3Res.some((re) => re.test(text))) rule = 'U3'
      else if (!m) {
        const rest = text.replace(SELF_ARITH_RE, '')
        if (u4Res.some((re) => re.test(rest)) || hasBadShiftedRead(text)) rule = 'U4'
      }
    }
    if (rule) out.push({ line: start + 1, rule, text: lines[start].trim() })
  }
  return out
}
