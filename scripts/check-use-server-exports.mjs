#!/usr/bin/env node
// scripts/check-use-server-exports.mjs  —  `npm run lint:use-server-exports`
//
// A 'use server' file may export only async functions (plus erased declarations such as `export type X = …`).
// Next.js refuses to build, or builds a broken module, for anything else — and typecheck, lint and the unit tests
// notice none of it. Two incidents motivated this guard:
//   * a type RE-EXPORT (`export type { X }`, `export type { X } from '…'`, `export type * from '…'`,
//     `export { type X }`): Next's SWC server-action transform does not erase it. It emits a runtime binding, and the
//     build logs `ReferenceError: X is not defined` while "Collecting page data" yet still exits 0, so the damage
//     ships as permanent build noise (#1010; the SA payroll correction-requests branch hit it again in 95f63cbce).
//     Same class, documented at app/dashboard/admin/manhour/dmc/actions.ts (NOTE above checkDmcDrift) and
//     lib/dar/save-entry.ts (the comment after the imports).
//   * a non-async export (a constant, a sync helper, a class, an enum …): `next build` fails outright.
//
// Parsed with the TypeScript compiler API (like check-native-confirm.mjs), so a comment or string that merely
// contains `export type {` never matches. Needs the `typescript` package, so it runs in checks.yml (after `npm ci`).
//
// ── SCOPE ────────────────────────────────────────────────────────────────────
// File-level directive only: 'use server' / "use server" anywhere in the directive prologue (the leading run of
// string-literal statements — `'use strict'; 'use server'` counts, Next reads every leading directive). An inline
// function-level 'use server' (inside an async function body) is out of scope, and so is a file where the string
// comes after any other statement (it is then not a directive at all).
//
// ── ALLOWED ──────────────────────────────────────────────────────────────────
//   export async function f / export default async function [f]
//   export const x = async (…) => … / = async function …   (EVERY declarator must be async)
//   export const x = withRateLimit(…)  (ASYNC_WRAPPERS: Next checks call expressions at runtime, not at build)
//   export const x = y  where y is an async function declared earlier in the same file (an alias)
//   export type X = … / export interface X
//   overload signatures of an exported async function
//   export { foo } / export { foo as bar }  with NO `from`, not type-only, where every foo is an async function
//                 declared in the same file; likewise `export default foo` for such a foo
//   export { a } / export { default } / export { a as b } from '…'   a VALUE re-export: Next allows it and it cannot be
//                 checked syntactically (the target lives in another file). Pinned as safe by #1523.
// ── FLAGGED (file:line:col + a one-line reason) ──────────────────────────────
//   type re-exports, any form (kind 'type-export': `export type { X }`, `… from`, `export type * [as ns] from`;
//   kind 'type-specifier': `export { type X, y } from '…'` — one hit per statement, `y` alone is a value re-export),
//   non-async export function, export const/let/var of anything that is not an async function, export class,
//   export enum, export namespace, export default <non-async expression>, export = x, `export * from` /
//   `export * as ns from` (a value star re-export), and a local `export { x }` of a non-async or unknown binding.
//
// Anti-blindness: every run (a) self-tests the matcher on a fixture that must give exactly the hits listed there and
// none for its decoys, (b) fails if fewer files than DIR_FLOORS per directory, or fewer 'use server' files than
// USE_SERVER_FLOOR, were scanned. Exit 2 = the guard itself is broken / blind; exit 1 = findings; 0 = clean.
//
// Usage:
//   node scripts/check-use-server-exports.mjs            # scan tracked app/ components/ hooks/ lib/
//   node scripts/check-use-server-exports.mjs <file...>  # scan specific files (census floors skipped)
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

// Anti-blindness floors: scanned-file count per directory, and the number of 'use server' files found.
export const DIR_FLOORS = { app: 1413, components: 592, lib: 1178, hooks: 1 }
// ~80% of the 302 'use server' files found on 2026-10-19 (git grep of the directive in app/ lib/ components/).
export const USE_SERVER_FLOOR = 240
const SEARCH_DIRS = ['app', 'components', 'hooks', 'lib']
const SOURCE_FILE = /\.[cm]?[jt]sx?$/
const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/

const HELP =
  "A 'use server' file can only export async functions (Next.js), and must not re-export a type (SWC leaves a runtime\n" +
  "binding: the build logs \"ReferenceError: <Type> is not defined\" yet exits 0). Move the type / constant / helper to\n" +
  "a sibling module without the directive and import it where it is used (the consumer's own import), or declare the\n" +
  "type with `export type Foo = …` (see lib/dar/save-entry.ts)."

