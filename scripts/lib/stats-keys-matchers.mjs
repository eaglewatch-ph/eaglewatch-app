// scripts/lib/stats-keys-matchers.mjs
// Matchers for `npm run lint:stats-keys` (scripts/check-stats-keys.mjs).
//
// The tiered statistics load (docs/superpowers/specs/2026-09-08-stats-tiered-load-design.md)
// splits one RPC call into several by naming the top-level keys each one needs. That makes
// the key→section map load-bearing in a way TypeScript cannot check: a card whose section
// forgot to list a key is handed a merged object that is MISSING it, and reads `undefined`
// off an object typed as complete. Nothing fails to compile and nothing throws in a test.
//
// So this guard answers three questions that live in different files:
//   1. does the SQL's own key list agree with the TypeScript one?
//   2. is every key reachable from something — a section, the shell, a card, a helper?
//      A key nothing asks for is grouped-pass work no one will ever look at.
//   3. does every card actually rendered inside a section read only keys that section lists?
//
// (1) is text-vs-text. TypeScript covers the other half of it — `UIR_RESULT_KEYS` carries a
// compile-time exhaustiveness assertion, so a key on the result type that is missing from
// the list fails `npm run typecheck`, which this guard cannot see.
//
// Everything below is exported so scripts/__tests__/stats-keys-matchers.test.ts can drive
// it with fixtures, including the ones that must come back RED.

/**
 * Blank out //-line and block comments, leaving string and template literals intact and
 * every offset unchanged. A guard that reads raw source is asking "does this LOOK like
 * code", not "is this code": on the first run, a COMMENT in components/stats/CalendarHeatmap
 * reading `{ result: UirStatsResult }` made the anti-blindness probe fire on a file that
 * takes no result at all. Offsets are preserved so a caller can still slice by index.
 */
export function scrubComments(src) {
  let out = '', i = 0
  const blank = (s) => s.replace(/[^\n]/g, ' ')
  while (i < src.length) {
    const c = src[i], d = src[i + 1]
    if (c === '/' && d === '/') { const j = src.indexOf('\n', i); const end = j < 0 ? src.length : j; out += blank(src.slice(i, end)); i = end; continue }
    if (c === '/' && d === '*') { const j = src.indexOf('*/', i + 2); const end = j < 0 ? src.length : j + 2; out += blank(src.slice(i, end)); i = end; continue }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1
      while (j < src.length && src[j] !== c) { if (src[j] === '\\') j++; j++ }
      out += src.slice(i, Math.min(j + 1, src.length)); i = j + 1; continue
    }
    out += c; i++
  }
  return out
}

/** The `v_known constant text[] := array[ ... ];` block a stats RPC declares. */
export function sqlKnownKeys(sql) {
  const m = /v_known\s+constant\s+text\[\]\s*:=\s*array\[([\s\S]*?)\]\s*;/.exec(sql)
  if (!m) return null
  const names = m[1].match(/'([a-z0-9_]+)'/g)
  return names ? names.map((s) => s.slice(1, -1)) : []
}

/** A `export const NAME = [ 'a', 'b' ] as const` / `: readonly X[] = [...]` string list. */
export function tsStringList(src, name) {
  const re = new RegExp(`(?:export )?const ${name}[^=]*=\\s*\\[([\\s\\S]*?)\\]\\s*as const`, 'm')
  const m = re.exec(src)
  if (!m) return null
  const names = m[1].match(/'([a-z0-9_]+)'/g)
  return names ? names.map((s) => s.slice(1, -1)) : []
}

/**
 * `export const NAME: Record<SectionId, readonly UirKey[]> = { id: [...], ... }` — one
 * entry per section. Comment lines are stripped first so a key NAMED in a comment above an
 * entry cannot be read as part of it.
 */
export function tsRecordOfLists(src, name) {
  const start = src.indexOf(`export const ${name}`)
  if (start < 0) return null
  const open = src.indexOf('{', start)
  if (open < 0) return null
  let depth = 0, end = -1
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') { depth--; if (depth === 0) { end = i; break } }
  }
  if (end < 0) return null
  const body = src.slice(open + 1, end).replace(/^[^\S\n]*\/\/.*$/gm, '')
  const out = {}
  const entry = /(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_-]+))\s*:\s*\[([^\]]*)\]/g
  let m
  while ((m = entry.exec(body))) {
    const key = m[1] ?? m[2] ?? m[3]
    const names = m[4].match(/'([a-z0-9_]+)'/g)
    out[key] = names ? names.map((s) => s.slice(1, -1)) : []
  }
  return out
}

