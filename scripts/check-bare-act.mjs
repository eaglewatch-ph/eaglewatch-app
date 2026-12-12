#!/usr/bin/env node
// scripts/check-bare-act.mjs  —  `npm run lint:bare-act`
//
// Blocks a React `act(...)` call whose result is neither awaited nor returned, in test files and the
// test helpers under __tests__/ dirs.
//
// ── WHY ───────────────────────────────────────────────────────────────────────
// A synchronous `act(() => { … })` that nobody awaits is a proven flake source. When the flush it
// performs reads a thenable and still has work left, React's sync act DROPS the remaining queue
// (node_modules/react/cjs/react.development.js, the `0 !== queue.length` branch after
// `flushActQueue`): a state update is then never rendered. Measured on the DetachmentRowActions
// "undo" test: bare act lost the update 6/600 runs, `await act(async () => …)` 0/600. An unawaited
// `act(async () => …)` is worse (the scope is still open when the next line runs). So tests write
//   await act(async () => { … })
// and a helper wrapping act returns it (`const flush = () => act(async () => { … })`) or awaits it.
//
// ── WHAT IS FLAGGED ───────────────────────────────────────────────────────────
// Any CALL of `act` (an import from react / @testing-library/react / react-dom/test-utils, or an
// unresolved global `act`; also `React.act(…)` / `TestUtils.act(…)` via a namespace or default
// import) whose result is not:
//   - awaited (`await act(…)`, `await expect(act(…)).rejects…`, `await Promise.all([act(…), …])`),
//   - returned (`return act(…)`, `const flush = () => act(…)`) — except an arrow handed to
//     forEach / setTimeout / setInterval / queueMicrotask, which throw the return value away.
// A local function or variable that merely happens to be called `act` (e.g. a fixture builder) is
// NOT React's act and is ignored: calls are resolved lexically.
//
// ── OPT-OUT ───────────────────────────────────────────────────────────────────
// A test that genuinely needs a synchronous act (e.g. two events that must land in ONE batch with
// no flush between them) puts, on the line directly above the statement:
//   // bare-act-ok: <reason>
// The reason is required; an empty one is reported. Keep these rare.
//
// ── ANTI-BLINDNESS ────────────────────────────────────────────────────────────
// A self-test runs first (a broken matcher exits 2, not 0), and a full-tree run needs per-directory
// file floors and a floor on the number of `act` call sites seen, so a listing that went blind or a
// resolver that stopped recognising `act` cannot turn this green.
//
// Parsed with the TypeScript compiler API like check-native-confirm.mjs, so it needs `npm ci` and
// lives in checks.yml's lints leg, not in the dependency-free static-guards.yml.
//
// Usage:
//   node scripts/check-bare-act.mjs            # scan every tracked test file / test helper
//   node scripts/check-bare-act.mjs <file...>  # scan specific files (census floors skipped)

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

// Per-directory census floors, ~80% of the files scanned on 2026-11-06
// (measured: __tests__ 501, app 712, components 366, lib 1193, scripts 159). Raise them as the tree
// grows; a drop below means the listing went blind.
export const DIR_FLOORS = { __tests__: 400, app: 569, components: 292, lib: 954, scripts: 127 }
// ~80% of the `act` call sites seen on 2026-11-06 (measured: 1412). Below it, the resolver went blind.
export const ACT_SITE_FLOOR = 1130

const ACT_MODULES = new Set(['react', '@testing-library/react', 'react-dom/test-utils', 'react-dom/test-utils.js'])
const SOURCE_FILE = /\.tsx?$/
const TEST_FILE = /\.(test|spec)\.tsx?$/
const TEST_DIR = /(^|\/)(__tests__|tests)\//
const OPT_OUT = /^\s*\/\/\s*bare-act-ok:(.*)$/
// Callees that throw a callback's return value away: `xs.forEach((x) => act(…))` is not "returned".
const DROPPING_CALLEES = new Set(['forEach', 'setTimeout', 'setInterval', 'queueMicrotask', 'requestAnimationFrame'])
const AWAITING_CALLEES = new Set(['all', 'allSettled', 'race', 'any'])

const HELP =
  'write `await act(async () => { … })` (or return it from a helper); a sync act that is never awaited can drop a state update.\n' +
  'A test that really needs a synchronous act: put `// bare-act-ok: <reason>` on the line above.'

