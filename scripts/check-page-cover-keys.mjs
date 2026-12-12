#!/usr/bin/env node
// scripts/check-page-cover-keys.mjs  —  `npm run lint:page-cover-keys`
//
// WHY: the account-mismatch cover (components/auth/SessionExpiryGuard.tsx) silences keys with a window-capture
// listener that calls stopImmediatePropagation. That cannot silence another listener on the SAME target registered
// BEFORE it (SessionExpiryGuard.tsx, comment above `stopKey`; lib/auth/page-cover.ts header). A page handler on
// `window` in the CAPTURE phase — the Escape-to-close of a dialog — therefore still runs under the cover and would close
// the PREVIOUS user's dialog and drop what was typed in it. Such a handler must stand down by calling
// `isPageCovered()` from `@/lib/auth/page-cover`. Listeners on `document` or below are safe (the cover's window listener
// runs first) and are not flagged. Rule: docs/agent-guide/hard-rules.md#h36.
//
// ── WHY NOT A GREP ────────────────────────────────────────────────────────────
// The registration is spread over lines (`window.addEventListener(\n 'keydown',\n onKey,\n { capture: true },\n)`), the
// receiver can be an alias (`const w = window`), a cast, or `document.defaultView`, the options can be `true` or an
// object, and whether the HANDLER asks `isPageCovered()` is a property of a function body that may sit anywhere in the
// file. So this parses each file with the TypeScript compiler API (like check-native-confirm.mjs, whose global-object
// resolution it shares via scripts/lib/ts-global-object.mjs): comments and strings are never calls, and the call that
// counts must resolve to the real import.
//
// ── WHAT IS FLAGGED (per listener, not per file) ──────────────────────────────
// `X.addEventListener(type, listener, options)`, a bare `addEventListener(type, listener, options)` that no scope
// declares (the global one), or `X.addEventListener.call|apply|bind(...)` (always reported as unresolved-listener: the real
// arguments sit behind the thisArg or an array), where
//   - X is the global object: window | globalThis | self, an identifier bound directly to one (through casts and
//     alias-of-alias chains, honouring shadowing), or document.defaultView;
//   - type is the string 'keydown' | 'keyup' | 'keypress', OR is not a literal at all (variable, template with a
//     substitution): unresolvable, so flagged conservatively;
//   - options means CAPTURE: `true`, an object literal with `capture: true`, or anything unresolvable (a variable, a
//     shorthand `{ capture }`, a non-literal value `{ capture: flag }`, a spread `{ ...opts }` / `{ passive: true, ...rest }`, or a
//     computed key that is not a string literal `{ [key]: true }`; a literal computed key `{ ['capture']: true }` is read
//     like a plain one). Not flagged: no options, `false`, `{}`, `{ capture: false }`, `{ passive: true }`.
// A flagged call is CLEAN when its listener resolves to a function body in the same file — an inline arrow / function
// expression, or an identifier bound to a const arrow / function expression (also wrapped in `useCallback(fn, deps)`),
// or a function declaration — and that body CALLS `isPageCovered()` where the name resolves to an import from
// '@/lib/auth/page-cover' (or a relative path to lib/auth/page-cover; `import * as ns` + `ns.isPageCovered()` too).
// A local function that merely shares the name does not count. Otherwise it is a finding:
//   no-guard             a resolved handler that never calls the imported isPageCovered()
//   unresolved-listener  the listener cannot be traced to a body here (a prop, a member expression, a parameter, an
//                        import, a spread argument)
//   bad-opt-out          a `// page-cover-ok` marker with no reason
// removeEventListener is never flagged.
//
// ── OPT-OUT ───────────────────────────────────────────────────────────────────
// `// page-cover-ok: <reason>` on the line above the addEventListener call (or above its statement). The reason is
// REQUIRED: a bare marker is itself reported. Use it for the cover itself, or a listener that provably does nothing
// visible under the cover (say why).
//
// ── KNOWN BLIND SPOTS (the scanner under-reports; it never invents a site) ────
//   - Only `addEventListener` on the global object (called directly, bare, or through .call/.apply/.bind); a listener
//     registered through a wrapper (`useWindowKey(...)`, an `on(window, ...)` helper) or through a detached reference
//     (`const add = window.addEventListener; add('keydown', fn, true)`) is not seen.
//   - Only a call made directly in the handler's own body counts: a helper the handler delegates to, or a call inside
//     a nested callback (`setTimeout(() => isPageCovered())`), does not stand the handler down and is reported.
//     The result of the call is not checked: `isPageCovered()` is trusted to be used as the early return.
//   - A handler reassigned later (`let h = a; h = b`) is judged by its declaration initializer only.
//   - A same-named inner binding that shadows the imported isPageCovered is honoured; an import of another module
//     re-exporting it is not (import it from lib/auth/page-cover directly).
//
// ── ANTI-BLINDNESS ────────────────────────────────────────────────────────────
// A scanner that silently stops matching reports a clean run. So every run (a) self-tests the matcher on a fixture that
// must produce exactly the hits below and none for its decoys, and (b) fails if fewer files than DIR_FLOORS were scanned
// IN ANY ONE directory. Exit 2 = the guard itself is broken; exit 1 = findings. A tracked file that is missing on disk
// is skipped with a one-line note.
//
// Needs the `typescript` package, so it runs in checks.yml (after `npm ci`) and locally via
// `npm run lint:page-cover-keys`.
//
// Usage:
//   node scripts/check-page-cover-keys.mjs            # scan tracked app/ components/ hooks/ lib/
//   node scripts/check-page-cover-keys.mjs <file...>  # scan specific files (census floor skipped)

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { isGlobalObject, scopeDeclares, scriptKindFor, unwrap } from './lib/ts-global-object.mjs'