/** `import { A, B } from './x'` / `import X from './x'` → { local name: module path }. */
export function importMap(src) {
  const out = {}
  // The default binding must be optional WITHOUT a following comma: `import D from 'x'`
  // is the shape a default-imported card would use, and requiring the comma made every
  // one of them invisible — a fail-open, since an unresolved tag contributes no keys.
  const re = /import\s+(?:type\s+)?(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\}\s*)?from\s*'([^']+)'/g
  let m
  while ((m = re.exec(src))) {
    const [, dflt, named, mod] = m
    if (dflt) out[dflt] = mod
    for (const part of (named ?? '').split(',')) {
      const name = part.replace(/^\s*type\s+/, '').split(/\s+as\s+/).pop()?.trim()
      if (name) out[name] = mod
    }
  }
  return out
}

/**
 * The `<TieredSection id="x" …> … </TieredSection>` blocks of a dashboard, by id.
 * Nesting is counted so a section that ever contains another one still ends in the right
 * place — today none do, and a guard that assumed so would go quietly wrong when one did.
 */
export function tieredSectionBlocks(src, tag = 'TieredSection') {
  const out = {}
  const open = new RegExp(`<${tag}\\b[^>]*?\\bid="([^"]+)"`, 'g')
  let m
  while ((m = open.exec(src))) {
    const id = m[1]
    let depth = 0, i = m.index, end = src.length
    const scan = new RegExp(`<${tag}\\b|</${tag}>`, 'g')
    scan.lastIndex = m.index
    let t
    while ((t = scan.exec(src))) {
      if (t[0] === `</${tag}>`) { depth--; if (depth === 0) { end = t.index; break } } else depth++
      i = t.index
    }
    void i
    out[id] = src.slice(m.index, end)
  }
  return out
}

/** JSX component tags used inside a chunk of source. */
export function jsxTags(chunk) {
  const out = new Set()
  const re = /<([A-Z][A-Za-z0-9_]*)\b/g
  let m
  while ((m = re.exec(chunk))) out.add(m[1])
  return [...out]
}

/**
 * Which top-level result keys a component reads.
 *
 *  - a `Pick<XStatsResult, 'a' | 'b'>` prop is authoritative: the component cannot reach
 *    anything else, whatever the caller passes it;
 *  - otherwise every `<ident>.<key>` where <key> is a known top-level key and <ident> is
 *    one of the names a result is bound to in this codebase.
 *
 * Reading it the other way round — "anything after a dot that looks like a key" — would
 * count a ROW's own fields: SaRow has `sites` and `guard_days` columns, and SaTable maps
 * `by_sa` with the parameter named `r`. That produced a FALSE RED on the first run, which
 * is the worse half of a blind matcher: it makes an author restructure working code. So a
 * COMPONENT is read through its prop name only, and the one-letter render-prop binding is
 * used exclusively on the dashboard, where `r` really is the result.
 */
export const RESULT_IDENTS = ['result']

export function componentKeyReads(rawSrc, knownKeys, resultTypeName) {
  const src = scrubComments(rawSrc)
  const picks = [...src.matchAll(new RegExp(`Pick<\\s*${resultTypeName}\\s*,([^>]*)>`, 'g'))]
  if (picks.length) {
    const out = new Set()
    for (const p of picks) for (const n of p[1].match(/'([a-z0-9_]+)'/g) ?? []) out.add(n.slice(1, -1))
    return [...out]
  }
  if (!src.includes(resultTypeName)) return []
  return identKeyReads(src, knownKeys)
}

/** Every `<ident>.<key>` read, for the closed identifier list. */
export function identKeyReads(chunk, knownKeys, idents = RESULT_IDENTS) {
  const out = new Set()
  const re = new RegExp(`\\b(${idents.join('|')})(?:\\?)?\\.([a-z0-9_]+)`, 'g')
  let m
  while ((m = re.exec(chunk))) if (knownKeys.includes(m[2])) out.add(m[2])
  return [...out]
}

/** Reads through ONE named identifier, e.g. `shellResult.kpis` or `previous.daily`. */
export function namedKeyReads(chunk, knownKeys, ident) {
  return identKeyReads(chunk, knownKeys, [ident])
}

export const uniq = (xs) => [...new Set(xs)]
export const missing = (needed, have) => needed.filter((k) => !have.includes(k))
