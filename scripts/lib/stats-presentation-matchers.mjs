// Matchers and pure analysis for the presentation-contract guard
// (`scripts/check-stats-presentation.mjs` / `npm run lint:presentation`).
//
// Three shapes, each of which shipped on the statistics dashboards and each of
// which a reviewer found only by reading the file. All three are things the
// type checker and the test suite are structurally unable to see: they are
// about what the ACCESSIBILITY TREE says, and about a constant being copied
// rather than imported.
//
// ── ARM 1: `role="img"` with an interactive descendant ───────────────────────
// `role="img"` tells assistive technology "this subtree is one picture". The
// subtree is then presented as a single atomic node, so every <button>, <a> and
// onClick inside it loses its name AND its role — the controls stop existing
// for a screen-reader user while remaining perfectly visible and clickable for
// everyone else. Eight containers shipped this way across components/stats,
// components/ci-stats and components/uir-stats (2026-09-14 design review).
//
// The CORRECT shape is components/stats/QualityGauges.tsx: `role="img"` sits on
// a LEAF <svg> that contains only circles and text, and the <button> is that
// svg's PARENT. components/ci-stats/LagCard.tsx documents the other legal
// resolution — drop the role entirely and let each control carry its own name.
//
// ── ARM 2: a serialized view/state key rendered into sr-only text ────────────
// `serializeCiView(view)` produces `types|type=Theft|risk=red`. It is a state
// key for the e2e suite and the URL, not a sentence. Rendered inside an
// `sr-only` element it is read aloud, verbatim, at the end of every drill.
// Keep it as a `data-` attribute: same selector, no accessibility-tree noise.
//
// ── ARM 3: a literal copy of BAND_RANGE ─────────────────────────────────────
// `lib/ci-stats/format.ts` owns BAND_RANGE. A byte-identical private copy lived
// in lib/ci-stats/view.ts, so the criticality bands could be edited in one
// place and silently disagree in the other.
//
// It has two halves, because the first one alone was not enough. 3a keys on the
// NAME (`BAND_RANGE = …`); 3b keys on the VALUES, so a copy under any other
// identifier is still a copy. 3a shipped on 2026-09-14 listing "a BAND_RANGE
// copy renamed" as a known blind spot, and a renamed copy was live in
// components/ci-stats/CiDetailPanel.tsx at that very moment — `const rng:
// Record<CritBand, [number, number]> = { minor: [1, 3], … }` — so the guard
// printed "BAND_RANGE has one owner" over the one instance of the class it was
// built to catch. A documented blind spot is still a blind spot.
//
// 3b does NOT hardcode the boundaries: `parseBandRange` reads them out of the
// owner module and the caller passes them in, so the guard cannot itself become
// the second copy. Parsing is REQUIRED — a caller that omits the pairs gets a
// throw, not a silent skip, for the same reason arm 1 reports an unparseable
// element rather than passing it.
//
// ── ARM 4: a nullable interpolated bare into an aria-label ───────────────────
// `${r.name}` where the same file writes `r.name ?? 'SA'` for the eye. Template
// interpolation stringifies null as "null", so the label reads "null 4" while
// the screen reads "SA —". React drops a null ATTRIBUTE value outright, which
// is why only interpolation is checked.
//
// The evidence is the file's own: a chain is reported only when that same chain
// is given a `??` / `||` fallback somewhere in the file, so the source has
// already admitted the value can be absent. MEMBER CHAINS ONLY (`a.b`), never a
// bare identifier — a local's nullability is settled at its definition (`const
// n = … ?? 0`), and one-letter locals matched four unrelated fallbacks when
// this was probed across the tree before it was trusted: 7 hits with bare
// identifiers, 4 of them false; 3 hits with member chains, 0 of them false.
// All three were real and all three were nullable by TYPE —
// CalibrationRow.agency_med, crit_by_period.median, profiles.email. Two were on
// the dashboard the 2026-09-14 review had just read by hand.
//
// ── ARM 5: a rounded display value used in a threshold comparison ───────────
// A payload field the RPC ROUNDS, used as an operand of a comparison. The
// dashboard then disagrees with itself, because the tile beside it is counted
// in SQL from the exact value. Two live instances shipped before this arm
// existed; the full argument, the derivation and the measurement are in the
// arm's own header further down.
//
// GRE P-GRADE, LIKE ITS SIBLINGS — it reads text, not an AST. Every exemption
// below is a place it can fail OPEN, which is why the test file is dominated by
// negatives. See `scripts/__tests__/stats-presentation-matchers.test.ts`, whose
// rows are run three ways (CONTROL / HIDDEN / TRAILING) per the discipline in
// the eaglewatch-static-guards skill.