// Per-directory census floors, ~80% of the files scanned on 2026-11-15 (measured: app 2037, components 896, lib 2008,
// hooks 1; total 4942). Raise them as the tree grows; a drop below means the listing went blind. hooks/ holds a single
// file, so its floor is 1 (80% of 1 rounds to 0, and a floor of 0 can never trip).
export const DIR_FLOORS = { app: 1629, components: 716, lib: 1606, hooks: 1 }
const SEARCH_DIRS = ['app', 'components', 'hooks', 'lib']
const SOURCE_FILE = /\.[cm]?[jt]sx?$/
const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/
const KEY_EVENTS = new Set(['keydown', 'keyup', 'keypress'])
const INDIRECT_CALLS = new Set(['call', 'apply', 'bind'])
const GLOBAL_NAMES = new Set(['window', 'globalThis', 'self'])
const COVER_MODULE = 'lib/auth/page-cover'
const COVER_FN = 'isPageCovered'
const OPT_OUT = /\/\/\s*page-cover-ok\b:?\s*(.*)$/

const HELP = `make the handler return early when isPageCovered() (import it from '@/lib/auth/page-cover') is true, or put
  '// page-cover-ok: <reason>' on the line above the addEventListener call (docs/agent-guide/hard-rules.md#h36)`

const KIND_LABEL = {
  'no-guard': 'handler never calls the imported isPageCovered()',
  'unresolved-listener': 'listener cannot be resolved to a function body in this file',
  'bad-opt-out': '`// page-cover-ok` needs a reason',
}

// ── imports ───────────────────────────────────────────────────────────────────
const stripExt = (s) => s.replace(/\.[cm]?[jt]sx?$/, '')

/** Is this import specifier, seen from `fileName`, lib/auth/page-cover? */
function isCoverModule(spec, fileName) {
  if (spec.startsWith('@/')) return stripExt(spec.slice(2)) === COVER_MODULE
  if (spec.startsWith('.')) return stripExt(normalize(join(dirname(fileName), spec))) === COVER_MODULE
  return false
}

/** Local names that stand for the page-cover isPageCovered: `{ isPageCovered }`, `{ isPageCovered as x }`, `* as ns`. */
function coverImports(sf, fileName) {
  const names = new Set()
  const namespaces = new Set()
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || st.importClause.isTypeOnly) continue
    if (!ts.isStringLiteral(st.moduleSpecifier) || !isCoverModule(st.moduleSpecifier.text, fileName)) continue
    const b = st.importClause.namedBindings
    if (!b) continue
    if (ts.isNamespaceImport(b)) namespaces.add(b.name.text)
    else {
      for (const el of b.elements) {
        if (!el.isTypeOnly && (el.propertyName ?? el.name).text === COVER_FN) names.add(el.name.text)
      }
    }
  }
  return { names, namespaces }
}