function scriptKindFor(file) {
  return file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
}

// ── lexical resolution of the identifier `act` ────────────────────────────────
/** Names bound by a binding name (identifier or destructuring pattern). */
function bindingNames(name, out) {
  if (ts.isIdentifier(name)) out.push(name)
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) if (ts.isBindingElement(el)) bindingNames(el.name, out)
  }
}

/** Declarations of `act` made directly in this scope node (not in nested scopes). */
function declsInScope(scope, name) {
  const found = []
  const consider = (stmts) => {
    for (const st of stmts) {
      if (ts.isImportDeclaration(st)) {
        const c = st.importClause
        if (!c) continue
        const mod = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : ''
        if (c.name && c.name.text === name) found.push({ kind: ACT_MODULES.has(mod) ? 'react-default' : 'other' })
        const nb = c.namedBindings
        if (nb && ts.isNamespaceImport(nb) && nb.name.text === name) {
          found.push({ kind: ACT_MODULES.has(mod) ? 'react-namespace' : 'other' })
        } else if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            if (el.name.text !== name) continue
            found.push({ kind: ACT_MODULES.has(mod) && (el.propertyName ?? el.name).text === 'act' ? 'react-act' : 'other' })
          }
        }
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          const ids = []
          bindingNames(d.name, ids)
          if (ids.some((i) => i.text === name)) found.push({ kind: 'other' })
        }
      } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name?.text === name) {
        found.push({ kind: 'other' })
      }
    }
  }
  if (ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope)) consider(scope.statements)
  else if (ts.isCaseBlock(scope)) for (const c of scope.clauses) consider(c.statements)
  if (ts.isFunctionLike(scope)) {
    for (const p of scope.parameters) {
      const ids = []
      bindingNames(p.name, ids)
      if (ids.some((i) => i.text === name)) found.push({ kind: 'other' })
    }
  }
  if (ts.isCatchClause(scope) && scope.variableDeclaration) {
    const ids = []
    bindingNames(scope.variableDeclaration.name, ids)
    if (ids.some((i) => i.text === name)) found.push({ kind: 'other' })
  }
  if ((ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) && scope.initializer && ts.isVariableDeclarationList(scope.initializer)) {
    for (const d of scope.initializer.declarations) {
      const ids = []
      bindingNames(d.name, ids)
      if (ids.some((i) => i.text === name)) found.push({ kind: 'other' })
    }
  }
  return found
}

/** What does this identifier resolve to? 'react-act' | 'react-default' | 'react-namespace' | 'other' | 'global'. */
function resolve(id) {
  for (let n = id.parent; n; n = n.parent) {
    const hit = declsInScope(n, id.text)[0]
    if (hit) return hit.kind
  }
  return 'global'
}

// ── is the result awaited / returned? ─────────────────────────────────────────
const isTransparent = (n) =>
  ts.isParenthesizedExpression(n) ||
  ts.isAsExpression(n) ||
  ts.isNonNullExpression(n) ||
  ts.isTypeAssertionExpression(n) ||
  ts.isSatisfiesExpression(n)

function calleeName(call) {
  const e = call.expression
  if (ts.isIdentifier(e)) return e.text
  if (ts.isPropertyAccessExpression(e)) return e.name.text
  return ''
}

// Is this function handed straight to a callee that throws its callback's return value away (`xs.forEach(fn)`)?
function isDroppedCallback(fn) {
  const outer = fn.parent
  return ts.isCallExpression(outer) && outer.arguments.includes(fn) && DROPPING_CALLEES.has(calleeName(outer))
}