// Arm 5 reads migration SQL, so it borrows the dollar-quote-aware stripper the
// view-invoker guard already hardened through three bugs of one shape rather
// than growing a fourth private copy of it.
import { stripSqlComments } from './view-invoker-matchers.mjs'

/** Tokens that make a subtree interactive. `role="button"` is here because an
 *  element carrying it is announced as a control, which is the same collision.
 *  Component names are NOT listed: a `<BarList onClick=…>` is caught by the
 *  `onClick` token, and a component whose interactivity is entirely internal is
 *  a documented blind spot (see BLIND_SPOTS at the bottom of this file). */
const INTERACTIVE = [
  { re: /<button[\s/>]/, what: '<button>' },
  { re: /<a\s/, what: '<a>' },
  { re: /<Link[\s/>]/, what: '<Link>' },
  { re: /<select[\s/>]/, what: '<select>' },
  { re: /<input[\s/>]/, what: '<input>' },
  { re: /<textarea[\s/>]/, what: '<textarea>' },
  { re: /\bonClick=/, what: 'onClick' },
  { re: /\btabIndex=/, what: 'tabIndex' },
  { re: /role="button"/, what: 'role="button"' },
]

/**
 * Walk forward from `start` (the index of a tag's opening `<`) to the `>` that
 * ends that opening tag, honouring JSX attribute syntax: a `>` inside a string
 * or inside a `{…}` expression does NOT end the tag. Returns the index of the
 * closing `>` and whether the tag is self-closing.
 *
 * This is the part a line-oriented regex cannot do. `aria-label={rows.map((r) =>
 * `${r.n}`).join(', ')}` contains three `>`-ish sequences and two nested quote
 * styles before the tag actually ends, and every real offender in this repo is
 * written exactly that way.
 */
export function endOfOpeningTag(src, start) {
  // A STACK, not a depth counter and a single `quote` flag. The first version of
  // this function used the latter and could not read a single real offender:
  // `${…}` inside a template literal pushed brace depth, but the matching `}`
  // arrived while the scanner was still in string mode, so the `}` handler never
  // ran and the depth never came back down. Every `role="img"` in the repo —
  // including QualityGauges, the file this guard holds up as CORRECT — reported
  // `unparseable-tag`. It only surfaced because the pre-fix positive control was
  // run and its output actually read. Contexts nest arbitrarily here
  // (`aria-label={rows.map((r) => `${r.n} ${fmt(r.x)}`).join(', ')}`), so the
  // scanner has to nest too.
  const stack = []
  for (let i = start + 1; i < src.length; i++) {
    const c = src[i]
    const top = stack[stack.length - 1]
    if (top === "'" || top === '"') {
      if (c === '\\') { i++; continue }
      if (c === top) stack.pop()
      continue
    }
    if (top === '`') {
      if (c === '\\') { i++; continue }
      if (c === '$' && src[i + 1] === '{') { stack.push('{'); i++; continue }
      if (c === '`') stack.pop()
      continue
    }
    // Ordinary code context: the tag's attribute list, or a `{…}` expression.
    if (c === "'" || c === '"' || c === '`') { stack.push(c); continue }
    if (c === '{') { stack.push('{'); continue }
    if (c === '}') { if (top === '{') stack.pop(); continue }
    if (stack.length) continue
    if (c === '>') return { end: i, selfClosing: src[i - 1] === '/' }
  }
  return null
}

/** The tag name an opening `<` introduces, e.g. `div`, `svg`, `Link`. */
export function tagNameAt(src, start) {
  const m = /^<([A-Za-z][\w.]*)/.exec(src.slice(start, start + 64))
  return m ? m[1] : null
}