// ── resolving the listener to a function ──────────────────────────────────────
const isFnExpr = (n) => ts.isArrowFunction(n) || ts.isFunctionExpression(n)

/** `useCallback(fn, deps)` / `React.useCallback(fn, deps)` -> the wrapped argument, else null. */
function useCallbackArg(call) {
  const c = unwrap(call.expression)
  const name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : null
  return name === 'useCallback' && call.arguments.length > 0 ? call.arguments[0] : null
}

/**
 * The function node `expr` stands for, or null when it cannot be traced in this file. An identifier is resolved by the
 * NEAREST scope that declares it: a const/let/var with an initializer or a function declaration is followed; a parameter,
 * import, destructure, class… is a dead end.
 */
function resolveFunction(expr, depth = 0) {
  if (depth > 8) return null
  const e = unwrap(expr)
  if (isFnExpr(e)) return e
  if (ts.isCallExpression(e)) {
    const inner = useCallbackArg(e)
    return inner ? resolveFunction(inner, depth + 1) : null
  }
  if (!ts.isIdentifier(e)) return null
  for (let n = e.parent; n; n = n.parent) {
    const stmts = ts.isSourceFile(n) || ts.isModuleBlock(n) || ts.isBlock(n) ? n.statements : null
    if (stmts) {
      for (const st of stmts) {
        if (ts.isFunctionDeclaration(st) && st.name?.text === e.text) return st.body ? st : null
        if (!ts.isVariableStatement(st)) continue
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.name.text === e.text) {
            return d.initializer ? resolveFunction(d.initializer, depth + 1) : null
          }
        }
      }
    }
    if (scopeDeclares(n, e.text)) return null
  }
  return null
}

/** Is `name` redeclared in a scope BELOW the file's top level on the way up from `from`? (Then it is not the import.) */
function shadowedBelowTop(from, name) {
  for (let n = from.parent; n && !ts.isSourceFile(n); n = n.parent) if (scopeDeclares(n, name)) return true
  return false
}

/** Does `fn`'s own body (not nested functions) call the imported isPageCovered()? */
function callsPageCover(fn, imports) {
  let found = false
  const visit = (n) => {
    if (found) return
    if (ts.isFunctionLike(n) || ts.isClassLike(n)) return
    if (ts.isCallExpression(n)) {
      const c = unwrap(n.expression)
      if (ts.isIdentifier(c) && imports.names.has(c.text) && !shadowedBelowTop(c, c.text)) found = true
      else if (
        ts.isPropertyAccessExpression(c) &&
        c.name.text === COVER_FN &&
        ts.isIdentifier(c.expression) &&
        imports.namespaces.has(c.expression.text) &&
        !shadowedBelowTop(c.expression, c.expression.text)
      ) {
        found = true
      }
    }
    ts.forEachChild(n, visit)
  }
  if (fn.body) visit(fn.body)
  return found
}

// ── classifying the registration ──────────────────────────────────────────────
const isLiteralText = (n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)

const isAddEventListener = (callee) =>
  (ts.isPropertyAccessExpression(callee) && callee.name.text === 'addEventListener') ||
  (ts.isElementAccessExpression(callee) &&
    !!callee.argumentExpression &&
    isLiteralText(callee.argumentExpression) &&
    callee.argumentExpression.text === 'addEventListener')

/** A bare identifier `addEventListener` that no enclosing scope declares: in a browser module it IS window.addEventListener. */
const isBareGlobalListenerFn = (e) => {
  const x = unwrap(e)
  if (!ts.isIdentifier(x) || x.text !== 'addEventListener') return false
  for (let n = x.parent; n; n = n.parent) if (scopeDeclares(n, 'addEventListener')) return false
  return true
}

/**
 * The registration function a callee names, or null. `receiver` is the object it is read off (null for the bare global).
 * `indirect` marks `X.addEventListener.call|apply|bind`, whose arguments sit behind the thisArg / an array / a binding.
 */