/** Walk up from the `act(…)` call: does its promise reach an `await` or a `return`? */
export function isHandled(call) {
  let node = call
  for (;;) {
    const p = node.parent
    if (!p) return false
    if (isTransparent(p)) { node = p; continue }
    if (ts.isAwaitExpression(p)) return true
    if (ts.isReturnStatement(p)) {
      // `xs.forEach((x) => { return act(…) })` — the same discarded value as the expression-bodied form below
      let fn = p.parent
      while (fn && !ts.isFunctionLike(fn)) fn = fn.parent
      return !(fn && isDroppedCallback(fn))
    }
    if (ts.isArrowFunction(p) && p.body === node) {
      // `xs.forEach((x) => act(…))` — the return value goes nowhere
      return !isDroppedCallback(p)
    }
    if (ts.isConditionalExpression(p) && p.condition !== node) { node = p; continue }
    if (ts.isBinaryExpression(p) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind)) { node = p; continue }
    if (ts.isArrayLiteralExpression(p)) { node = p; continue }
    if (ts.isPropertyAccessExpression(p) && p.expression === node) { node = p; continue } // .then / .catch / .rejects
    if (ts.isCallExpression(p)) {
      if (p.expression === node) { node = p; continue } // act().then(…)
      // expect(act(…)).rejects… and Promise.all([act(…)]) hand the promise on
      const nm = calleeName(p)
      const viaPromise = ts.isPropertyAccessExpression(p.expression) && ts.isIdentifier(p.expression.expression) && p.expression.expression.text === 'Promise' && AWAITING_CALLEES.has(nm)
      if (p.arguments.includes(node) && (nm === 'expect' || viaPromise)) { node = p; continue }
    }
    return false
  }
}

// ── the matcher ───────────────────────────────────────────────────────────────
/**
 * @param {string} text  source text
 * @param {string} fileName  used only to pick the parser (.tsx / .ts)
 * @returns {{ sites: number, hits: { line: number, col: number, kind: 'bare'|'no-reason', code: string }[] }}
 *   `sites` counts every React act call seen (handled or not) — the census.
 */
export function findBareActs(text, fileName) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindFor(fileName))
  const lines = text.split(/\r?\n/)
  const hits = []
  let sites = 0
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf))

  /** The opt-out comment on the line above the call's line or above its enclosing statement's first line. */
  const optOut = (call) => {
    const candidates = new Set([lineOf(call).line])
    for (let n = call; n; n = n.parent) {
      if (ts.isStatement(n) && !ts.isBlock(n)) { candidates.add(lineOf(n).line); break }
    }
    for (const l of candidates) {
      const m = OPT_OUT.exec(lines[l - 1] ?? '')
      if (m) return { reason: m[1].trim() }
    }
    return null
  }

  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const c = n.expression
      let isAct = false
      if (ts.isIdentifier(c) && c.text === 'act') {
        const r = resolve(c)
        isAct = r === 'react-act' || r === 'global'
      } else if (ts.isPropertyAccessExpression(c) && c.name.text === 'act' && ts.isIdentifier(c.expression)) {
        const r = resolve(c.expression)
        isAct = r === 'react-default' || r === 'react-namespace'
      }
      if (isAct) {
        sites++
        if (!isHandled(n)) {
          const o = optOut(n)
          const pos = lineOf(n)
          const base = { line: pos.line + 1, col: pos.character + 1, code: (lines[pos.line] ?? '').trim() }
          if (!o) hits.push({ ...base, kind: 'bare' })
          else if (!o.reason) hits.push({ ...base, kind: 'no-reason' })
        }
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  hits.sort((a, b) => a.line - b.line || a.col - b.col)
  return { sites, hits }
}

// ── scanning the tree ─────────────────────────────────────────────────────────
export const isScanned = (file) =>
  SOURCE_FILE.test(file) && !file.startsWith('e2e/') && (TEST_FILE.test(file) || TEST_DIR.test(file) || /^vitest\.setup[^/]*\.ts$/.test(file))

export function listTestFiles(cwd = process.cwd()) {
  const out = execFileSync('git', ['ls-files', '--', '*.ts', '*.tsx'], { cwd, encoding: 'utf8', maxBuffer: 1 << 26 })
  return out.split('\n').filter(Boolean).filter(isScanned)
}

/** Anti-blindness: one error string per directory whose scanned count is below its floor. */
export function floorErrors(files, sites) {
  const per = Object.fromEntries(Object.keys(DIR_FLOORS).map((d) => [d, 0]))
  for (const f of files) {
    const d = f.split('/')[0]
    if (d in per) per[d]++
  }
  const errs = Object.entries(DIR_FLOORS)
    .filter(([d, floor]) => per[d] < floor)
    .map(([d, floor]) => `${d}/: only ${per[d]} file(s) scanned (floor ${floor})`)
  if (sites < ACT_SITE_FLOOR) errs.push(`only ${sites} act() call site(s) recognised (floor ${ACT_SITE_FLOOR})`)
  return errs
}

