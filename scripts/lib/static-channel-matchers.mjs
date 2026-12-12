// Matcher and pure scan function for the static-channel-topic guard
// (`scripts/check-static-channels.mjs` / `npm run check:channels`).
//
// It lives in its own module for the same reason `tap-target-matchers.mjs`
// does: **this guard's failure mode is silence.** `supabase.channel(topic)`
// dedupes by topic on the module-singleton browser client, so a static
// string-literal topic returns the previous, still-joined channel on any
// re-subscribe and crashes the page with "cannot add `postgres_changes`
// callbacks ... after `subscribe()`". A guard that misses an offender doesn't
// error — it prints the same cheerful ✔ as a guard that caught it, and the
// crash shows up later, in production, on a re-mount nobody connects back to
// this rule.
//
// One blind spot found while extracting this: the original guard tested
// `\.channel\(\s*['"]` against each LINE independently. `\s` matches a
// newline, but split-by-line means there is never a newline inside a single
// line to match — so a call whose `.channel(` and its string argument sit on
// different lines was invisible to it. That is not a hypothetical: the tree
// already has a multi-line `.channel(\n  \`...\`,\n)` call
// (lib/hooks/useDashboardRealtime.tsx) for exactly the reason multi-line
// calls exist anywhere — the argument got long. Had that argument been a
// plain string instead of the template literal it actually is, the guard
// would have reported ✔ on a real offender. `staticTopicHits` below scans the
// whole file text instead of splitting it into lines first, so `\s*` can
// cross the newline the way the regex always implied it could.