/**
 * Index just past the closing `</Tag>` that matches the opening tag at `start`,
 * counting nested `<Tag` opens. Returns null when the tag never closes (a parse
 * we do not understand) — the caller reports that rather than skipping it,
 * because "I could not read this" must never look like "this is fine".
 */
export function endOfElement(src, start, tag, openEnd) {
  const open = new RegExp(`<${tag}[\\s/>]`, 'g')
  const close = new RegExp(`</${tag}\\s*>`, 'g')
  let depth = 1
  let i = openEnd + 1
  while (i < src.length) {
    open.lastIndex = i
    close.lastIndex = i
    const o = open.exec(src)
    const c = close.exec(src)
    if (!c) return null
    if (o && o.index < c.index) {
      // A nested self-closing `<Tag … />` does not add depth.
      const nested = endOfOpeningTag(src, o.index)
      if (nested && !nested.selfClosing) depth++
      i = nested ? nested.end + 1 : o.index + 1
      continue
    }
    depth--
    if (depth === 0) return c.index
    i = c.index + 1
  }
  return null
}

/** Blank out `//` line comments and `/* *​/` block comments so a commented-out
 *  example cannot be reported, and — the direction that matters more — so a
 *  comment that merely MENTIONS `role="img"` is not read as one. Every one of
 *  the eight files fixed on 2026-09-14 now carries exactly such a comment, so
 *  without this the guard would report all eight as still broken for ever
 *  (the false-RED half of the family — see the skill's `localClassConsts` note). */
export function stripComments(src) {
  let out = ''
  let i = 0
  let quote = null
  while (i < src.length) {
    const c = src[i]
    if (quote) {
      out += c
      if (c === '\\') { out += src[i + 1] ?? ''; i += 2; continue }
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; out += c; i++; continue }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') { out += ' '; i++ }
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      const stop = end === -1 ? src.length : end + 2
      for (; i < stop; i++) out += src[i] === '\n' ? '\n' : ' '
      continue
    }
    out += c
    i++
  }
  return out
}

const lineOf = (src, idx) => src.slice(0, idx).split('\n').length

/** `// presentation-ok: <reason>` on the line or the line above. The reason is
 *  REQUIRED, and making it genuinely required took both of the guard family's
 *  known escapes:
 *    • `[^\S\n]` rather than `\s`, so the search for the reason cannot run off
 *      the end of the line and be satisfied by the NEXT comment's own `//`
 *      (#1081, which made the reason optional in three sibling guards at once);
 *    • `(?!\*\/|\})`, because a bare `{​/* presentation-ok: *​/}` otherwise has
 *      its "reason" supplied by the block-comment terminator itself (#1041).
 *      The unit test for this failed on the first run — it is not hypothetical. */
const OPT_OUT = /(?:\/\/|\/\*)[^\S\n]*presentation-ok:[^\S\n]*(?!\*\/|\})\S/

export function hasOptOut(rawLines, lineNo) {
  for (const l of [rawLines[lineNo - 1], rawLines[lineNo - 2]]) {
    if (l && OPT_OUT.test(l)) return true
  }
  return false
}

/**
 * ARM 1. Every `role="img"` whose element subtree contains an interactive
 * descendant, plus every one whose subtree could not be parsed.
 */
export function roleImgFindings(src) {
  const scrubbed = stripComments(src)
  const rawLines = src.split('\n')
  const out = []
  const re = /role="img"/g
  let m
  while ((m = re.exec(scrubbed))) {
    // Back up to the `<` that opens the tag carrying this attribute.
    const open = scrubbed.lastIndexOf('<', m.index)
    if (open === -1) continue
    const tag = tagNameAt(scrubbed, open)
    if (!tag) continue
    const line = lineOf(scrubbed, m.index)
    if (hasOptOut(rawLines, line)) continue

    const opening = endOfOpeningTag(scrubbed, open)
    if (!opening) { out.push({ line, tag, kind: 'unparseable-tag' }); continue }

    // An attribute on the opening tag itself: `<div role="img" onClick=…>`.
    const attrs = scrubbed.slice(open, opening.end)
    const selfHit = INTERACTIVE.find((t) => t.what === 'onClick' && t.re.test(attrs))
    if (selfHit) { out.push({ line, tag, kind: 'interactive-self', what: selfHit.what }); continue }

    // A leaf (`<svg … />`) is the correct shape — nothing can be inside it.
    if (opening.selfClosing) continue

    const close = endOfElement(scrubbed, open, tag, opening.end)
    if (close === null) { out.push({ line, tag, kind: 'unparseable-element' }); continue }

    const inner = scrubbed.slice(opening.end + 1, close)
    const hit = INTERACTIVE.find((t) => t.re.test(inner))
    if (hit) out.push({ line, tag, kind: 'interactive-descendant', what: hit.what })
  }
  return out
}

