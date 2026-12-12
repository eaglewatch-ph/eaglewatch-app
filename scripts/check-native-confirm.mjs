#!/usr/bin/env node
// scripts/check-native-confirm.mjs  —  `npm run lint:native-confirm`
//
// Blocks the browser's native confirm() dialog in app code. F6
// (docs/superpowers/plans/2026-10-06-f6-confirm-dialogs.md) replaced 76 of them
// with components/ConfirmActionDialog; this keeps them from creeping back.
//
// ── WHY NOT A GREP ────────────────────────────────────────────────────────────
// The tree legitimately contains local `function confirm()` definitions
// (PromoteGuardModal, GeocodingClient, AllStreamsDashboard, CellBulkBar,
// DetachmentBubblePicker, FixDqDialog) and a comment that says
// "confirm(". A regex either flags those or has to be told about each one, and
// a regex also misses `window['confirm']`, `window.confirm\n('x')` and
// `const c = window.confirm`. So this parses each file with the TypeScript
// compiler API: comments and strings are never call expressions, whitespace
// between callee and `(` is irrelevant, and a bare `confirm` is judged by
// whether a lexical binding is in scope.
//
// ── WHAT IS FLAGGED ───────────────────────────────────────────────────────────
//   bare          a CALL of the identifier `confirm` that resolves to NO lexical
//                 binding (so it can only be the global window.confirm)
//   value         the same unresolved identifier used as a VALUE, not called:
//                 `const ask = confirm`, `setTimeout(confirm)`, `(0, confirm)('x')`,
//                 an object shorthand `{ confirm }`. Consistent with the member
//                 form below, which is flagged uncalled too. Not flagged: the
//                 declaring name itself, property names (`x.confirm`, `{ confirm: 1 }`),
//                 type positions, import / export specifiers, JSX attribute names,
//                 labels, and any use that resolves to a local binding.
//   member        `window|globalThis|self .confirm` / `['confirm']`, called or
//                 not (`const c = window.confirm` is the same dialog, one hop away)
//   destructured  `const { confirm } = window` (also `{ confirm: ask }`, and the
//                 same from globalThis / self). That binding resolves lexically
//                 and would otherwise exempt every later bare call, so it is
//                 flagged at the destructuring instead.
// "The global object" above also means: an identifier bound DIRECTLY to it
// (`const w = window; w.confirm()`, through casts and alias-of-alias chains,
// honouring shadowing), `document.defaultView` / `window.document.defaultView`,
// and any of those as the source of a destructure. A class heritage clause is a
// VALUE position: `class A extends mixin(confirm)` is flagged like any other
// unresolved use (`implements` / interface `extends` stay type positions).
// A tracked file that is missing on disk (deleted, not yet committed) is skipped
// with a one-line note rather than crashing the run.
// A declaration of `confirm` as a function, variable, parameter, import, catch
// or loop variable, or class, in an enclosing scope makes a call resolve; a
// declaration inside a NESTED function does not cover the outer scope.
//
// ── ANTI-BLINDNESS ────────────────────────────────────────────────────────────
// A scanner that silently stops matching reports a clean run. So every run
// (a) self-tests the matcher on a fixture that must produce exactly the hits
// below and none for its decoys, and (b) fails if fewer files than DIR_FLOORS
// were scanned IN ANY ONE directory — a single total would let app/ mask a
// components/ that had dropped out of the listing. Exit 2 = the guard itself is
// broken; exit 1 = findings.
//
// Needs the `typescript` package, so it runs in checks.yml (after `npm ci`) —
// static-guards.yml is dependency-free by contract — and locally via
// `npm run lint:native-confirm`.
//
// Usage:
//   node scripts/check-native-confirm.mjs            # scan tracked app/ components/ hooks/ lib/
//   node scripts/check-native-confirm.mjs <file...>  # scan specific files (census floor skipped)

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { isGlobalObject, scopeDeclares, scriptKindFor } from './lib/ts-global-object.mjs'

// Per-directory census floors, ~80% of the files scanned on 2026-10-07
// (measured: app 1767, components 741, lib 1473, hooks 1; total 3982). Raise them
// as the tree grows; a drop below means the listing went blind. hooks/ holds a
// single file, so its floor is 1 — 80% of 1 rounds to 0, and a floor of 0 can
// never trip (the same reasoning as check-datetime-join's hooks floor).
export const DIR_FLOORS = { app: 1413, components: 592, lib: 1178, hooks: 1 }
const SEARCH_DIRS = ['app', 'components', 'hooks', 'lib']
const SOURCE_FILE = /\.[cm]?[jt]sx?$/
const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/

const HELP =
  'use components/ConfirmActionDialog instead'

// ── AST helpers (global-object resolution: scripts/lib/ts-global-object.mjs) ─────

/** Walk up from the identifier through every enclosing scope. */
function resolvesLexically(id) {
  for (let n = id.parent; n; n = n.parent) {
    if (scopeDeclares(n, 'confirm')) return true
  }
  return false
}

const isConfirmKey = (node) =>
  node &&
  ((ts.isIdentifier(node) && node.text === 'confirm') ||
    ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === 'confirm'))

/** `{ confirm }` / `{ confirm: ask }` taken directly from window | globalThis | self. */
function isDestructureFromGlobal(el) {
  if (!ts.isBindingElement(el) || !ts.isObjectBindingPattern(el.parent)) return false
  const key = el.propertyName ?? el.name
  if (!isConfirmKey(key)) return false
  const owner = el.parent.parent
  return (
    (ts.isVariableDeclaration(owner) || ts.isParameter(owner)) &&
    !!owner.initializer &&
    isGlobalObject(owner.initializer)
  )
}

