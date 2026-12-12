// scripts/lib/shallow-param-matchers.mjs
//
// The matchers behind `npm run lint:shallow-params`.
//
// THE RULE. `useUrlParams().writeParams` has two modes, and which one is correct
// depends on ONE property of the params being written: does a Server Component on
// that route READ them?
//
//   - the server reads them  → must NAVIGATE (the default). A shallow write would
//     move the address bar without re-rendering, so the page would keep showing the
//     old data under a URL that says otherwise.
//   - the server never reads them → must be SHALLOW. `router.push` on a
//     `force-dynamic` page only moves the address bar once the new RSC payload
//     lands, so a purely client-side toggle's URL lags arbitrarily far behind the UI
//     it describes. Measured: `?view=` on UIR Statistics never arrived within 20s
//     under CI load while the panel had rendered instantly (e2e/uir-stats.spec.ts:43,
//     red on every nightly 2026-09-07..09; the sibling CI Statistics page had the
//     same defect with no test looking at it).
//
// Both directions are checked. Widening one without the other is how a guard ends up
// policing half an invariant.
//
// WHAT IT DELIBERATELY DOES NOT DO. It never guesses. A call whose keys it cannot
// resolve to string literals (the common `sp.forEach((v, k) => q.set(k, v))` shape
// that re-serialises a whole filter object) is reported as UNRESOLVED and is not a
// violation either way — `continue`-ing silently is the fail-open that has bitten
// three guards in this repo. Same for a route whose `page.tsx` cannot be found or
// read: reported, not assumed.

import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { scrubComments } from './stats-keys-matchers.mjs'

/** Index → 1-based line number. */
export function lineOf(src, index) {
  let n = 1
  for (let i = 0; i < index && i < src.length; i++) if (src[i] === '\n') n++
  return n
}

/**
 * Index of the ')' matching the '(' at `open`, skipping string/template literals.
 * Returns -1 when unbalanced. Comments are assumed already blanked.
 */
export function matchParen(src, open) {
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1
      while (j < src.length && src[j] !== c) { if (src[j] === '\\') j++; j++ }
      i = j
      continue
    }
    if (c === '(') depth++
    else if (c === ')') { depth--; if (depth === 0) return i }
  }
  return -1
}

const LITERAL_KEY_RE = /\.(?:set|delete)\(\s*'([A-Za-z0-9_]+)'/g
/** A `.set(`/`.delete(` whose first argument is a bare identifier — `q.set(SPLIT, v)`.
 *  Resolvable when that identifier is a module-level string constant (see `stringConsts`);
 *  a loop variable or a property access is not, and stays unresolved. */
const IDENT_KEY_RE = /\.(?:set|delete)\(\s*([A-Z][A-Za-z0-9_]*)\s*[,)]/g
/** A `.set(`/`.delete(` whose first argument is neither of those two. */
const DYNAMIC_KEY_RE = /\.(?:set|delete)\(\s*(?!')(?![A-Z][A-Za-z0-9_]*\s*[,)])/

/** `const NAME = 'literal'` / `export const NAME = 'literal'`, anywhere in a module. */
const STRING_CONST_RE = /(?:^|\n)\s*(?:export\s+)?const\s+([A-Z][A-Za-z0-9_]*)\s*(?::[^=\n]+)?=\s*'([^'\\\n]*)'/g

/** Every module-level `const NAME = 'literal'` declared in one source.
 *  @returns {Record<string, string>} */
export function stringConsts(src) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const m of scrubComments(src).matchAll(STRING_CONST_RE)) out[m[1]] = m[2]
  return out
}

/**
 * The string constants a file can name at a `q.set(...)`: its own, plus those it imports
 * by name from a `@/` module (one level, which is where every one of these lives).
 *
 * Why it matters: a param key written through a named constant — the spelling a module
 * that OWNS the param naturally exports — came back `dynamic-key` and was therefore
 * UNJUDGED in both directions. That is precisely the blindness that lets a server-read
 * param be written shallow, and the workaround was to spell the key out at the write site,
 * i.e. to make the code worse to keep the guard honest. Resolving the constant removes
 * the tradeoff. Anything it cannot resolve is still reported, never assumed.
 *
 * @returns {Record<string, string>}
 */