/** Scan `files`. `scanned` counts files actually read; `missing` lists tracked-but-absent ones. */
export function scanTree(files, cwd = process.cwd()) {
  const hits = []
  const missing = []
  let sites = 0
  for (const file of files) {
    let text
    try {
      text = readFileSync(`${cwd}/${file}`, 'utf8')
    } catch (e) {
      if (e && e.code === 'ENOENT') { missing.push(file); continue }
      throw e
    }
    if (!/\bact\b/.test(text)) continue // cheap prefilter: nothing to parse
    const r = findBareActs(text, file)
    sites += r.sites
    for (const h of r.hits) hits.push({ file, ...h })
  }
  return { scanned: files.length - missing.length, sites, hits, missing }
}

// ── anti-blindness: does the matcher still bite? ──────────────────────────────
const SELF_TEST = `
import { act, render } from '@testing-library/react'
import * as RTL from '@testing-library/react'
it('a', async () => {
  act(() => { x() })
  await act(async () => { x() })
  const p = act(async () => { x() })
  await expect(act(async () => { x() })).rejects.toThrow()
  await Promise.all([act(async () => { x() }), act(async () => { y() })])
  // bare-act-ok: two clicks must land in one batch
  act(() => { x() })
  // bare-act-ok:
  act(() => { x() })
  RTL.act(() => { x() })
  xs.forEach((v) => act(() => { v() }))
  void act(async () => { x() })
  xs.forEach((v) => { return act(() => { v() }) })
})
const flush = () => act(async () => { await Promise.resolve() })
function helper() { return act(() => { x() }) }
function local(act) { act(() => { x() }) }
function shadow() { const act = (o) => o; act({ a: 1 }) }
// act(() => { decoy() })
const s = 'act(() => { decoy() })'
`
export function selfTest() {
  const { sites, hits } = findBareActs(SELF_TEST, 'self-test.tsx')
  const want = [
    [5, 'bare'],
    [7, 'bare'],
    [13, 'no-reason'],
    [14, 'bare'],
    [15, 'bare'],
    [16, 'bare'],
    [17, 'bare'],
  ]
  const ok = sites === 14 && hits.length === want.length && want.every(([line, kind], i) => hits[i].line === line && hits[i].kind === kind)
  return ok ? null : `expected ${JSON.stringify(want)} over 14 sites, got ${JSON.stringify(hits.map((g) => [g.line, g.kind]))} over ${sites}`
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
        'check-bare-act: SELF-TEST FAILED — the matcher is broken,',
        'so a clean run would prove nothing. Fix the scanner before trusting this guard.',
        `  ${broken}`,
      ],
    }
  }
  const { scanned, sites, hits, missing } = scanTree(files)
  if (!explicit) {
    const blind = floorErrors(files, sites)
    if (blind.length) {
      return {
        code: 2,
        out: [],
        err: [
          'check-bare-act: the scan is almost certainly blind.',
          ...blind.map((b) => `  ${b}`),
          'Fix the file listing, or lower the floors deliberately in the same commit that removed the files.',
        ],
      }
    }
  }
  const note = missing.length
    ? [`⚠ bare-act guard: skipped ${missing.length} tracked file(s) missing on disk: ${missing.join(', ')}`]
    : []
  if (hits.length === 0) {
    return { code: 0, out: [...note, `✓ bare-act guard: ${scanned} files scanned (${fmtCounts(files)}), ${sites} act() calls, none unawaited`], err: [] }
  }
  const err = [...note, `\n✗ bare-act guard: ${hits.length} unawaited act() site(s) in ${scanned} files\n`]
  for (const h of hits) {
    err.push(`  ${h.file}:${h.line}:${h.col}  [${h.kind === 'no-reason' ? 'opt-out without a reason' : 'unawaited'}]\n      ${h.code.slice(0, 120)}`)
  }
  err.push(`
A synchronous act() nobody awaits can drop a state update (React's sync act discards the rest of
its queue when a flush reads a thenable): a proven flake source.

Fix: ${HELP}
`)
  return { code: 1, out: [], err }
}

function main() {
  const explicit = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const { code, out, err } = run(explicit.length ? explicit : listTestFiles(), { explicit: explicit.length > 0 })
  for (const l of out) console.log(l)
  for (const l of err) console.error(l)
  process.exit(code)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