function scriptKindFor(file) {
  if (file.endsWith('x')) return file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.JSX
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

/** Strip parentheses and TS-only wrappers: `(async () => 1) as Fn`. */
function unwrap(node) {
  let n = node
  while (
    ts.isParenthesizedExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isTypeAssertionExpression(n) ||
    ts.isSatisfiesExpression(n)
  ) {
    n = n.expression
  }
  return n
}

const modifiersOf = (node) => (ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : [])
const hasModifier = (node, kind) => modifiersOf(node).some((m) => m.kind === kind)
const isAsyncFn = (node) =>
  !!node &&
  (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) &&
  hasModifier(node, ts.SyntaxKind.AsyncKeyword)

// Wrappers known to return an async function (lib/rate-limit/wrap.ts). Next.js only rejects an export it can prove is
// not a function from the syntax; a call expression is checked at runtime, and 30 server actions use this wrapper.
export const ASYNC_WRAPPERS = new Set(['withRateLimit'])

/**
 * Is this initialiser an async function: an async arrow / function expression, a call of a known async-returning
 * wrapper, or an alias (`const b = a`) of an async function declared earlier in the file (`known`)?
 */
function isAsyncInitializer(init, known) {
  if (!init) return false
  const e = unwrap(init)
  if (isAsyncFn(e)) return true
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) return ASYNC_WRAPPERS.has(e.expression.text)
  return ts.isIdentifier(e) && known.has(e.text)
}

/** Number of statements in the file's directive prologue (the leading run of string-literal statements). */
function prologueLength(sf) {
  let n = 0
  while (n < sf.statements.length && ts.isExpressionStatement(sf.statements[n]) && ts.isStringLiteral(sf.statements[n].expression)) n++
  return n
}

/** `'use server'` / `"use server"` anywhere in the directive prologue (`'use strict'; 'use server'` counts too — Next reads
 *  every leading directive). A string after any other statement is not a directive. */
function hasFileDirective(sf) {
  return sf.statements.slice(0, prologueLength(sf)).some((st) => st.expression.text === 'use server')
}

/** Names of async functions declared at the top level of the file (exported or not). */
function asyncTopLevelNames(sf) {
  const names = new Set()
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && hasModifier(st, ts.SyntaxKind.AsyncKeyword)) {
      names.add(st.name.text)
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && isAsyncInitializer(d.initializer, names)) names.add(d.name.text)
      }
    }
  }
  return names
}

/**
 * The one walker behind both public matchers. `kind` is 'type-export' / 'type-specifier' for the type re-export
 * family (what findTypeReExports reports) and 'non-async' for everything else.
 * @param {string} text  source text
 * @param {string} fileName  used only to pick the parser (.tsx / .ts / .js …)
 * @returns {{ useServer: boolean, violations: { line: number, col: number, kind: string, reason: string, code: string }[] }}
 */