function registrationOf(callee) {
  if (isAddEventListener(callee)) return { receiver: callee.expression, indirect: false }
  if (isBareGlobalListenerFn(callee)) return { receiver: null, indirect: false }
  const viaMethod =
    (ts.isPropertyAccessExpression(callee) && INDIRECT_CALLS.has(callee.name.text)) ||
    (ts.isElementAccessExpression(callee) &&
      !!callee.argumentExpression &&
      isLiteralText(callee.argumentExpression) &&
      INDIRECT_CALLS.has(callee.argumentExpression.text))
  if (!viaMethod) return null
  const inner = unwrap(callee.expression)
  if (isAddEventListener(inner)) return { receiver: inner.expression, indirect: true }
  if (isBareGlobalListenerFn(inner)) return { receiver: null, indirect: true }
  return null
}

/** `function f(window) { window.addEventListener(…) }`: a receiver named window/globalThis/self that a scope redeclares. */
function isShadowedGlobalName(receiver) {
  const r = unwrap(receiver)
  if (!ts.isIdentifier(r) || !GLOBAL_NAMES.has(r.text)) return false
  for (let n = r.parent; n; n = n.parent) if (scopeDeclares(n, r.text)) return true
  return false
}

/** 'key' | 'other' | 'unknown' for the event-type argument. */
function typeKind(arg) {
  const t = unwrap(arg)
  if (isLiteralText(t)) return KEY_EVENTS.has(t.text) ? 'key' : 'other'
  return 'unknown'
}

const UNRESOLVED_KEY = Symbol('unresolved-key')

/** The text of an options-object property name; `['capture']` / `[\`capture\`]` resolve like a plain key, any other computed key is UNRESOLVED_KEY. */
function optionKey(name) {
  if (!name) return null
  if (ts.isComputedPropertyName(name)) {
    const e = unwrap(name.expression)
    return isLiteralText(e) ? e.text : UNRESOLVED_KEY
  }
  return ts.isIdentifier(name) || isLiteralText(name) ? name.text : null
}

/** 'yes' | 'no' | 'unknown': does the options argument ask for the capture phase? */
function captureKind(arg) {
  if (!arg) return 'no'
  const o = unwrap(arg)
  if (o.kind === ts.SyntaxKind.TrueKeyword) return 'yes'
  if (o.kind === ts.SyntaxKind.FalseKeyword || o.kind === ts.SyntaxKind.NullKeyword) return 'no'
  if (ts.isIdentifier(o) && o.text === 'undefined') return 'no'
  if (!ts.isObjectLiteralExpression(o)) return 'unknown'
  let result = 'no'
  for (const p of o.properties) {
    if (ts.isSpreadAssignment(p)) return 'unknown'
    const key = optionKey(p.name)
    if (key === UNRESOLVED_KEY) return 'unknown'
    if (key !== 'capture') continue
    if (ts.isShorthandPropertyAssignment(p) || !ts.isPropertyAssignment(p)) return 'unknown'
    const v = unwrap(p.initializer)
    if (v.kind === ts.SyntaxKind.TrueKeyword) result = 'yes'
    else if (v.kind === ts.SyntaxKind.FalseKeyword) result = 'no'
    else return 'unknown'
  }
  return result
}