export function constsFor(file, src, repoRoot) {
  const s = scrubComments(src)
  const out = stringConsts(s)
  for (const m of s.matchAll(NAMED_IMPORT_RE)) {
    const wanted = m[1].split(',').map((x) => x.trim().split(/\s+as\s+/)[0].trim()).filter((x) => /^[A-Z][A-Za-z0-9_]*$/.test(x))
    if (!wanted.length) continue
    const mod = join(repoRoot, m[2].replace(/^@\//, ''))
    for (const ext of ['.ts', '.tsx', '/index.ts']) {
      const path = mod + ext
      if (!existsSync(path)) continue
      let declared
      try { declared = stringConsts(readFileSync(path, 'utf8')) } catch { break }
      // The importing file's own declarations win: a local const shadows the import.
      for (const name of wanted) if (declared[name] !== undefined && out[name] === undefined) out[name] = declared[name]
      break
    }
  }
  return out
}

/**
 * Every `writeParams(...)` call in a source file, with the keys it touches and
 * whether it asked for a shallow write.
 *
 * `consts` maps a module-level constant name to its string value (`constsFor`), so a
 * `q.set(PERIOD_MODE_PARAM, m)` is judged on the key it actually writes.
 */
export function writeParamsCalls(src, consts = {}) {
  const s = scrubComments(src)
  const out = []
  const re = /\bwriteParams\s*\(/g
  let m
  while ((m = re.exec(s)) !== null) {
    const open = m.index + m[0].length - 1
    const close = matchParen(s, open)
    if (close < 0) {
      out.push({ line: lineOf(src, m.index), keys: [], shallow: false, unresolved: 'unbalanced-parens' })
      continue
    }
    const args = s.slice(open + 1, close)
    const keys = [...args.matchAll(LITERAL_KEY_RE)].map((k) => k[1])
    // An identifier this file cannot resolve to a literal is as opaque as `q.set(k, v)`.
    let unresolvedIdent = false
    for (const k of args.matchAll(IDENT_KEY_RE)) {
      if (consts[k[1]] !== undefined) keys.push(consts[k[1]])
      else unresolvedIdent = true
    }
    const dynamic = DYNAMIC_KEY_RE.test(args) || unresolvedIdent
    // The options object is the LAST argument: `writeParams(fn, { push: true })`.
    const shallow = /\bshallow\s*:\s*true\b/.test(args)
    out.push({
      line: lineOf(src, m.index),
      keys: [...new Set(keys)],
      shallow,
      unresolved: dynamic ? 'dynamic-key' : keys.length === 0 ? 'no-literal-keys' : null,
    })
    re.lastIndex = close
  }
  return out
}

/** Nearest ancestor directory of `file` that holds a `page.tsx`, within `root`. */
export function routeDirFor(file, root) {
  let dir = dirname(resolve(file))
  const stop = resolve(root)
  for (;;) {
    if (existsSync(join(dir, 'page.tsx'))) return dir
    if (dir === stop || dir === dirname(dir)) return null
    dir = dirname(dir)
  }
}

const GET_KEY_RE = /\.get\(\s*'([A-Za-z0-9_]+)'/g
/** `import { a, b } from '@/lib/x/y'` — used both for the parse*Params helpers a page
 *  delegates to and for the string constants a write site names its key through. */
const NAMED_IMPORT_RE = /import\s*\{([^}]*)\}\s*from\s*'(@\/[^']+)'/g

// Pages read search params two ways, and reading only the first is how the first
// draft of this guard false-redded a dozen correct files:
//
//   A. as a URLSearchParams  →  sp.get('date')
//   B. as a plain object     →  searchParams: Promise<{ date?: string; expand?: string }>
//                               const p = await searchParams; p.date
//
// (B) is the more common shape in this repo, and its TYPE ANNOTATION is the most
// reliable enumeration of what the page accepts — better than chasing property
// reads, which alias through locals. Both are collected.
const SEARCH_PARAMS_TYPE_RE = /searchParams\??\s*:\s*(?:Promise\s*<\s*)?\{([^}]*)\}/g
const TYPE_PROP_RE = /([A-Za-z0-9_]+)\s*\??\s*:/g