function analyse(text, fileName) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindFor(fileName))
  if (!hasFileDirective(sf)) return { useServer: false, violations: [] }
  const lines = text.split(/\r?\n/)
  const asyncNames = asyncTopLevelNames(sf)
  const found = []
  const add = (node, reason, kind = 'non-async') => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    found.push({ line: pos.line + 1, col: pos.character + 1, kind, reason, code: (lines[pos.line] ?? '').trim() })
  }
  const quoted = (spec) => (spec && ts.isStringLiteral(spec) ? ` '${spec.text}'` : '')

  for (const st of sf.statements.slice(prologueLength(sf))) {
    if (ts.isExportDeclaration(st)) {
      const from = st.moduleSpecifier
      const clause = st.exportClause
      if (st.isTypeOnly) {
        // `export type { X }`, `export type { X } from '…'`, `export type * from '…'`, `export type * as ns from '…'`
        add(st, `type re-export${from ? ` from${quoted(from)}` : ''}: SWC leaves a runtime binding for it; import the type from its real home or declare it with \`export type X = …\``, 'type-export')
        continue
      }
      // `export { type X }`, `export { type X, y } from '…'` — one hit per statement, whatever the number of type specifiers
      if (clause && ts.isNamedExports(clause) && clause.elements.some((e) => e.isTypeOnly)) {
        add(st, `type-only specifier in \`export { … }\`${from ? ` from${quoted(from)}` : ''} leaves a runtime binding; import the type from its real home`, 'type-specifier')
      }
      if (from) {
        // a VALUE re-export of named bindings is allowed (cannot be checked syntactically); a star re-export is not
        if (!clause) add(st, `\`export * from${quoted(from)}\` re-exports everything; it cannot be checked, list async functions explicitly`)
        else if (ts.isNamespaceExport(clause)) add(st, `\`export * as ${clause.name.text} from${quoted(from)}\` exports a namespace object, not an async function`)
      } else if (clause && ts.isNamedExports(clause)) {
        for (const el of clause.elements) {
          if (el.isTypeOnly) continue // already reported above
          const local = (el.propertyName ?? el.name).text
          if (!asyncNames.has(local)) add(el, `\`export { ${local} }\`: ${local} is not an async function declared in this file`)
        }
      }
    } else if (ts.isExportAssignment(st)) {
      if (st.isExportEquals) {
        add(st, '`export =` is not allowed')
      } else {
        const e = unwrap(st.expression)
        const ok = isAsyncFn(e) || (ts.isIdentifier(e) && asyncNames.has(e.text))
        if (!ok) add(st, '`export default` must be an async function')
      }
    } else if (hasModifier(st, ts.SyntaxKind.ExportKeyword)) {
      if (ts.isFunctionDeclaration(st)) {
        const name = st.name?.text
        if (hasModifier(st, ts.SyntaxKind.AsyncKeyword)) continue
        // an overload signature (no body) of an exported async function is erased
        if (!st.body && name && asyncNames.has(name)) continue
        add(st, `exported function${name ? ` \`${name}\`` : ''} is not async`)
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && isAsyncInitializer(d.initializer, asyncNames)) continue
          const label = ts.isIdentifier(d.name) ? ` \`${d.name.text}\`` : ''
          add(d, `exported ${st.declarationList.flags & ts.NodeFlags.Const ? 'const' : 'variable'}${label} is not an async function`)
        }
      } else if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) {
        continue
      } else if (ts.isClassDeclaration(st)) {
        add(st, `exported class${st.name ? ` \`${st.name.text}\`` : ''} is not an async function`)
      } else if (ts.isEnumDeclaration(st)) {
        add(st, `exported enum \`${st.name.text}\` is not an async function`)
      } else if (ts.isModuleDeclaration(st)) {
        add(st, `exported namespace \`${st.name.text}\` is not an async function`)
      } else {
        add(st, 'this export is not an async function')
      }
    }
  }
  return { useServer: true, violations: found.sort((x, y) => x.line - y.line || x.col - y.col) }
}

/**
 * Every violation of the merged rule set (type re-exports AND non-async exports) in a 'use server' file.
 * @returns {{ line: number, col: number, kind: string, reason: string, code: string }[]}
 */
export function findUseServerViolations(text, fileName) {
  return analyse(text, fileName).violations
}

/**
 * Only the type re-export family (#1010): the narrower view of the same walker.
 * @returns {{ useServer: boolean, hits: { line: number, kind: 'type-export'|'type-specifier', code: string }[] }}
 */
export function findTypeReExports(text, fileName) {
  const { useServer, violations } = analyse(text, fileName)
  const hits = violations
    .filter((v) => v.kind === 'type-export' || v.kind === 'type-specifier')
    .map(({ line, kind, code }) => ({ line, kind, code }))
  return { useServer, hits }
}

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

/**
 * Anti-blindness: one error string per directory whose file count is below its floor and, when
 * `useServerFiles` is given, one if fewer 'use server' files were found than USE_SERVER_FLOOR.
 */
export function floorErrors(files, useServerFiles) {
  const per = Object.fromEntries(Object.keys(DIR_FLOORS).map((d) => [d, 0]))
  for (const f of files) {
    const d = f.split('/')[0]
    if (d in per) per[d]++
  }
  const errs = Object.entries(DIR_FLOORS)
    .filter(([d, floor]) => per[d] < floor)
    .map(([d, floor]) => `${d}/: only ${per[d]} file(s) scanned (floor ${floor})`)
  if (typeof useServerFiles === 'number' && useServerFiles < USE_SERVER_FLOOR) {
    errs.push(`only ${useServerFiles} 'use server' file(s) found (floor ${USE_SERVER_FLOOR})`)
  }
  return errs
}

/** Scan `files` (default: the tracked tree). `scanned` counts files actually read; `missing` lists tracked-but-absent ones. */
export function scanTree(files = listSourceFiles(), cwd = process.cwd()) {
  const hits = []
  const missing = []
  let useServerFiles = 0
  for (const file of files) {
    let text
    try {
      text = readFileSync(`${cwd}/${file}`, 'utf8')
    } catch (e) {
      // git ls-files lists a file that was deleted from the working tree but not yet committed.
      if (e && e.code === 'ENOENT') { missing.push(file); continue }
      throw e
    }
    if (!text.includes('use server')) continue // cheap prefilter: nothing to parse
    const r = analyse(text, file)
    if (r.useServer) useServerFiles++
    for (const h of r.violations) hits.push({ file, ...h })
  }
  return { scanned: files.length - missing.length, useServerFiles, hits, missing }
}