/** Is this identifier the callee of a call, through parens / casts? */
function isCallee(id) {
  let n = id
  while (
    ts.isParenthesizedExpression(n.parent) ||
    ts.isAsExpression(n.parent) ||
    ts.isNonNullExpression(n.parent) ||
    ts.isTypeAssertionExpression(n.parent) ||
    ts.isSatisfiesExpression(n.parent)
  ) {
    n = n.parent
  }
  return ts.isCallExpression(n.parent) && n.parent.expression === n
}

const isClassExtends = (n) =>
  ts.isHeritageClause(n.parent) && n.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(n.parent.parent)

/**
 * Is this `confirm` identifier a READ of a variable, as opposed to a declaring
 * name, a property / attribute / label name, a specifier, or a type?
 * A shorthand `{ confirm }` in an object LITERAL is a read (its name is the reference).
 */
function isValueReference(id) {
  const p = id.parent
  if (ts.isShorthandPropertyAssignment(p) && p.name === id) return true
  if (p.name === id) return false // declaring name, `x.confirm`, key, JSX attribute name, specifier
  if (p.propertyName === id) return false // `{ confirm: x }` binding key, `import { confirm as x }`
  if (p.label === id) return false
  if (ts.isJsxOpeningElement(p) || ts.isJsxClosingElement(p) || ts.isJsxSelfClosingElement(p)) {
    if (p.tagName === id) return false
  }
  for (let n = p; n; n = n.parent) {
    // `class A extends mixin(confirm)` is parsed as an ExpressionWithTypeArguments, which isTypeNode()
    // reports as a type — but a class `extends` clause is evaluated, so it is a value position.
    if (ts.isExpressionWithTypeArguments(n) && isClassExtends(n)) continue
    if (ts.isTypeNode(n)) return false // `typeof confirm` type, qualified names
  }
  return true
}

// ── the matcher ───────────────────────────────────────────────────────────────
/**
 * @param {string} text  source text
 * @param {string} fileName  used only to pick the parser (.tsx / .ts / .js …)
 * @returns {{ line: number, col: number, kind: 'bare'|'value'|'member'|'destructured', code: string }[]}
 */
export function findNativeConfirms(text, fileName) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindFor(fileName))
  const lines = text.split(/\r?\n/)
  const found = []
  const add = (node, kind) => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    found.push({
      line: pos.line + 1,
      col: pos.character + 1,
      kind,
      code: (lines[pos.line] ?? '').trim(),
    })
  }
  const visit = (n) => {
    if (ts.isIdentifier(n)) {
      if (n.text === 'confirm' && isValueReference(n) && !resolvesLexically(n)) {
        add(n, isCallee(n) ? 'bare' : 'value')
      }
    } else if (ts.isPropertyAccessExpression(n)) {
      if (n.name.text === 'confirm' && isGlobalObject(n.expression)) add(n, 'member')
    } else if (ts.isElementAccessExpression(n)) {
      if (isConfirmKey(n.argumentExpression) && isGlobalObject(n.expression)) add(n, 'member')
    } else if (ts.isBindingElement(n)) {
      if (isDestructureFromGlobal(n)) add(n, 'destructured')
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
  const out = execFileSync('git', ['ls-files', ...SEARCH_DIRS], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  })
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
    if (!text.includes('confirm')) continue // cheap prefilter: nothing to parse
    for (const h of findNativeConfirms(text, file)) hits.push({ file, ...h })
  }
  return { scanned: files.length - missing.length, hits, missing }
}

// ── anti-blindness: does the matcher still bite? ──────────────────────────────
const SELF_TEST = `
function Local() { function confirm() {} return confirm() }
export const a = () => confirm('1')
export const b = () => window.confirm('2')
const { confirm: c } = globalThis
// confirm('decoy')
const w = window
export const d = () => w.confirm('6')
export const e = () => document.defaultView.confirm('7')
class K extends mixin(confirm) {}
`
export function selfTest() {
  const got = findNativeConfirms(SELF_TEST, 'self-test.tsx')
  const want = [
    [3, 'bare'],
    [4, 'member'],
    [5, 'destructured'],
    [8, 'member'],
    [9, 'member'],
    [10, 'value'],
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
        'check-native-confirm: SELF-TEST FAILED — the matcher is broken,',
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
          'check-native-confirm: the scan is almost certainly blind.',
          ...blind.map((b) => `  ${b}`),
          'Fix the file listing, or lower DIR_FLOORS deliberately in the same commit that removed the files.',
        ],
      }
    }
  }
  const { scanned, hits, missing } = scanTree(files)
  const note = missing.length
    ? [`⚠ native-confirm guard: skipped ${missing.length} tracked file(s) missing on disk: ${missing.join(', ')}`]
    : []
  if (hits.length === 0) {
    return { code: 0, out: [...note, `✓ native-confirm guard: ${scanned} files scanned (${fmtCounts(files)}), no native confirm()`], err: [] }
  }
  const err = [...note, `\n✗ native-confirm guard: ${hits.length} native confirm() site(s) in ${scanned} files\n`]
  for (const h of hits) err.push(`  ${h.file}:${h.line}:${h.col}  [${h.kind}]\n      ${h.code.slice(0, 120)}`)
  err.push(`
The browser's native confirm() cannot be styled, is blocked in some embedded
browsers, and cannot show a pending state while the action runs.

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