/**
 * The search-param keys a route's server page reads: its own `.get('x')` calls plus
 * those of any `parse*Params` helper it imports (one level — that is where every
 * page in this repo keeps them).
 *
 * Returns `{ keys: Set<string>, sources: string[] }`, or null when `page.tsx` is
 * unreadable — the caller must report that, never treat it as "reads nothing".
 */
export function serverReadKeys(routeDir, repoRoot) {
  const pagePath = join(routeDir, 'page.tsx')
  let page
  try { page = scrubComments(readFileSync(pagePath, 'utf8')) } catch { return null }
  const keys = new Set([...page.matchAll(GET_KEY_RE)].map((m) => m[1]))
  for (const m of page.matchAll(SEARCH_PARAMS_TYPE_RE)) {
    for (const p of m[1].matchAll(TYPE_PROP_RE)) keys.add(p[1])
  }
  const takesSearchParams = /\bsearchParams\b/.test(page)
  const sources = [pagePath]
  for (const m of page.matchAll(NAMED_IMPORT_RE)) {
    const named = m[1]
    if (!/\bparse[A-Za-z0-9_]*Params\b/.test(named)) continue
    const mod = join(repoRoot, m[2].replace(/^@\//, ''))
    for (const ext of ['.ts', '.tsx', '/index.ts']) {
      const p = mod + ext
      if (!existsSync(p)) continue
      try {
        const helper = scrubComments(readFileSync(p, 'utf8'))
        for (const g of helper.matchAll(GET_KEY_RE)) keys.add(g[1])
        sources.push(p)
      } catch { /* reported by the caller as an empty contribution */ }
      break
    }
  }
  // Computed AFTER the helper imports have contributed: a page that delegates all its
  // parsing to a parse*Params helper reads nothing directly, and calling that "blind"
  // would suppress the two routes this guard exists for.
  //
  // A page that TAKES searchParams but from which we derived no key at all is a shape
  // this matcher cannot read. Say so — treating it as "reads nothing" would turn every
  // write on that route into a violation, which is the false-red half of failing open
  // and the more expensive half: it makes people rewrite working code.
  const blind = takesSearchParams && keys.size === 0
  return { keys, sources, blind }
}

/**
 * Judge one file's calls against its route.
 * Findings: `should-be-shallow` (navigates for client-only params) and
 * `must-navigate` (shallow, but the server reads at least one of these params).
 */
export function judgeFile({ file, src, routeDir, repoRoot }) {
  const calls = writeParamsCalls(src, constsFor(file, src, repoRoot))
  if (calls.length === 0) return { findings: [], unresolved: [], calls: 0 }
  if (!routeDir) {
    return { findings: [], calls: calls.length, unresolved: calls.map((c) => ({ file, line: c.line, why: 'no page.tsx above this file' })) }
  }
  const server = serverReadKeys(routeDir, repoRoot)
  if (!server) {
    return { findings: [], calls: calls.length, unresolved: calls.map((c) => ({ file, line: c.line, why: `could not read ${join(routeDir, 'page.tsx')}` })) }
  }
  if (server.blind) {
    return { findings: [], calls: calls.length, unresolved: calls.map((c) => ({ file, line: c.line, why: `${join(routeDir, 'page.tsx')} takes searchParams in a shape this matcher cannot read` })) }
  }
  const findings = []
  const unresolved = []
  for (const c of calls) {
    if (c.unresolved) { unresolved.push({ file, line: c.line, why: c.unresolved }); continue }
    const readByServer = c.keys.filter((k) => server.keys.has(k))
    if (c.shallow && readByServer.length > 0) {
      findings.push({ file, line: c.line, kind: 'must-navigate', keys: readByServer,
        why: `shallow, but page.tsx reads ${readByServer.map((k) => `\`${k}\``).join(', ')} — the page would not re-render` })
    } else if (!c.shallow && readByServer.length === 0) {
      findings.push({ file, line: c.line, kind: 'should-be-shallow', keys: c.keys,
        why: `navigates for ${c.keys.map((k) => `\`${k}\``).join(', ')}, which no Server Component on this route reads` })
    }
  }
  return { findings, unresolved, calls: calls.length }
}