// A `.channel(` call whose first argument starts with a quote = a string
// literal topic. Template literals (backtick) and bare variables are allowed
// — `\s*` deliberately spans whitespace *and newlines* between the `(` and
// the argument, so a call broken across lines is still read as one unit.
export const STATIC_TOPIC = /\.channel\(\s*['"]/

/**
 * Scan one file's source for static-topic `.channel(` calls.
 *
 * Pure — takes source text, returns hit descriptors — so a test can drive it
 * with a synthetic string instead of a real file on disk. Returns 1-based
 * line numbers: `line` is where the MATCH STARTS (i.e. the `.channel(` — not
 * necessarily where the string literal itself lands, when the two are split
 * across lines); `text` is that starting line's own trimmed text, matching
 * what the guard has always printed for the common same-line case.
 *
 * No comment- or string-literal-awareness, unlike the tap-target guard's
 * `stripComments` — a `.channel('x')` mentioned in a `//` comment or inside
 * an unrelated string literal is reported as a live offender. That is a
 * false POSITIVE (the guard errors loudly and someone has to dismiss it),
 * never a false negative (the guard staying silent on a real offender), so
 * it does not carry the same risk stripping exists to prevent for the
 * tap-target guard. Documented here rather than "fixed" speculatively.
 */
export function staticTopicHits(src) {
  const hits = []
  const consts = localTopicConsts(src)
  const re = /\.channel\(/g
  let m
  while ((m = re.exec(src)) !== null) {
    const open = m.index + m[0].length - 1
    const close = matchingParen(src, open)
    if (close === -1) continue
    // A trailing comma is legal and common on a wrapped call.
    const arg = src.slice(open + 1, close).trim().replace(/,\s*$/, '')
    if (!isStaticTopicExpr(arg, consts)) continue
    const idx = m.index
    const line = src.slice(0, idx).split('\n').length
    const lineStart = src.lastIndexOf('\n', idx - 1) + 1
    let lineEnd = src.indexOf('\n', idx)
    if (lineEnd === -1) lineEnd = src.length
    // `via` names the constant when the literal is not on this line, so the
    // message points at the binding a reader has to go and change.
    const via = /^[A-Za-z_$][\w$]*$/.test(arg) && consts.has(arg) ? arg : null
    hits.push({ line, text: src.slice(lineStart, lineEnd).trim(), ...(via ? { via } : {}) })
  }
  return hits
}

/** Index of the `)` that closes the `(` at `open`, or -1. Quote-aware. */
function matchingParen(src, open) {
  let depth = 0
  let quote = null
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i
  }
  return -1
}

/**
 * Same-file `const NAME = <expr>` topic bindings, so `.channel(channelName)` is
 * judged by what `channelName` actually holds.
 *
 * 🚨 This is not a nicety. `supabase.channel(channelName)` is ALREADY the
 * codebase's own idiom — `app/(showcase)/…/useSoundoffFeed.ts` and
 * `useCriticalIncidentFeed.ts` both write it, and both are correct today. But
 * the raw regex cannot see through the identifier, so on those two files the
 * guard prints the same ✔ whether the const holds a unique template or a bare
 * string literal. The verdict never changes, which means the delete-and-restore
 * positive control on them proves nothing — the same defect
 * `localClassConsts` had in the tap-target guard, in a guard whose miss is a
 * production crash rather than a small tap target.
 *
 * One level only, and quote-aware so a template literal spanning lines is read
 * whole. An unresolvable name stays silent, exactly as today.
 */
export function localTopicConsts(src) {
  const map = new Map()
  const re = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*/g
  let m
  while ((m = re.exec(src)) !== null) {
    const at = m.index + m[0].length
    const end = expressionEnd(src, at)
    if (end > at) map.set(m[1], src.slice(at, end).trim())
  }
  return map
}

/**
 * End of the expression starting at `at` — a depth-0 `;` or a newline that is
 * not inside a quote, bracket or template. A template literal legitimately
 * spans lines, which is why this cannot simply take the rest of the line.
 */
function expressionEnd(src, at) {
  let depth = 0
  let quote = null
  for (let i = at; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '(' || c === '[' || c === '{') { depth++; continue }
    if (c === ')' || c === ']' || c === '}') { if (--depth < 0) return i; continue }
    if (depth > 0) continue
    if (c === ';' || c === '\n') return i
  }
  return src.length
}

/** The branches of a top-level conditional in `text`, or null if it is not one. */
export function conditionalBranches(text) {
  let depth = 0
  let quote = null
  let q = -1
  const branches = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '(' || c === '[' || c === '{') { depth++; continue }
    if (c === ')' || c === ']' || c === '}') { depth--; continue }
    if (depth > 0) continue
    // `?.` is optional chaining and `??` is nullish coalescing; neither opens a
    // conditional, and both are ordinary in a topic expression.
    if (c === '?' && text[i + 1] !== '.' && text[i + 1] !== '?' && text[i - 1] !== '?') {
      if (q === -1) { q = i; start = i + 1 }
      continue
    }
    if (c === ':' && q !== -1) {
      branches.push(text.slice(start, i))
      start = i + 1
      // A nested `a ? x : b ? y : z` — the tail is itself a conditional, so
      // keep splitting rather than reporting "y : z" as one branch.
      const rest = text.slice(start)
      const nested = conditionalBranches(rest)
      branches.push(...(nested ?? [rest]))
      return branches
    }
  }
  return null
}

/**
 * Is this topic expression a STATIC string, i.e. the same text on every
 * re-subscribe? `'static'` for a plain string literal, `'dynamic'` for anything
 * this cannot prove static — a template literal, a concatenation, an
 * unresolvable name. Unproven means silent, so this stays fail-CLOSED.
 *
 * A conditional counts as static if ANY branch is, which is the opposite
 * polarity to the tap-target guard's union and correct for the same reason: a
 * hit here is a DEFECT, and a branch that renders a bare literal dedupes on
 * that branch no matter what the other one does.
 */
export function isStaticTopicExpr(text, consts, depth = 0) {
  const t = (text ?? '').trim()
  if (!t) return false
  if (/^['"]/.test(t)) return true
  if (t.startsWith('`')) return false
  if (t.startsWith('(') && t.endsWith(')')) return isStaticTopicExpr(t.slice(1, -1), consts, depth)
  const branches = conditionalBranches(t)
  if (branches) return branches.some((b) => isStaticTopicExpr(b, consts, depth))
  if (depth < 2 && /^[A-Za-z_$][\w$]*$/.test(t) && consts?.has(t)) {
    return isStaticTopicExpr(consts.get(t), consts, depth + 1)
  }
  return false
}