/** ARM 2. A serialized view/state key rendered inside an `sr-only` element. */
export function srOnlyStateFindings(src) {
  const scrubbed = stripComments(src)
  const rawLines = src.split('\n')
  const out = []
  const re = /className="[^"]*\bsr-only\b[^"]*"/g
  let m
  while ((m = re.exec(scrubbed))) {
    const open = scrubbed.lastIndexOf('<', m.index)
    if (open === -1) continue
    const tag = tagNameAt(scrubbed, open)
    if (!tag) continue
    const opening = endOfOpeningTag(scrubbed, open)
    if (!opening || opening.selfClosing) continue
    const close = endOfElement(scrubbed, open, tag, opening.end)
    if (close === null) continue
    const inner = scrubbed.slice(opening.end + 1, close)
    const hit = /\bserialize(?:Ci)?View\s*\(/.exec(inner)
    if (!hit) continue
    const line = lineOf(scrubbed, opening.end + 1 + hit.index)
    if (hasOptOut(rawLines, line)) continue
    out.push({ line, kind: 'state-key-in-sr-only' })
  }
  return out
}

/** A member chain and nothing else — `a.b`, `a.b.c`. Anything carrying a call, an
 *  index, an operator or a `??` of its own is already handling itself. */
const MEMBER_CHAIN = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/

/** Each `aria-label={ … }` expression, brace-balanced and quote-aware — the value
 *  is routinely a `.map(…).join(…)`, not a bare template literal. */
function ariaLabelExpressions(scrubbed) {
  const out = []
  const re = /aria-label=\{/g
  let m
  while ((m = re.exec(scrubbed))) {
    let i = m.index + m[0].length, depth = 1, quote = null
    const start = i
    while (i < scrubbed.length && depth > 0) {
      const c = scrubbed[i]
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; i++; continue }
      if (c === "'" || c === '"' || c === '`') { quote = c; i++; continue }
      if (c === '{') depth++
      else if (c === '}') depth--
      i++
    }
    // An unbalanced expression is REPORTED, not skipped — the same rule arm 1
    // applies to an element whose end it cannot find. Something unreadable must
    // never read as something clean.
    out.push(depth === 0 ? { start, text: scrubbed.slice(start, i - 1) } : { start, text: null })
  }
  return out
}

/** The interpolation holes of every template literal inside one expression. */
function templateHoles(expr) {
  const out = []
  let i = 0
  while (i < expr.length) {
    if (expr[i] !== '`') { i++; continue }
    let j = i + 1
    while (j < expr.length && expr[j] !== '`') {
      if (expr[j] === '\\') { j += 2; continue }
      if (expr[j] === '$' && expr[j + 1] === '{') {
        let k = j + 2, depth = 1
        while (k < expr.length && depth > 0) { if (expr[k] === '{') depth++; else if (expr[k] === '}') depth--; k++ }
        out.push({ at: j, code: expr.slice(j + 2, k - 1).trim() })
        j = k
        continue
      }
      j++
    }
    i = j + 1
  }
  return out
}

/** ARM 4. A chain the file itself treats as nullable, interpolated bare into an aria-label. */
export function nullInAriaLabelFindings(src) {
  const scrubbed = stripComments(src)
  const rawLines = src.split('\n')
  const out = []
  for (const e of ariaLabelExpressions(scrubbed)) {
    if (e.text === null) {
      const line = lineOf(scrubbed, e.start)
      if (!hasOptOut(rawLines, line)) out.push({ line, kind: 'unparseable-aria-label' })
      continue
    }
    for (const hole of templateHoles(e.text)) {
      if (!MEMBER_CHAIN.test(hole.code)) continue
      const escaped = hole.code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (!new RegExp('\\b' + escaped + '\\s*(?:\\?\\?|\\|\\|)\\s*').test(scrubbed)) continue
      const at = lineOf(scrubbed, e.start + hole.at)
      if (hasOptOut(rawLines, at)) continue
      out.push({ line: at, kind: 'nullable-in-aria-label', what: hole.code })
    }
  }
  return out
}

/** The module that OWNS BAND_RANGE. Its own declaration is the point, not a copy. */
export const BAND_RANGE_OWNER = 'lib/ci-stats/format.ts'

/**
 * The band boundaries, read OUT of the owner module rather than restated here.
 * Returns `[[name, lo, hi], …]`. Throws when the declaration cannot be read:
 * a guard that quietly loses its reference values is a guard that reports every
 * file clean, which is the failure mode this whole family is written against.
 *
 * @param {string} ownerSrc
 * @returns {[string, number, number][]}
 */
export function parseBandRange(ownerSrc) {
  const decl = /\bBAND_RANGE\b\s*(?::[^=]*)?=\s*\{([^{}]*)\}/.exec(stripComments(ownerSrc))
  if (!decl) throw new Error(`parseBandRange: no BAND_RANGE object literal in ${BAND_RANGE_OWNER}`)
  const pairs = []
  const entry = /([A-Za-z_$][\w$]*)\s*:\s*\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/g
  let m
  while ((m = entry.exec(decl[1]))) pairs.push([m[1], Number(m[2]), Number(m[3])])
  if (pairs.length < 2) throw new Error(`parseBandRange: read ${pairs.length} band(s) from ${BAND_RANGE_OWNER}; expected the full set`)
  return pairs
}

/** How many of the owner's `name: [lo, hi]` entries one object literal restates. */
function bandEntriesIn(body, pairs) {
  return pairs.filter(([name, lo, hi]) =>
    new RegExp(`\\b${name}\\s*:\\s*\\[\\s*${lo}\\s*,\\s*${hi}\\s*\\]`).test(body)).length
}

/**
 * ARM 3. A re-declaration of BAND_RANGE outside the module that owns it —
 * 3a by name, 3b by value. `pairs` comes from `parseBandRange(ownerSrc)`.
 *
 * 3b flags an object literal that restates MOST of the owner's entries rather
 * than all of them, because a partial copy is the same hazard: it still has to
 * be found and edited when a boundary moves. The threshold is the whole set
 * minus one, so a two-band literal that happens to share a name and a range
 * with the owner is not enough on its own.
 *
 * @param {string} src
 * @param {string} [path]
 * @param {[string, number, number][] | null} [pairs]
 */
export function bandRangeFindings(src, path = '', pairs = null) {
  if (path.endsWith(BAND_RANGE_OWNER)) return []
  if (!Array.isArray(pairs)) throw new Error('bandRangeFindings: pass the pairs from parseBandRange(ownerSrc) — arm 3b cannot run without them')
  const scrubbed = stripComments(src)
  const rawLines = src.split('\n')
  const out = []
  const seen = new Set()
  const push = (line, kind) => {
    if (seen.has(line) || hasOptOut(rawLines, line)) return
    seen.add(line)
    out.push({ line, kind })
  }

  // 3a — by name.
  const byName = /\bBAND_RANGE\b\s*(?::[^=]*)?=/g
  let m
  while ((m = byName.exec(scrubbed))) push(lineOf(scrubbed, m.index), 'band-range-copy')

  // 3b — by value. Innermost `{ … }` literals only: a band map has no nested
  // braces, and scanning the innermost ones keeps an enclosing function body
  // from being reported at its own opening line.
  const threshold = Math.max(2, pairs.length - 1)
  const inner = /\{[^{}]*\}/g
  while ((m = inner.exec(scrubbed))) {
    if (bandEntriesIn(m[0], pairs) < threshold) continue
    push(lineOf(scrubbed, m.index), 'band-range-values-copy')
  }
  return out
}

// ── ARM 5: a ROUNDED display value used in a threshold comparison ────────────
// The fifth contract the 2026-09-14 design review asked for, and the only one
// of its suggestions that had already SHIPPED TWICE by the time it was written.
//
// `ci_stats_now` / `ci_stats` round several numbers on their way out —
// `'age_days', round(o.age_d)`, `'days_since', round(…)`, `'days',
// round(…, 1)`. Those are DISPLAY values: the payload is what a cell renders,
// not what a rule decides on. Re-deriving a threshold from one silently moves
// the boundary by up to half a unit, in the direction that makes the dashboard
// DISAGREE WITH ITSELF, because the tile beside it is counted in SQL from the
// exact value.
//
//   • Codex review 2026-09-11, finding 9: `lib/critical-incidents/ops-digest.ts`
//     filtered `c.age_days > target`. A 14.25-day case rounds to 14, `14 > 14`
//     is false, and the 07:00 digest said "nothing outstanding" about a case the
//     "past target" tile was counting. Fixed by adding a SQL-computed
//     `past_target` per case; `CiCase` and `ageTone` have said "never a
//     threshold" ever since.
//   • 2026-09-15, `lib/ci-stats/insights.ts` L6: `c.age_days <= 30` as the
//     30-day recency test, while the same rule's other half counted PHT calendar
//     days. Found by a human reading the file, eleven days after the first one.
//
// The rule is therefore: a rounded payload field may be rendered, summed,
// sorted and Math.max'd — it may not be an operand of a COMPARISON. The fix is
// either a flag the server computed from the exact value (`past_target`) or a
// count taken from the raw timestamp that sits on the same payload
// (`created_at`, `resolved_at`, `requested_at`).
//
// DERIVED, NOT LISTED. `parseRoundedDisplayFields` reads the names out of the
// migration SQL that emits them, so a field that becomes rounded tomorrow is
// covered the day it lands and this guard cannot drift from the RPC. It takes
// the UNION across every migration that defines a `ci_stats*` function rather
// than "the newest definition wins", because the newest definition is routinely
// an anchor-based `prosrc` rebuild that contains no literal body at all (two
// such landed on 2026-09-15 alone). A field that STOPS being rounded therefore
// stays in the set until someone opts out in place — conservative on purpose.
//
// SCOPED BY CONSUMER, NOT BY NAME. `days` and `hours_total` are ordinary words:
// across app/ components/ lib/ they name properties on retention worklists,
// exam loaders, deviation filters and the unmanned sweep, none of which is this
// payload. Measured before it was trusted — over the whole tree the field set
// produced 14 hits, 8 of them false by ownership; restricted to the files that
// actually consume ci-stats it produces 2, both real, both in insights.ts.
// `isCiStatsConsumer` derives that scan set from the imports, so a new consumer
// is covered the day it lands rather than when someone remembers a directory.

/** Fields the derivation MUST still produce. A matcher that stops finding names
 *  derives an empty set, and an empty set reports every file clean — the family
 *  failure mode. This is arm 5's equivalent of `KNOWN_CLIFF_FUNCTIONS` in
 *  check-plan-cache-pins.mjs: named so the run dies rather than passing. */
export const KNOWN_ROUNDED_FIELDS = ['age_days', 'days', 'days_since', 'median_age_days', 'oldest_days']

/** A key whose VALUE is another jsonb container: its `round(` belongs to a child
 *  key, not to it. Without this, `'tiles'` and `'cases'` are themselves read as
 *  rounded fields and the scan set fills with container names. */
const JSONB_CONTAINER = /\b(?:jsonb?_build_object|jsonb?_agg|jsonb?_object_agg|to_jsonb)\s*\(/

/** The value expression that follows a `'key',` inside a jsonb_build_object —
 *  up to the comma that ends it at depth 0, or the `)` that closes the object.
 *  Paren-balanced and quote-aware, because every real one is a subquery. */
function sqlValueExpr(sql, from) {
  let depth = 0
  let quote = false
  let i = from
  for (; i < sql.length; i++) {
    const c = sql[i]
    if (quote) {
      // SQL escapes a quote by doubling it; there is no backslash escape here.
      if (c === "'") { if (sql[i + 1] === "'") { i++; continue } quote = false }
      continue
    }
    if (c === "'") { quote = true; continue }
    if (c === '(') { depth++; continue }
    if (c === ')') { if (depth === 0) break; depth--; continue }
    if (c === ',' && depth === 0) break
  }
  return sql.slice(from, i)
}

/**
 * The payload field names one migration emits through `round()`.
 *
 * @param {string} sqlSrc raw migration text; comments are stripped here, so a
 *   line like `--  cases -> 'age_days', round(o.age_d)` cannot contribute a
 *   name. (Asking "does this LOOK like SQL" instead of "is this SQL" is the
 *   #1084 family; the stripper is the one check-view-invoker uses.)
 * @returns {string[]} sorted, deduplicated
 */
export function parseRoundedDisplayFields(sqlSrc) {
  const sql = stripSqlComments(sqlSrc)
  const names = new Set()
  const re = /'([a-z_][a-z0-9_]*)'\s*,/g
  let m
  while ((m = re.exec(sql))) {
    const expr = sqlValueExpr(sql, m.index + m[0].length)
    if (JSONB_CONTAINER.test(expr)) continue
    if (/\bround\s*\(/.test(expr)) names.add(m[1])
  }
  return [...names].sort()
}

/** Does this migration define one of the RPCs whose payload arm 5 judges? */
export function definesCiStatsRpc(sqlSrc) {
  return /create\s+or\s+replace\s+function\s+public\.ci_stats/i.test(stripSqlComments(sqlSrc))
}

/**
 * Is this file a consumer of the ci-stats payload? Either it lives in one of the
 * two modules that ARE the payload, or it imports from one — which is how
 * `lib/critical-incidents/ops-digest.ts`, the home of finding 9, is in scope
 * without being named anywhere.
 */
export function isCiStatsConsumer(src, path = '') {
  if (/(?:^|\/)(?:lib|components)\/ci-stats\//.test(path)) return true
  return /\bfrom\s+['"][^'"]*ci-stats\/[\w./-]+['"]/.test(stripComments(src))
}

/** Comparison operators. `<=`/`>=`/`===`/`!==` are listed before their shorter
 *  prefixes so the alternation cannot settle on the wrong one.
 *
 *  The whitespace before the operator spans NEWLINES, so a comparison wrapped onto
 *  the next line is still read. That costs one ambiguity and buys back a blind spot:
 *  a bare `<` at the start of the following line is far more likely to open a JSX tag
 *  than to compare, so a `<` immediately followed by a tag-name character or a `/` is
 *  rejected. `x.age_days\n  < 30` reads; `{x.days}\n<div>` does not, and neither does the
 *  same shape without the braces. The multi-char operators have no such collision. */
const CMP_AFTER = /^\s*(<=|>=|===|!==|==|!=|<|>)(?!=)[^\S\n]*/
/** A `<` that opens a JSX element or a generic, not a comparison. */
const LOOKS_LIKE_JSX = /^<[/A-Za-z]/
const CMP_BEFORE = /(<=|>=|===|!==|==|!=|<|>)[^\S\n]*$/
/** `x === null` is a nullability test, not a threshold — rounding cannot turn a
 *  number into null. Three live `effort.median_h == null` checks depend on this,
 *  and reporting them would be the false-RED half of the family. */
const NULLISH_AFTER = /^(?:null|undefined)\b/
const NULLISH_BEFORE = /\b(?:null|undefined)[^\S\n]*$/

/** Back up from the `.` of `.field` over the member chain that owns it, so the
 *  operand's LEFT neighbour is the operator in `7 < o.days_since` rather than
 *  the receiver `o`. */
function chainStart(src, dot) {
  let i = dot
  while (i > 0 && /[A-Za-z0-9_$.\]['"]/.test(src[i - 1])) i--
  return i
}

/**
 * ARM 5. A rounded display field used as an operand of a comparison.
 *
 * @param {string} src
 * @param {string[] | null} fields from `parseRoundedDisplayFields`
 * @param {string} [path]
 */
export function roundedThresholdFindings(src, fields = null, path = '') {
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new Error('roundedThresholdFindings: pass the names from parseRoundedDisplayFields(sql) — arm 5 with an empty field set reports every file clean')
  }
  if (!isCiStatsConsumer(src, path)) return []
  const scrubbed = stripComments(src)
  const rawLines = src.split('\n')
  const out = []
  const re = new RegExp(`\\.(${fields.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'g')
  let m
  while ((m = re.exec(scrubbed))) {
    const end = m.index + m[0].length
    const after = scrubbed.slice(end)
    const before = scrubbed.slice(0, chainStart(scrubbed, m.index))
    let op = null
    const a = CMP_AFTER.exec(after)
    if (a && !(a[1] === '<' && LOOKS_LIKE_JSX.test(after.trimStart()))) {
      if (NULLISH_AFTER.test(after.slice(a[0].length))) continue
      op = a[1]
    } else {
      const b = CMP_BEFORE.exec(before)
      // `=>` is an arrow, not a comparison: `(c) => c.age_days`.
      if (b && !(b[1] === '>' && before[b.index - 1] === '=')) {
        if (NULLISH_BEFORE.test(before.slice(0, b.index))) continue
        op = b[1]
      }
    }
    if (!op) continue
    const line = lineOf(scrubbed, m.index)
    if (hasOptOut(rawLines, line)) continue
    out.push({ line, kind: 'rounded-threshold', what: scrubbed.slice(chainStart(scrubbed, m.index), end).trim(), op, field: m[1] })
  }
  return out
}


/**
 * @param {string} src
 * @param {string} [path]
 * @param {[string, number, number][] | null} [pairs]
 * @param {string[] | null} [fields] rounded display fields, for arm 5
 */
export function analyzeSource(src, path = '', pairs = null, fields = null) {
  return [...roleImgFindings(src), ...srOnlyStateFindings(src), ...nullInAriaLabelFindings(src), ...bandRangeFindings(src, path, pairs), ...roundedThresholdFindings(src, fields, path)]
}

/**
 * WHAT THIS GUARD CANNOT SEE — stated so a green run is not mistaken for proof:
 *
 *  • Interactivity INSIDE a child component. `<div role="img"><Pareto …/></div>`
 *    reads as clean; whether Pareto renders a button is invisible from here.
 *    Checked by hand on 2026-09-14: Pareto, HealthBarChart, HealthLineChart and
 *    BulletChart are all non-interactive. Re-check when one gains an onClick.
 *  • `role={someExpression}` — only the literal `role="img"` is matched.
 *  • An `aria-hidden` ancestor, which would make the whole question moot.
 *  • Arm 3b keys on the VALUES, so it sees a renamed copy — but only one
 *    written as an object literal with numeric pairs. A copy assembled at
 *    runtime, spread from another constant, or written as a tuple array is
 *    still invisible.
 *  • Arm 4 needs the file's OWN admission that a value is nullable. A chain
 *    typed `string | null` that the file never guards is invisible here —
 *    only tsc knows, and tsc does not know the string will be read aloud.
 *  • Arm 4 skips bare identifiers deliberately (see its header), so a nullable
 *    held in a local and interpolated into a label is invisible.
 *  • Arm 3b cannot see a copy whose numbers have ALREADY drifted from the
 *    owner's. That is the divergence itself rather than the risk of one, and
 *    no text match can tell it from an unrelated map.
 */
// ── arm 5 ──
//  • A rounded field reached any way but a member chain: `const { age_days } = c`,
//    `c['age_days']`, or a row spread into a local. Bare identifiers are out for the
//    reason arm 4 gives — a local's meaning is settled at its definition.
//  • The same value one call out. `ageTone(c.age_days, …)` hands a rounded number to a
//    function whose body says `days > 30`; that parameter is a bare identifier in
//    another file and this guard stops at the file boundary. `ageTone` is deliberately
//    legal — it takes `pastTarget` as a REQUIRED argument precisely so the threshold
//    that matters is not derived there.
//  • A consumer that never imports a ci-stats module — it is out of the scan set,
//    which is the price of not reporting every `.days` in the repo.
//  • A field that STOPS being rounded stays in the derived set until someone
//    opts out in place; the union across migrations is deliberately conservative.
export const BLIND_SPOTS = [
  'interactivity inside a child component',
  'role={expression}',
  'aria-hidden ancestors',
  'a nullable never guarded in its own file, or held in a bare local',
  'a BAND_RANGE copy not written as an object literal of numeric pairs',
  'a BAND_RANGE copy whose numbers have already drifted',
  'a rounded field read through a destructure, an index, or passed to a function that thresholds it',
  'a rounded field on a payload no ci-stats module is imported into',
]