// ── anti-blindness: does the matcher still bite? ──────────────────────────────
// Both rule families in one fixture. Expected: type-export 3,4,5; type-specifier 6; non-async 11,12,13,14.
// Decoys that must NOT hit: types/interfaces, an async function, a value re-export, text in a comment or a string.
const SELF_TEST = `'use server'
import type { A } from './a'
export type { A }
export type { B } from './b'
export type * from './c'
export { type D, e } from './d'
export type Ok = { a: 1 }
export interface AlsoOk { a: 1 }
export async function act() {}
export { f } from './f'
export const n = 1
export class C {}
export function sync() {}
export * from './all'
// export type { Decoy }
const s = "export type { Decoy }"
`
const SELF_TEST_WANT = [[3, 'type-export'], [4, 'type-export'], [5, 'type-export'], [6, 'type-specifier'], [11, 'non-async'], [12, 'non-async'], [13, 'non-async'], [14, 'non-async']]
const SELF_TEST_CLIENT = `'use client'\nexport type { A } from './a'\nexport const n = 1\n`
const SELF_TEST_LATE = `import 'x'\n'use server'\nexport type { A } from './a'\nexport const n = 1\n` // a directive after an import is not a directive
export function selfTest() {
  const got = findUseServerViolations(SELF_TEST, 'self-test.ts')
  const ok =
    got.length === SELF_TEST_WANT.length &&
    SELF_TEST_WANT.every(([line, kind], i) => got[i].line === line && got[i].kind === kind)
  if (!ok) return `expected ${JSON.stringify(SELF_TEST_WANT)}, got ${JSON.stringify(got.map((g) => [g.line, g.kind]))}`
  const types = findTypeReExports(SELF_TEST, 'self-test.ts')
  if (!types.useServer || types.hits.length !== 4 || types.hits.some((h, i) => h.line !== SELF_TEST_WANT[i][0] || h.kind !== SELF_TEST_WANT[i][1])) {
    return 'findTypeReExports does not report exactly the four type re-exports'
  }
  // the directive must matter: the same text without it is out of scope
  if (findUseServerViolations(SELF_TEST.replace("'use server'", "'use client'"), 'self-test.ts').length) {
    return 'a file without the use server directive was flagged'
  }
  if (findUseServerViolations(SELF_TEST_CLIENT, 'self-test.tsx').length) return "a 'use client' file was flagged"
  if (findUseServerViolations(SELF_TEST_LATE, 'self-test.ts').length) return 'a directive after an import was treated as a directive'
  return null
}

const fmtCounts = (files) =>
  Object.keys(DIR_FLOORS)
    .map((d) => `${d} ${files.filter((f) => f.split('/')[0] === d).length}`)
    .join(', ')

/**
 * The whole run as data, so the exit-2 paths are testable without a subprocess.
 * @returns {{ code: 0|1|2, out: string[], err: string[] }}
 */
export function run(files, { explicit = false, cwd = process.cwd() } = {}) {
  const broken = selfTest()
  if (broken) {
    return {
      code: 2,
      out: [],
      err: [
        'check-use-server-exports: SELF-TEST FAILED — the matcher is broken,',
        'so a clean run would prove nothing. Fix the scanner before trusting this guard.',
        `  ${broken}`,
      ],
    }
  }
  const { scanned, useServerFiles, hits, missing } = scanTree(files, cwd)
  if (!explicit) {
    const blind = floorErrors(files, useServerFiles)
    if (blind.length) {
      return {
        code: 2,
        out: [],
        err: [
          'check-use-server-exports: the scan is almost certainly blind.',
          ...blind.map((b) => `  ${b}`),
          'Fix the file listing, or lower the floors deliberately in the same commit that removed the files.',
        ],
      }
    }
  }
  const note = missing.length
    ? [`⚠ use-server-exports guard: skipped ${missing.length} tracked file(s) missing on disk: ${missing.join(', ')}`]
    : []
  if (hits.length === 0) {
    return {
      code: 0,
      out: [...note, `✓ use-server-exports guard: ${scanned} files scanned (${fmtCounts(files)}), ${useServerFiles} 'use server' files, no non-async export or type re-export`],
      err: [],
    }
  }
  const err = [...note, `\n✗ use-server-exports guard: ${hits.length} violation(s) in 'use server' files\n`]
  for (const h of hits) err.push(`  ${h.file}:${h.line}:${h.col}  [${h.kind}] ${h.reason}\n      ${h.code.slice(0, 120)}`)
  err.push(`\n${HELP}\n`)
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
