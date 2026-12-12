#!/usr/bin/env node
// scripts/check-e2e-fixture-import.mjs  —  `npm run lint:e2e-fixture`
//
// Keeps every e2e test on the dup-window probe fixture (e2e/fixtures/test.ts). The fixture records every attempt
// whose streamed Suspense boundary rendered twice (the "element resolved to 2 elements" flake, #1387; report-only
// until #1452, then it fails the attempt again); a spec that imports `test` straight from @playwright/test silently
// opts out of that probe. The reporter
// (e2e/reporters/dup-summary.ts) catches the same thing at RUN time; this is the static counterpart.
//
// ── THE RULE, BY SOURCE (not by filename) ─────────────────────────────────────
// Under e2e/ — every .ts/.tsx/.js/.mjs/.cjs (+ .mts/.cts/.jsx), whatever its name; Playwright's chromium project
// does not restrict itself to *.spec.ts — and in the root playwright*.config.*:
//   * e2e/fixtures/test.ts is the ONLY module allowed a VALUE import of `@playwright/test` (or any
//     `@playwright/test/*` subpath). It is skipped.
//   * A Playwright config file (playwright*.config.*) may import only `defineConfig` / `devices` as values.
//   * Everywhere else every value form is flagged: named, aliased (`{ test as t }`), default, namespace,
//     side-effect (`import '@playwright/test'`), `import x = require(...)`, `export … from`, `require()`, and
//     dynamic `import()`.
//   * Type-only forms pass: `import type …`, `import { type X }` with no value specifier, `export type … from`,
//     and an `import('@playwright/test').Page` TYPE reference.
//   * `playwright/test` (the runner re-exported by the `playwright` package) is the same runner, so it is
//     treated like `@playwright/test`. The plain `playwright` library package (`import { webkit } from
//     'playwright'`, used by the tap-target .mjs probes) is not a test runner and stays allowed.
// Because @playwright/test is then the only other source of a `test`, any helper that registers tests derives
// from the fixture — helper registration needs no separate rule.
//
// ── ANTI-BLINDNESS ────────────────────────────────────────────────────────────
// Every run self-tests the matcher on a planted fixture that must yield exactly the expected hits (and none for its
// decoys), and fails with exit 2 if fewer than FLOOR files were scanned. Exit 2 = the guard itself is broken;
// exit 1 = findings.
//
// Needs the `typescript` package, so it runs in checks.yml (after `npm ci`) like native-confirm — static-guards.yml
// is dependency-free by contract.
//
// Usage:
//   node scripts/check-e2e-fixture-import.mjs            # scan the tracked e2e/ tree + root playwright*.config.*
//   node scripts/check-e2e-fixture-import.mjs <file...>  # scan specific files (census floor skipped)

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

/** Files scanned on 2026-10-09: 61 under e2e/ + playwright.config.ts. ~80%; raise as the suite grows. */
export const SCAN_FLOOR = 50
export const FIXTURE_FILE = 'e2e/fixtures/test.ts'
const SOURCE_FILE = /\.[cm]?[jt]sx?$/
const CONFIG_FILE = /(^|\/)playwright[^/]*\.config\.[cm]?[jt]s$/
const CONFIG_ALLOWED = new Set(['defineConfig', 'devices'])
const HELP = `import { test, expect } from the fixture instead (relative path to e2e/fixtures/test.ts) — it re-exports
@playwright/test and adds the dup-window probe. Type-only imports of @playwright/test may stay.`

/** Is this module specifier the Playwright test runner? */
export function isRunnerSpecifier(spec) {
  return (
    spec === '@playwright/test' ||
    spec.startsWith('@playwright/test/') ||
    spec === 'playwright/test' ||
    spec.startsWith('playwright/test/')
  )
}