/** The opt-out reason on the line above `node` (or above its statement), '' when the marker has no reason, null when absent. */
function optOutReason(node, sf, lines) {
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line
  const candidates = new Set([lineOf(node) - 1])
  for (let p = node; p; p = p.parent) {
    if (ts.isStatement(p)) {
      candidates.add(lineOf(p) - 1)
      break
    }
  }
  for (const l of candidates) {
    const m = OPT_OUT.exec(lines[l] ?? '')
    if (m && /^\s*\/\//.test(lines[l])) return m[1].trim()
  }
  return null
}

// ── the matcher ───────────────────────────────────────────────────────────────
/**
 * @param {string} text  source text
 * @param {string} fileName  repo-relative path (picks the parser; resolves a relative page-cover import)
 * @returns {{ line: number, col: number, kind: 'no-guard'|'unresolved-listener'|'bad-opt-out', code: string }[]}
 */
export function findPageCoverKeys(text, fileName) {
  if (!text.includes('addEventListener')) return []
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindFor(fileName))
  const lines = text.split(/\r?\n/)
  const imports = coverImports(sf, fileName)
  const found = []
  const add = (node, kind) => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    found.push({ line: pos.line + 1, col: pos.character + 1, kind, code: (lines[pos.line] ?? '').trim() })
  }
  const visit = (n) => {
    const reg = ts.isCallExpression(n) ? registrationOf(unwrap(n.expression)) : null
    if (reg) {
      const args = n.arguments
      const { receiver, indirect } = reg
      // A lone `addEventListener(...args)` has one argument node but can register anything: report it, never skip it.
      const spread = args.some((a) => ts.isSpreadElement(a))
      const onGlobal = receiver === null || (isGlobalObject(receiver) && !isShadowedGlobalName(receiver))
      if ((indirect || spread || args.length >= 2) && onGlobal) {
        // `.call(window, type, fn, opts)` / `.apply(window, [..])` / `.bind(window)`: the real arguments are not in
        // the call's own positions, so the type, options and listener are all unknown (reported, never skipped).
        const unknown = spread || indirect
        const type = unknown ? 'unknown' : typeKind(args[0])
        const capture = unknown ? 'unknown' : captureKind(args[2])
        if (type !== 'other' && capture !== 'no') {
          const reason = optOutReason(n, sf, lines)
          if (reason === '') add(n, 'bad-opt-out')
          else if (reason === null) {
            const fn = unknown ? null : resolveFunction(args[1])
            if (!fn) add(n, 'unresolved-listener')
            else if (!callsPageCover(fn, imports)) add(n, 'no-guard')
          }
        }
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return found.sort((a, b) => a.line - b.line || a.col - b.col)
}

// ── scanning the tree ─────────────────────────────────────────────────────────
export const isScanned = (file) => SOURCE_FILE.test(file) && !TEST_FILE.test(file)

/** Directory pathspecs + a JS filter: a `lib/**\/*.ts` pathspec silently skips root-level files. */
export function listSourceFiles(cwd = process.cwd()) {
  const out = execFileSync('git', ['ls-files', ...SEARCH_DIRS], { cwd, encoding: 'utf8', maxBuffer: 1 << 26 })
  return out.split('\n').filter(Boolean).filter(isScanned)
}

/** Anti-blindness: one error string per directory whose scanned count is below its floor. */
export function floorErrors(files) {
  const per = Object.fromEntries(Object.keys(DIR_FLOORS).map((d) => [d, 0]))
  for (const f of files) {
    const d = f.split('/')[0]
    if (d in per) per[d]++
  }
  return Object.entries(DIR_FLOORS)
    .filter(([d, floor]) => per[d] < floor)
    .map(([d, floor]) => `${d}/: only ${per[d]} file(s) scanned (floor ${floor})`)
}

/** Scan `files` (default: the tracked tree). `scanned` counts files actually read; `missing` lists tracked-but-absent ones. */
export function scanTree(files = listSourceFiles(), cwd = process.cwd()) {
  const hits = []
  const missing = []
  for (const file of files) {
    let text
    try {
      text = readFileSync(`${cwd}/${file}`, 'utf8')
    } catch (e) {
      // git ls-files lists a file that was deleted from the working tree but not yet committed.
      if (e && e.code === 'ENOENT') { missing.push(file); continue }
      throw e
    }
    for (const h of findPageCoverKeys(text, file)) hits.push({ file, ...h })
  }
  return { scanned: files.length - missing.length, hits, missing }
}

// ── anti-blindness: does the matcher still bite? ──────────────────────────────
// Line numbers below are 1-based within the template (line 1 is the empty line after the opening backtick).
const SELF_TEST = `
import { isPageCovered } from '@/lib/auth/page-cover'
window.addEventListener('keydown', (e) => { close() }, true)
const w = window
w.addEventListener('keyup', (e) => { close() }, { capture: true })
window.addEventListener('keydown', (e) => { if (isPageCovered()) return }, true)
document.addEventListener('keydown', (e) => { close() }, true)
window.addEventListener('keydown', (e) => { close() })
window.removeEventListener('keydown', onKey, true)
function isPageCoveredLocal() { return false }
const local = (e) => { if (isPageCoveredLocal()) return }
window.addEventListener('keydown', local, true)
window.addEventListener('keydown', fromProps, true)
// page-cover-ok: self-test decoy with a reason
window.addEventListener('keydown', (e) => { close() }, true)
// page-cover-ok
window.addEventListener('keydown', (e) => { close() }, true)
window.addEventListener('keydown', (e) => { close() }, { ['capture']: true })
window.addEventListener('keydown', (e) => { close() }, { [key]: true })
window.addEventListener('keydown', (e) => { close() }, { passive: true, ...rest })
window.addEventListener('keydown', (e) => { close() }, { ['capture']: false })
window.addEventListener('keydown', (e) => { if (isPageCovered()) return }, { ['capture']: true })
addEventListener('keydown', (e) => { close() }, true)
window.addEventListener.call(window, 'keydown', (e) => { close() }, true)
`
export function selfTest() {
  const got = findPageCoverKeys(SELF_TEST, 'components/self-test.tsx')
  const want = [
    [3, 'no-guard'],
    [5, 'no-guard'],
    [12, 'no-guard'],
    [13, 'unresolved-listener'],
    [17, 'bad-opt-out'],
    [18, 'no-guard'],
    [19, 'no-guard'],
    [20, 'no-guard'],
    [23, 'no-guard'],
    [24, 'unresolved-listener'],
  ]
  const ok = got.length === want.length && want.every(([line, kind], i) => got[i].line === line && got[i].kind === kind)
  return ok ? null : `expected ${JSON.stringify(want)}, got ${JSON.stringify(got.map((g) => [g.line, g.kind]))}`
}

const fmtCounts = (files) =>
  Object.keys(DIR_FLOORS)
    .map((d) => `${d} ${files.filter((f) => f.split('/')[0] === d).length}`)
    .join(', ')

/**
 * The whole run as data, so the exit-2 paths are testable without a subprocess.
 * @returns {{ code: 0|1|2, out: string[], err: string[] }}
 */
export function run(files, { explicit = false } = {}) {
  const broken = selfTest()
  if (broken) {
    return {
      code: 2,
      out: [],
      err: [
        'check-page-cover-keys: SELF-TEST FAILED — the matcher is broken,',
        'so a clean run would prove nothing. Fix the scanner before trusting this guard.',
        `  ${broken}`,
      ],
    }
  }
  if (!explicit) {
    const blind = floorErrors(files)
    if (blind.length) {
      return {
        code: 2,
        out: [],
        err: [
          'check-page-cover-keys: the scan is almost certainly blind.',
          ...blind.map((b) => `  ${b}`),
          'Fix the file listing, or lower DIR_FLOORS deliberately in the same commit that removed the files.',
        ],
      }
    }
  }
  const { scanned, hits, missing } = scanTree(files)
  const note = missing.length
    ? [`⚠ page-cover-keys guard: skipped ${missing.length} tracked file(s) missing on disk: ${missing.join(', ')}`]
    : []
  if (hits.length === 0) {
    return {
      code: 0,
      out: [...note, `✓ page-cover-keys guard: ${scanned} files scanned (${fmtCounts(files)}), no unguarded window-capture key listener`],
      err: [],
    }
  }
  const err = [...note, `\n✗ page-cover-keys guard: ${hits.length} window-capture key listener(s) in ${scanned} files\n`]
  for (const h of hits) err.push(`  ${h.file}:${h.line}:${h.col}  [${h.kind}] ${KIND_LABEL[h.kind]}\n      ${h.code.slice(0, 120)}`)
  err.push(`
A key listener on window in the capture phase runs even while the account-mismatch cover is up
(the cover's stopImmediatePropagation cannot silence a window-capture listener registered before it),
so it would act on the previous user's page.

Fix: ${HELP}
`)
  return { code: 1, out: [], err }
}

function main() {
  const explicit = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const { code, out, err } = run(explicit.length ? explicit : listSourceFiles(), { explicit: explicit.length > 0 })
  for (const l of out) console.log(l)
  for (const l of err) console.error(l)
  process.exit(code)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