const norm = (file) => file.split(path.sep).join('/').replace(/^\.\//, '')
export const isFixtureFile = (file) => norm(file) === FIXTURE_FILE
export const isConfigFile = (file) => CONFIG_FILE.test(norm(file))
export const isScanned = (file) => SOURCE_FILE.test(file) && (norm(file).startsWith('e2e/') || /^playwright[^/]*\.config\./.test(norm(file)))

function scriptKindFor(file) {
  if (file.endsWith('x')) return file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.JSX
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

const stringValue = (n) => (n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null)

/**
 * Value specifiers an import clause brings in: ['default'], ['*'], or the imported names of non-type specifiers.
 * Empty for a type-only import (`import type …`, `import { type A }`).
 */
function valueImportNames(clause) {
  if (!clause || clause.isTypeOnly) return []
  const names = []
  if (clause.name) names.push('default')
  const nb = clause.namedBindings
  if (nb && ts.isNamespaceImport(nb)) names.push('*')
  else if (nb) for (const el of nb.elements) if (!el.isTypeOnly) names.push((el.propertyName ?? el.name).text)
  return names
}

/**
 * Violations of the rule in one file.
 * @returns {{ line: number, col: number, kind: string, code: string }[]}
 */
export function findFixtureBypasses(text, fileName) {
  if (isFixtureFile(fileName)) return []
  const config = isConfigFile(fileName)
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindFor(fileName))
  const lines = text.split(/\r?\n/)
  const found = []
  const add = (node, kind) => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    found.push({ line: pos.line + 1, col: pos.character + 1, kind, code: (lines[pos.line] ?? '').trim() })
  }
  const visit = (n) => {
    if (ts.isImportDeclaration(n)) {
      const spec = stringValue(n.moduleSpecifier)
      if (spec !== null && isRunnerSpecifier(spec)) {
        if (!n.importClause) {
          add(n, 'side-effect-import')
        } else {
          const names = valueImportNames(n.importClause)
          if (config) {
            if (names.some((x) => !CONFIG_ALLOWED.has(x))) add(n, 'config-import')
          } else if (names.length) {
            add(n, names.includes('*') ? 'namespace-import' : names.includes('default') ? 'default-import' : 'import')
          }
        }
      }
    } else if (ts.isExportDeclaration(n)) {
      const spec = stringValue(n.moduleSpecifier)
      if (spec !== null && isRunnerSpecifier(spec)) {
        const typeOnly = n.isTypeOnly || (n.exportClause && ts.isNamedExports(n.exportClause) && n.exportClause.elements.every((e) => e.isTypeOnly))
        if (!typeOnly) add(n, 're-export')
      }
    } else if (ts.isImportEqualsDeclaration(n)) {
      const ref = n.moduleReference
      if (ts.isExternalModuleReference(ref) && !n.isTypeOnly) {
        const spec = stringValue(ref.expression)
        if (spec !== null && isRunnerSpecifier(spec)) add(n, 'import-equals')
      }
    } else if (ts.isCallExpression(n)) {
      const spec = n.arguments.length ? stringValue(n.arguments[0]) : null
      if (spec !== null && isRunnerSpecifier(spec)) {
        if (n.expression.kind === ts.SyntaxKind.ImportKeyword) add(n, 'dynamic-import')
        else if (ts.isIdentifier(n.expression) && n.expression.text === 'require') add(n, 'require')
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return found.sort((a, b) => a.line - b.line || a.col - b.col)
}

/** Tracked e2e/ sources plus the root Playwright configs. */
export function listScannedFiles(cwd = process.cwd()) {
  const out = execFileSync('git', ['ls-files', 'e2e', ':(glob)playwright*.config.*'], { cwd, encoding: 'utf8', maxBuffer: 1 << 26 })
  return out.split('\n').filter(Boolean).filter(isScanned)
}

export function scanTree(files = listScannedFiles(), cwd = process.cwd()) {
  const hits = []
  const missing = []
  for (const file of files) {
    let text
    try {
      text = readFileSync(`${cwd}/${file}`, 'utf8')
    } catch (e) {
      // git ls-files lists a file deleted from the working tree but not yet committed.
      if (e && e.code === 'ENOENT') { missing.push(file); continue }
      throw e
    }
    if (!text.includes('playwright/test')) continue // cheap prefilter: nothing to parse
    for (const h of findFixtureBypasses(text, file)) hits.push({ file, ...h })
  }
  return { scanned: files.length - missing.length, hits, missing }
}

// ── anti-blindness: does the matcher still bite? ──────────────────────────────
const SELF_TEST = `import { test } from '@playwright/test'
import { type Page } from '@playwright/test'
import { test as t } from '@playwright/test'
import * as pw from '@playwright/test/reporter'
import type { Locator } from '@playwright/test'
import { webkit } from 'playwright'
import '@playwright/test'
const a = require('@playwright/test')
const b = await import('@playwright/test')
export * from '@playwright/test'
export type { Page } from '@playwright/test'
// import { test } from '@playwright/test'
const c = "require('@playwright/test')"
type P = import('@playwright/test').Page
`
const SELF_TEST_WANT = [
  [1, 'import'],
  [3, 'import'],
  [4, 'namespace-import'],
  [7, 'side-effect-import'],
  [8, 'require'],
  [9, 'dynamic-import'],
  [10, 're-export'],
]
export function selfTest() {
  const got = findFixtureBypasses(SELF_TEST, 'e2e/self-test.spec.ts')
  const ok = got.length === SELF_TEST_WANT.length && SELF_TEST_WANT.every(([line, kind], i) => got[i].line === line && got[i].kind === kind)
  const fixtureSkipped = findFixtureBypasses(`import { test } from '@playwright/test'`, FIXTURE_FILE).length === 0
  const cfg = findFixtureBypasses(`import { defineConfig, devices } from '@playwright/test'\nimport { test } from '@playwright/test'`, 'playwright.config.ts')
  const cfgOk = cfg.length === 1 && cfg[0].line === 2 && cfg[0].kind === 'config-import'
  if (ok && fixtureSkipped && cfgOk) return null
  return `expected ${JSON.stringify(SELF_TEST_WANT)}, got ${JSON.stringify(got.map((g) => [g.line, g.kind]))}; fixture skipped=${fixtureSkipped}; config ok=${cfgOk}`
}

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
        'check-e2e-fixture-import: SELF-TEST FAILED — the matcher is broken,',
        'so a clean run would prove nothing. Fix the scanner before trusting this guard.',
        `  ${broken}`,
      ],
    }
  }
  if (!explicit && files.length < SCAN_FLOOR) {
    return {
      code: 2,
      out: [],
      err: [
        'check-e2e-fixture-import: the scan is almost certainly blind.',
        `  only ${files.length} file(s) scanned (floor ${SCAN_FLOOR})`,
        'Fix the file listing, or lower SCAN_FLOOR deliberately in the same commit that removed the files.',
      ],
    }
  }
  const { scanned, hits, missing } = scanTree(files)
  const note = missing.length ? [`⚠ e2e-fixture guard: skipped ${missing.length} tracked file(s) missing on disk: ${missing.join(', ')}`] : []
  if (hits.length === 0) {
    return { code: 0, out: [...note, `✓ e2e-fixture guard: ${scanned} files scanned, every test import goes through ${FIXTURE_FILE}`], err: [] }
  }
  const err = [...note, `\n✗ e2e-fixture guard: ${hits.length} direct @playwright/test import(s) in ${scanned} files\n`]
  for (const h of hits) err.push(`  ${h.file}:${h.line}:${h.col}  [${h.kind}]\n      ${h.code.slice(0, 120)}`)
  err.push(`
A test that does not run under the dup-window probe cannot fail on a streamed segment that rendered twice
(#1387), and e2e/reporters/dup-summary.ts fails the run for it anyway.

Fix: ${HELP}
`)
  return { code: 1, out: [], err }
}

function main() {
  const explicit = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const { code, out, err } = run(explicit.length ? explicit : listScannedFiles(), { explicit: explicit.length > 0 })
  for (const l of out) console.log(l)
  for (const l of err) console.error(l)
  process.exit(code)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
