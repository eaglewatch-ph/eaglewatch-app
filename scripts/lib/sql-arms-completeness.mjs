// Is SQL_ARMS_DEP_GLOBS (scripts/lib/sql-arms-deps.mjs) COMPLETE? — the checker behind
// scripts/__tests__/sql-arms-deps-completeness.test.ts. TEST INFRASTRUCTURE: nothing the runner or a spec imports may
// import this file (it would have to be added to the dependency list, and it is not an input of the arms). It IS an input of the
// local result cache: the cache's tracer (scripts/lib/sql-arms-trace-child.mjs) runs it, so it is in CACHE_SHARED_INPUTS.
//
// WHY. The local full verify skips `sql-arms` (51 specs against throwaway Postgres containers, 10-30 min) when no changed
// file is on the list. That is only safe if the list covers EVERY repo file the runner and the specs read. This module
// finds those files two ways and asserts each one is covered, exists, and (for anything it cannot reason about) fails:
//
//   DYNAMIC (specs). Every spec module is imported in-process with recording wrappers on the fs readers, then
//   `syncBuiltinESMExports()` so `import { readFileSync } from 'node:fs'` sees the wrapper (verified under vitest). Importing
//   a spec only builds an object of strings, so this runs no Docker. `default.payloadFrom.file`, which the RUNNER reads,
//   is collected too.
//
//   The default export is then checked to be PLAIN DATA (strings, numbers, booleans, null, plain objects, arrays): the
//   runner consumes it lazily, at run time (spec.fixture, spec.template, arm.setup / payload / inject / check, arm.race), so
//   a getter or a function in it could read a file the recorder is no longer watching.
//
//   STATIC (everything else). Source is parsed with the TypeScript parser and NEVER executed — the runner runs its whole
//   job at module scope. Relative imports are walked transitively (spec -> helper -> helper; runner -> libs); each imported
//   file is itself a dependency. .json is a data leaf; .mjs/.js/.cjs and the type-stripped .ts/.mts/.cts (Node 24 imports
//   them) are parsed and walked; any other extension is a problem. The runner and its libs may only use the fs shapes in
//   KNOWN_RUNNER_FS, and each entry there must match exactly one call site.
//
// HOST-PARITY CONTRACT. The pipeline accepts GitHub's `SQL arms` run as the proof for a PR's arms at the final gate instead of
// re-running them on the Mac (plan docs/superpowers/plans/2026-10-20-sql-arms-ci-proof.md). That is only sound if a spec and its
// helpers behave the same on both hosts: CI is x86_64 Linux in UTC, the Mac is arm64 in Asia/Manila. So a spec or helper may not
// key on the host: no process.platform / arch / version(s) / release / getuid / geteuid / getgid / getegid / execPath / pid /
// ppid / title / config / cwd(), no `os` member but os.tmpdir() (the read recorder allows only that), no navigator, no
// .resolvedOptions() / .getTimezoneOffset() / toLocale*String(), and no SQL text that asks the server about its host
// (version(), current_setting of TimeZone / server_version / lc_* / server_encoding / data_directory, SHOW of those, pg_settings,
// inet_server_addr(), pg_postmaster_start_time()). Each is reported as a problem (HOST_PROCESS_MEMBERS, HOST_METHODS,
// HOST_SQL_PROBES; HOST_SQL_ALLOW is the narrow, per-file, reasoned exception list).
//   ENFORCEMENT lives ONLY in scripts/__tests__/sql-arms-deps-completeness.test.ts, which runs inside the required
//   "Typecheck + Vitest" check on every PR. verify-sql-arms.mjs does not run this checker. So that test must stay UNCONDITIONAL
//   (no CI skip, no skipIf) and must not move out of that check, or the contract is unenforced and accepting CI's SQL arms
//   run becomes unsound.
//   RESIDUAL (honest): this blocks ACCIDENTAL host keying through the obvious channels; it is not a proof. A deliberately
//   obfuscated probe (a computed SQL string, a value smuggled through a file read the checker allows) gets past it — the same
//   residual the process.env ban lives with. Specs are reviewed code.
//
// FAIL CLOSED. Anything this cannot account for is a problem, not a pass: an external (npm) import, an fs call other than
// a plain read of a path the recorder sees (readdir, stat, streams, handles ...), `process.env`, `require`, a dynamic
// `import()` of a computed path, a read outside the repo (os.tmpdir() excepted), a read call that never ran while the
// specs were imported, a path that is not covered, a path that does not exist.

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { builtinModules, syncBuiltinESMExports } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { types as utilTypes } from 'node:util'
import ts from 'typescript'

// Our own reads must not be recorded by our own wrappers.
const realReadFileSync = fs.readFileSync
const realExistsSync = fs.existsSync
const realReaddirSync = fs.readdirSync

export const DEFAULT_SPEC_DIR = 'scripts/sql-arms'
export const DEFAULT_RUNNER_ENTRY = 'scripts/verify-sql-arms.mjs'

const HOST_PARITY = "GitHub's SQL arms run stands in for the Mac's, so a spec must behave identically on both (header of scripts/lib/sql-arms-completeness.mjs)"
const FIX = 'update SQL_ARMS_DEP_GLOBS in scripts/lib/sql-arms-deps.mjs and scripts/__tests__/sql-arms-deps-completeness.test.ts'

// The ONLY fs uses the runner and its libs may contain (matched by file, enclosing function, member and first-argument
// text). Anything else is a new input nobody has classified yet. Each entry must match EXACTLY ONE call site, and each call
// site exactly one entry: a second read that happens to reuse the argument text (`readFileSync(file)`) is not covered by
// the entry written for the first. When two sites share file, function, member and first argument (two `renameSync(moved, ...)`
// inside arrows), an entry may add `arg2`, the second argument's text, to tell them apart; without it the entry matches both and
// the exactly-one rule below reports it.
export const KNOWN_RUNNER_FS = Object.freeze([
  // `--all`: lists scripts/sql-arms (SPEC_DIR is asserted below to be that directory).
  { file: 'scripts/verify-sql-arms.mjs', fn: '(module)', member: 'readdirSync', arg: 'SPEC_DIR' },
  // payloadFrom(): reads spec.payloadFrom.file — collected from each spec's default export.
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'payloadFrom', member: 'readFileSync', arg: 'file' },
  // The attempt ledger (scripts/lib/sql-arms-attempts.mjs): every fs use below is its own bookkeeping under the cache dir
  // (records, state.json, quarantine/, the locks dir), never a file an arm reads, so none of it is a sql-arms input.
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'writeAtomic', member: 'openSync', arg: 'tmp' },
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'writeAtomic', member: 'writeSync', arg: 'fd' },
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'writeAtomic', member: 'fsyncSync', arg: 'fd' },
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'writeAtomic', member: 'closeSync', arg: 'fd' },
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'writeAtomic', member: 'renameSync', arg: 'tmp' },
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'readJson', member: 'readFileSync', arg: 'file' },
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'fileExists', member: 'existsSync', arg: 'file' },
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'ensureDir', member: 'mkdirSync', arg: 'dir' },
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'removeFile', member: 'rmSync', arg: 'file' },
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'moveFile', member: 'renameSync', arg: 'from' },
  { file: 'scripts/lib/sql-arms-attempts.mjs', fn: 'listDir', member: 'readdirSync', arg: 'dir' },
  // `--all --skip-frozen`: an existence check of the frozen-proof registry's own paths (scripts/lib/sql-arms-frozen.mjs). It reads
  // no content and only turns a stale registry into exit 2; the files it names are inputs of the SKIP rule, not of any arm.
  { file: 'scripts/lib/sql-arms-frozen.mjs', fn: 'fileExists', member: 'existsSync', arg: 'abs' },
  // Priority tickets (scripts/lib/sql-arms-slots.mjs, short-job priority): queue bookkeeping in <lockDir>/sqlarms-priority/ — a
  // ticket per waiting short run (write, list, read, remove). Like the lock directory itself, never a file an arm reads.
  { file: 'scripts/lib/sql-arms-slots.mjs', fn: 'writeTicketFile', member: 'mkdirSync', arg: 'dir' },
  { file: 'scripts/lib/sql-arms-slots.mjs', fn: 'writeTicketFile', member: 'writeFileSync', arg: 'tmp' },
  { file: 'scripts/lib/sql-arms-slots.mjs', fn: 'writeTicketFile', member: 'renameSync', arg: 'tmp' },
  { file: 'scripts/lib/sql-arms-slots.mjs', fn: 'readTicketFiles', member: 'readdirSync', arg: 'dir' },
  { file: 'scripts/lib/sql-arms-slots.mjs', fn: 'readTicketFiles', member: 'readFileSync', arg: 'file' },
  { file: 'scripts/lib/sql-arms-slots.mjs', fn: 'unlinkTicket', member: 'unlinkSync', arg: 'file' },
  // `--all` takes a machine-wide slot (scripts/lib/sql-arms-slots.mjs, #1467) through the pipeline lock library. Every fs
  // use there is the lock's own bookkeeping under its state directory (the machine id, a slot's lock dir and owner.json),
  // never a file the arms read, so none of it is a sql-arms input.
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'readMachineIdFile', member: 'readFileSync', arg: 'file' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'machineId', member: 'mkdirSync', arg: 'stateDir' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'machineId', member: 'writeFileSync', arg: 'file' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'readOwner', member: 'readFileSync', arg: "path.join(dirPath, 'owner.json')" },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'assess', member: 'statSync', arg: 'lockPath' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: '(anonymous)', member: 'renameSync', arg: 'p' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'removeQuietly', member: 'rmSync', arg: 'p' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'tryMkdir', member: 'mkdirSync', arg: 'p' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: '(anonymous)', member: 'unlinkSync', arg: 'tmp' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'publishOwner', member: 'writeFileSync', arg: 'tmp' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'publishOwner', member: 'linkSync', arg: 'tmp' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: '(anonymous)', member: 'renameSync', arg: 'tmp' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'publishOwner', member: 'rmdirSync', arg: 'dirPath' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: '(anonymous)', member: 'unlinkSync', arg: "path.join(dirPath, 'owner.json')" },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: '(anonymous)', member: 'rmdirSync', arg: 'dirPath' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'breakGuard', member: 'statSync', arg: 'guard' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'breakGuard', member: 'statSync', arg: 'moved' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: '(anonymous)', member: 'renameSync', arg: 'moved', arg2: 'guard' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'tryAcquire', member: 'mkdirSync', arg: 'dir' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: '(anonymous)', member: 'renameSync', arg: 'moved', arg2: 'lockPath' },
  // Owner recovery (clearUnheld and its helpers): identity checks of a lock folder (stat, lstat of its owner.json) and putting a
  // moved-aside one back. Lock bookkeeping under the state directory, never a file an arm reads.
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'isFreshUnfinished', member: 'lstatSync', arg: "path.join(lockPath, 'owner.json')" },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'sameLock', member: 'statSync', arg: 'lockPath' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'clearUnheld', member: 'statSync', arg: 'lockPath' },
  { file: 'scripts/pipeline/lib/locks.mjs', fn: 'inspect', member: 'statSync', arg: 'lockPath' },
])
// The one computed `import()` the runner may have: it loads the spec file it was handed (scripts/sql-arms/*.mjs).
export const KNOWN_RUNNER_DYNAMIC_IMPORTS = Object.freeze([
  { file: 'scripts/verify-sql-arms.mjs', expr: 'path.resolve(specPath)' },
])
// Read calls in a module a spec imports that belong to that module's OWN command line, never to a spec: they sit inside
// an `if (import.meta.url === pathToFileURL(process.argv[1]).href)` block (checked: `cliGuard` below), so importing the
// module — all a spec does — never runs them, and they read the path typed on the command line, not a repo input.
// Without an entry such a site is a "read call that never ran" problem. Same shape and the same exactly-one-call-site
// rule as KNOWN_RUNNER_FS; the module itself is still a dependency (it is imported), so editing it still runs the arms.
export const KNOWN_SPEC_CLI_READS = Object.freeze([
  // `node scripts/rls-admin-tier/dry-run-wrap.mjs <migration.sql>` (docs/rls/README.md) reads its argv[2].
  { file: 'scripts/rls-admin-tier/dry-run-wrap.mjs', fn: '(module)', member: 'readFileSync', arg: 'file' },
  // `node scripts/rls-admin-tier/check-unit-template.mjs <file.sql> [...]` (docs/rls/README.md) reads each argv file.
  { file: 'scripts/rls-admin-tier/check-unit-template.mjs', fn: '(module)', member: 'readFileSync', arg: 'f' },
])

// Builtins a spec or spec helper may import. Not child_process / worker_threads / vm / module / net / http: those can
// reach files or processes this checker cannot see.
const SPEC_BUILTINS = new Set(['fs', 'fs/promises', 'path', 'os', 'url', 'crypto', 'util', 'assert', 'assert/strict', 'process'])

// HOST PARITY (see the header): what a spec or helper may not key on. `process.*` members that differ between CI (x86_64 Linux,
// UTC) and a developer Mac (arm64, Asia/Manila), or between any two runs. process.argv stays allowed (the CLI guard reads it);
// process.env has its own report (envUses).
const HOST_PROCESS_MEMBERS = new Set([
  'platform', 'arch', 'version', 'versions', 'release', 'getuid', 'geteuid', 'getgid', 'getegid', 'execPath', 'pid', 'ppid', 'title', 'config', 'cwd',
])
// Methods whose answer depends on the host's time zone or locale (Intl.DateTimeFormat().resolvedOptions() included).
const HOST_METHODS = new Set(['resolvedOptions', 'getTimezoneOffset', 'toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'])
const HOST_OS_ALLOWED = new Set(['tmpdir'])

// Host probes in SQL text, which the AST cannot see (the SQL is just a string). Matched against every string / template-literal
// piece of a spec or helper, case-insensitively, whatever the quoting (`'x'`, `"x"`, `$$x$$`, `E'x'`).
const HOST_SQL_PROBES = Object.freeze([
  /(?<!\w)version\s*\(\s*\)/i,
  /\bcurrent_setting\s*\(\s*(?:E|U&)?\s*(?:'|"|\$[A-Za-z_]*\$)?\s*(?:time\s*zone|server_version(?:_num)?|lc_\w+|server_encoding|data_directory)\b/i,
  /\bshow\s+(?:time\s+zone|server_version(?:_num)?|lc_\w+|server_encoding|data_directory)\b/i,
  /\bpg_settings\b/i,
  /\binet_server_(?:addr|port)\s*\(/i,
  /\bpg_postmaster_start_time\s*\(/i,
])
// A legitimate host-probe string in a spec or helper, allowlisted NARROWLY: by file, and by the exact matched text. Needs a reason.
export const HOST_SQL_ALLOW = Object.freeze([
  // catalogSql() is the capture query `generate-batch.mjs --print-sql` prints for a human to run against prod; it stamps the dump
  // with the server version as metadata. No spec runs it (it is imported by specs only for the batch's other exports), so the
  // string never reaches an arm's database and cannot make a spec's verdict depend on the host.
  { file: 'scripts/rls-admin-tier/batch-lib.mjs', probe: "current_setting('server_version", reason: 'catalog-capture metadata stamp, never executed by an arm' },
])
/** The host probes in one piece of SQL text (the matched text of each). */
export function hostSqlProbes(text) {
  const out = []
  for (const re of HOST_SQL_PROBES) {
    const m = re.exec(text)
    if (m) out.push(m[0].replace(/\s+/g, ' ').trim())
  }
  return out
}

// Node 24 imports these by type stripping, so a spec can import a .ts helper; it is parsed like a .js one.
const TS_EXTENSIONS = new Set(['.ts', '.mts', '.cts'])
const JS_EXTENSIONS = new Set(['.mjs', '.js', '.cjs'])

const FS_MODULES = new Set(['fs', 'fs/promises'])
const stripNode = (s) => (s.startsWith('node:') ? s.slice(5) : s)
const isBuiltin = (s) => s.startsWith('node:') || builtinModules.includes(s)
const posix = (p) => p.split(path.sep).join('/')
const lineOf = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

// What a spec/helper may do with fs: plain reads whose path the recorder sees.
const SPEC_READ_MEMBERS = new Set(['readFileSync', 'readFile', 'promises.readFile'])

/**
 * Parse one source file (never executes it).
 * @param {string} text
 * @param {string} fileName
 */
export function analyzeSource(text, fileName) {
  const scriptKind = TS_EXTENSIONS.has(path.extname(fileName).toLowerCase()) ? ts.ScriptKind.TS : ts.ScriptKind.JS
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind)
  /** @type {{ specifier: string | null, expr?: string, line: number }[]} */
  const imports = []
  /** @type {{ member: string, argText: string, line: number, call: boolean, fn: string }[]} */
  const fsUses = []
  /** @type {{ what: string, line: number }[]} */
  const forbidden = []
  const envUses = []
  /** @type {{ what: string, line: number }[]} host-dependent inputs (see HOST PARITY in the header) */
  const hostUses = []
  /** @type {{ text: string, line: number }[]} every string / template-literal piece, for the SQL host-probe scan */
  const strings = []
  const osBindings = new Set()
  // Every name that stands for the process object: the global, a default / namespace import of (node:)process, and (below) a plain alias of any of them.
  const processNames = new Set(['process'])
  /** @type {Map<string, { kind: 'ns' | 'named', member?: string, promisesModule: boolean }>} */
  const fsBindings = new Map()

  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const mod = st.moduleSpecifier.text
      imports.push({ specifier: mod, line: lineOf(sf, st) })
      const c0 = st.importClause
      if (stripNode(mod) === 'os' && c0) {
        if (c0.name) osBindings.add(c0.name.text)
        if (c0.namedBindings && ts.isNamespaceImport(c0.namedBindings)) osBindings.add(c0.namedBindings.name.text)
        if (c0.namedBindings && ts.isNamedImports(c0.namedBindings)) {
          for (const el of c0.namedBindings.elements) {
            const n = (el.propertyName ?? el.name).text
            if (!HOST_OS_ALLOWED.has(n)) hostUses.push({ what: `os.${n} (named import)`, line: lineOf(sf, el) })
          }
        }
      }
      if (stripNode(mod) === 'process' && c0) {
        if (c0.name) processNames.add(c0.name.text)
        if (c0.namedBindings && ts.isNamespaceImport(c0.namedBindings)) processNames.add(c0.namedBindings.name.text)
      }
      if (stripNode(mod) === 'process' && c0?.namedBindings && ts.isNamedImports(c0.namedBindings)) {
        for (const el of c0.namedBindings.elements) {
          const n = (el.propertyName ?? el.name).text
          if (HOST_PROCESS_MEMBERS.has(n)) hostUses.push({ what: `process.${n} (named import)`, line: lineOf(sf, el) })
        }
      }
      if (FS_MODULES.has(stripNode(mod))) {
        const promisesModule = stripNode(mod) === 'fs/promises'
        const c = st.importClause
        if (c?.name) fsBindings.set(c.name.text, { kind: 'ns', promisesModule })
        if (c?.namedBindings && ts.isNamespaceImport(c.namedBindings)) fsBindings.set(c.namedBindings.name.text, { kind: 'ns', promisesModule })
        if (c?.namedBindings && ts.isNamedImports(c.namedBindings)) {
          for (const el of c.namedBindings.elements) {
            fsBindings.set(el.name.text, { kind: 'named', member: (el.propertyName ?? el.name).text, promisesModule })
          }
        }
      }
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      imports.push({ specifier: st.moduleSpecifier.text, line: lineOf(sf, st) })
      if (stripNode(st.moduleSpecifier.text) === 'os') hostUses.push({ what: `export from '${st.moduleSpecifier.text}'`, line: lineOf(sf, st) })
    }
  }

  // `const p = process` / `const q = p` (to a fixed point): the alias is a process binding too.
  for (let grew = true; grew;) {
    grew = false
    const scan = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isIdentifier(node.initializer) &&
        processNames.has(node.initializer.text) && !processNames.has(node.name.text)) {
        processNames.add(node.name.text)
        grew = true
      }
      ts.forEachChild(node, scan)
    }
    scan(sf)
  }

  const visit = (node) => {
    if (ts.isImportDeclaration(node)) return // handled above; its identifiers are not uses
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const a = node.arguments[0]
        if (a && ts.isStringLiteralLike(a)) {
          imports.push({ specifier: a.text, line: lineOf(sf, node) })
          if (stripNode(a.text) === 'os') hostUses.push({ what: `import('${a.text}')`, line: lineOf(sf, node) })
        }
        else imports.push({ specifier: null, expr: a ? a.getText(sf) : '', line: lineOf(sf, node) })
      } else if (ts.isIdentifier(node.expression) && (node.expression.text === 'require' || node.expression.text === 'eval')) {
        forbidden.push({ what: `${node.expression.text}()`, line: lineOf(sf, node) })
      }
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
      forbidden.push({ what: 'new Function()', line: lineOf(sf, node) })
    }
    if (ts.isIdentifier(node) && node.text === 'createRequire') forbidden.push({ what: 'createRequire', line: lineOf(sf, node) })
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && processNames.has(node.expression.text)) {
      if (node.name.text === 'env') envUses.push({ line: lineOf(sf, node) })
      if (node.name.text === 'chdir') forbidden.push({ what: 'process.chdir', line: lineOf(sf, node) })
      if (HOST_PROCESS_MEMBERS.has(node.name.text)) hostUses.push({ what: `process.${node.name.text}`, line: lineOf(sf, node) })
    }
    // process['platform'] / process[key]
    if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && processNames.has(node.expression.text)) {
      const a = node.argumentExpression
      if (ts.isStringLiteralLike(a)) {
        if (HOST_PROCESS_MEMBERS.has(a.text)) hostUses.push({ what: `process.${a.text}`, line: lineOf(sf, node) })
      } else hostUses.push({ what: 'process[<computed>]', line: lineOf(sf, node) })
    }
    // const { platform } = process
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.initializer) && processNames.has(node.initializer.text) && ts.isObjectBindingPattern(node.name)) {
      for (const el of node.name.elements) {
        const n = el.propertyName ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName) ? el.propertyName.text : null) : el.name.getText(sf)
        if (el.dotDotDotToken || n === null) hostUses.push({ what: 'process (rest / computed destructuring)', line: lineOf(sf, el) })
        else if (HOST_PROCESS_MEMBERS.has(n)) hostUses.push({ what: `process.${n}`, line: lineOf(sf, el) })
      }
    }
    // os.<anything but tmpdir>, and `os` used as a bare value (aliased, passed on)
    if (ts.isIdentifier(node) && osBindings.has(node.text) && isReference(node)) {
      const p = node.parent
      if (ts.isPropertyAccessExpression(p) && p.expression === node) {
        if (!HOST_OS_ALLOWED.has(p.name.text)) hostUses.push({ what: `os.${p.name.text}`, line: lineOf(sf, node) })
      } else if (ts.isElementAccessExpression(p) && p.expression === node && ts.isStringLiteralLike(p.argumentExpression) && HOST_OS_ALLOWED.has(p.argumentExpression.text)) {
        // os['tmpdir']
      } else hostUses.push({ what: 'os used as a value (only os.tmpdir() is allowed)', line: lineOf(sf, node) })
    }
    // navigator.* (and globalThis.navigator)
    if (ts.isIdentifier(node) && node.text === 'navigator' && isReference(node)) hostUses.push({ what: 'navigator', line: lineOf(sf, node) })
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'navigator' && ts.isIdentifier(node.expression) && ['globalThis', 'global', 'self', 'window'].includes(node.expression.text)) {
      hostUses.push({ what: 'navigator', line: lineOf(sf, node) })
    }
    // Intl.DateTimeFormat().resolvedOptions(), Date#getTimezoneOffset, toLocale*String
    if (ts.isCallExpression(node)) {
      const e = node.expression
      const name = ts.isPropertyAccessExpression(e) ? e.name.text : ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression) ? e.argumentExpression.text : null
      if (name !== null && HOST_METHODS.has(name)) hostUses.push({ what: `.${name}()`, line: lineOf(sf, node) })
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      strings.push({ text: node.text, line: lineOf(sf, node) })
    }
    if (ts.isIdentifier(node) && fsBindings.has(node.text) && isReference(node)) {
      const b = fsBindings.get(node.text)
      let top = node
      let member
      if (b.kind === 'named') {
        member = (b.promisesModule ? 'promises.' : '') + b.member
      } else {
        // fs.readFileSync / fs.promises.readFile / fsp.readFile
        const parts = []
        let cur = node
        while (ts.isPropertyAccessExpression(cur.parent) && cur.parent.expression === cur && parts.length < 2) {
          parts.push(cur.parent.name.text)
          cur = cur.parent
          // `promises` alone is not a member we can call; keep extending it to the function name.
          if (parts[parts.length - 1] !== 'promises') break
        }
        top = cur
        member = (b.promisesModule ? 'promises.' : '') + parts.join('.')
      }
      const call = ts.isCallExpression(top.parent) && top.parent.expression === top
      const arg = call ? top.parent.arguments[0] : undefined
      const arg2 = call ? top.parent.arguments[1] : undefined
      fsUses.push({ member, argText: arg ? arg.getText(sf) : '', arg2Text: arg2 ? arg2.getText(sf) : '', line: lineOf(sf, node), call, fn: enclosingFunction(node), cliGuard: insideCliGuard(node, sf) })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  return { imports, fsUses, forbidden, envUses, hostUses, strings }
}

/** Name of the innermost function around `node`: `foo` for `function foo` / `const foo = () => …` / a method; `(module)` outside any. */
// The run-as-a-script guard, as the WHOLE condition (whitespace-normalised). A prefix match is not enough: an appended
// `|| process.argv[1]?.endsWith('/verify-sql-arms.mjs')` would run the "CLI-only" read inside the runner's subprocesses
// while staying invisible to the import-time recorder.
const CLI_GUARD_CONDITIONS = new Set([
  'import.meta.url === pathToFileURL(process.argv[1]).href',
  "import.meta.url === pathToFileURL(process.argv[1] ?? '').href",
])
// …and the names in it must be the real ones: `pathToFileURL` imported from node:url (exactly that binding), `process`
// the global or node:process's. A local look-alike — `const { pathToFileURL } = {…}`, a parameter, `const process = …` —
// could answer true only inside the runner. Checked on the AST, over every declaration-name position in the file.
const GUARD_NAMES = { pathToFileURL: new Set(['url', 'node:url']), process: new Set(['process', 'node:process']) }
const DECLARES = [
  ts.isVariableDeclaration, ts.isBindingElement, ts.isParameter, ts.isFunctionDeclaration, ts.isFunctionExpression,
  ts.isClassDeclaration, ts.isClassExpression, ts.isEnumDeclaration, ts.isImportSpecifier, ts.isImportClause,
  ts.isNamespaceImport, ts.isImportEqualsDeclaration,
]
const guardBindingsCache = new WeakMap()
function guardBindingsAreReal(sf) {
  if (guardBindingsCache.has(sf)) return guardBindingsCache.get(sf)
  let ok = true
  let importedPathToFileURL = 0
  const visit = (n) => {
    if (ts.isIdentifier(n) && Object.hasOwn(GUARD_NAMES, n.text) && n.parent && n.parent.name === n && DECLARES.some((is) => is(n.parent))) {
      const p = n.parent
      const real = ts.isImportSpecifier(p)
        && (!p.propertyName || p.propertyName.text === n.text)
        && GUARD_NAMES[n.text].has(p.parent.parent.parent.moduleSpecifier.text)
      if (!real) ok = false
      else if (n.text === 'pathToFileURL') importedPathToFileURL++
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  const result = ok && importedPathToFileURL === 1
  guardBindingsCache.set(sf, result)
  return result
}

/** Inside `if (import.meta.url === pathToFileURL(process.argv[1]).href) { … }` — the module's run-as-a-script block. */
function insideCliGuard(node, sf) {
  return underCliGuard(node, sf, false)
}

/**
 * The cache tracer's matcher (scripts/lib/sql-arms-trace-child.mjs): true when `node` lies under the exact guard, either in its
 * then-branch OR inside the guard's own condition expression — which itself names `process.argv`. `insideCliGuard` (the
 * checker's own `cliGuard` flag) keeps the then-branch-only meaning: a read is excused only where it runs.
 */
export function inCliGuard(node, sf) {
  return underCliGuard(node, sf, true)
}

function underCliGuard(node, sf, orCondition) {
  if (!guardBindingsAreReal(sf)) return false
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isIfStatement(p) && (isAncestor(p.thenStatement, node) || (orCondition && isAncestor(p.expression, node)))) {
      const cond = p.expression.getText(sf).replace(/\s+/g, ' ').trim()
      if (CLI_GUARD_CONDITIONS.has(cond)) return true
    }
  }
  return false
}
const isAncestor = (a, node) => { for (let p = node; p; p = p.parent) if (p === a) return true; return false }

function enclosingFunction(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) return p.name ? p.name.getText() : '(anonymous)'
    if (ts.isFunctionExpression(p) || ts.isArrowFunction(p)) {
      if (p.name) return p.name.text
      return ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name) ? p.parent.name.text : '(anonymous)'
    }
  }
  return '(module)'
}

/** A reference to a binding, not the name side of `a.b` / a property key / a declaration's own name. */
function isReference(id) {
  const p = id.parent
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false
  if (ts.isPropertyAssignment(p) && p.name === id) return false
  if (ts.isShorthandPropertyAssignment(p)) return true
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p)) && p.name === id) return false
  return true
}

// ---------------------------------------------------------------------------------------------------------------------

const checkedRoots = new Set()

/**
 * @param {{
 *   root: string,                                   // the "repo root": relative reads resolve against it, like the runner run from the repo root
 *   isCovered: (repoRelativePosixPath: string) => boolean,   // needsSqlArms([p])
 *   specDir?: string,
 *   runnerEntry?: string | null,                    // null: skip the static runner side (spec-only fixtures)
 *   knownRunnerFs?: typeof KNOWN_RUNNER_FS,
 *   knownRunnerDynamicImports?: typeof KNOWN_RUNNER_DYNAMIC_IMPORTS,
 *   only?: readonly string[],                       // check just these spec FILE NAMES (default: every spec in specDir). The frozen-proof
 *                                                   // completeness test passes ONE name per call and runs each call in a FRESH child
 *                                                   // process: the module cache is per process, so a shared helper's module-init read
 *                                                   // happens (and is attributed) in EVERY importing spec's process, never only the first
 *   notCovered?: (relPath: string, why: string) => string,   // wording of the "not covered" problem (default: SQL_ARMS_DEP_GLOBS)
 * }} opts
 * @returns {Promise<{ problems: string[], observed: string[], modules: string[], specs: string[], reads: { path: string, by: string, how: string }[] }>}
 *   modules  the repo-relative JS/TS modules the static walk parsed (specs and the helpers they import, the runner side when walked):
 *            the code that RUNS, as opposed to `observed`, which also lists files merely read as data
 */
export async function checkSqlArmsDeps(opts) {
  const root = path.resolve(opts.root)
  const specDir = opts.specDir ?? DEFAULT_SPEC_DIR
  const runnerEntry = opts.runnerEntry === undefined ? DEFAULT_RUNNER_ENTRY : opts.runnerEntry
  const knownFs = opts.knownRunnerFs ?? KNOWN_RUNNER_FS
  const knownDyn = opts.knownRunnerDynamicImports ?? KNOWN_RUNNER_DYNAMIC_IMPORTS
  const knownCli = opts.knownSpecCliReads ?? KNOWN_SPEC_CLI_READS
  /** @type {string[]} */ const problems = []
  const problem = (m) => { if (!problems.includes(m)) problems.push(m) }
  const rel = (abs) => posix(path.relative(root, abs))

  // Importing a module twice in one process serves the cached one: its module-scope reads would not happen again, so a
  // second check of the same root would pass vacuously. Refuse it.
  if (checkedRoots.has(root)) throw new Error(`checkSqlArmsDeps: ${root} was already checked in this process (module cache would hide its reads)`)
  checkedRoots.add(root)

  /** @type {Map<string, string>} repo-relative path -> why it is a dependency */
  const deps = new Map()
  const addDep = (relPath, why) => { if (!deps.has(relPath)) deps.set(relPath, why) }
  /** @type {{ path: string, by: string, how: string }[]} */
  const reads = []

  // --- spec list -------------------------------------------------------------------------------------------------------
  const specDirAbs = path.join(root, specDir)
  let specNames = []
  try {
    specNames = realReaddirSync(specDirAbs).filter((f) => f.endsWith('.mjs')).sort()
    if (opts.only !== undefined) {
      for (const n of opts.only) if (!specNames.includes(n)) problem(`${specDir}/${n}: no such spec (asked for by name)`)
      specNames = specNames.filter((n) => opts.only.includes(n))
    }
  } catch (e) {
    problem(`cannot list ${specDir}: ${e.message}`)
  }
  if (specNames.length === 0) problem(`no specs found in ${specDir}/ (the runner refuses to report success on zero specs; so does this check)`)
  const specFiles = specNames.map((n) => path.join(specDirAbs, n))
  for (const f of specFiles) addDep(rel(f), 'spec')

  // --- static walk -----------------------------------------------------------------------------------------------------
  /** @type {Map<string, { role: 'spec' | 'runner', info: ReturnType<typeof analyzeSource> }>} */
  const walked = new Map()
  /** @type {{ r: string, u: ReturnType<typeof analyzeSource>['fsUses'][number], hits: object[] }[]} */
  const runnerFsUses = []
  /** @type {Map<object, number>} KNOWN_SPEC_CLI_READS entry -> call sites it matched */
  const cliHits = new Map(knownCli.map((k) => [k, 0]))
  /** @type {Set<object>} spec-side fs uses excused as CLI-only reads */
  const cliUses = new Set()
  const walk = (abs, role, from) => {
    if (walked.has(abs)) return
    if (!realExistsSync(abs)) {
      problem(`${rel(abs)}: imported by ${from} but does not exist`)
      return
    }
    addDep(rel(abs), role === 'spec' ? `imported by ${from}` : `runner import from ${from}`)
    const ext = path.extname(abs).toLowerCase()
    if (ext === '.json') return // a data file: a dependency, nothing to parse
    if (!JS_EXTENSIONS.has(ext) && !TS_EXTENSIONS.has(ext)) {
      problem(`${rel(abs)}: unsupported import extension '${ext || '(none)'}' (imported by ${from}) — a file this check cannot parse may import others. Read it with readFileSync or import a .mjs helper`)
      return
    }
    const info = analyzeSource(realReadFileSync(abs, 'utf8'), abs)
    walked.set(abs, { role, info })
    const r = rel(abs)
    for (const imp of info.imports) {
      const where = `${r}:${imp.line}`
      if (imp.specifier === null) {
        const ok = role === 'runner' && knownDyn.some((k) => k.file === r && k.expr === imp.expr)
        if (!ok) problem(`${where}: dynamic import() of a computed path \`${imp.expr}\` — cannot know which file it loads. ${role === 'runner' ? `If intended, ${FIX}.` : 'Use a literal specifier.'}`)
        continue
      }
      const s = imp.specifier
      if (s.startsWith('.')) {
        walk(path.resolve(path.dirname(abs), s), role, r)
      } else if (isBuiltin(s)) {
        if (role === 'spec' && !SPEC_BUILTINS.has(stripNode(s))) problem(`${where}: ${s} is not an allowed builtin for a spec or spec helper (it can reach files or processes this check cannot see)`)
      } else {
        problem(`${where}: external import '${s}' — an npm package (or alias) would put package.json / the lockfile into the arms' inputs. Keep ${role === 'runner' ? 'the runner and its libs' : 'specs and helpers'} to node builtins and relative files.`)
      }
    }
    for (const f of info.forbidden) problem(`${r}:${f.line}: ${f.what} is not supported in ${role === 'runner' ? 'the runner' : 'a spec or helper'} (an unseen read) — ${FIX}`)
    if (role === 'spec') {
      for (const h of info.hostUses) problem(`${r}:${h.line}: ${h.what} in a spec or helper — a host-dependent input; ${HOST_PARITY}`)
      for (const sq of info.strings) {
        for (const probe of hostSqlProbes(sq.text)) {
          if (HOST_SQL_ALLOW.some((a) => a.file === r && a.probe === probe)) continue
          problem(`${r}:${sq.line}: SQL text contains \`${probe}\`, a probe of the database host — a host-dependent input; ${HOST_PARITY}`)
        }
      }
      for (const e of info.envUses) problem(`${r}:${e.line}: process.env in a spec or helper — an environment-dependent input; derive nothing from it`)
      for (const u of info.fsUses) {
        const cli = u.call && u.cliGuard ? knownCli.filter((k) => knownMatches(k, r, u)) : []
        for (const k of cli) cliHits.set(k, cliHits.get(k) + 1)
        if (cli.length > 0) cliUses.add(u)
        if (!(u.call && SPEC_READ_MEMBERS.has(u.member))) {
          problem(`${r}:${u.line}: unsupported fs use \`${u.member}${u.call ? `(${u.argText})` : ''}\` in a spec or helper — only readFileSync / readFile / promises.readFile are recorded. ${FIX}, or use a supported read.`)
        }
      }
    } else {
      for (const u of info.fsUses) {
        const hits = u.call ? knownFs.filter((k) => knownMatches(k, r, u)) : []
        runnerFsUses.push({ r, u, hits })
        if (hits.length === 0) problem(`${r}:${u.line}: new fs use in the runner or a lib: \`${u.member}(${u.argText})\` in ${u.fn} — the arms may now read a file nobody classified. ${FIX} (and KNOWN_RUNNER_FS in scripts/lib/sql-arms-completeness.mjs).`)
      }
    }
  }

  for (const f of specFiles) walk(f, 'spec', specDir)
  // One entry, one call site — inside the CLI guard. A stale entry (the read moved, left the guard, or its module is no
  // longer imported by any spec) and a doubled-up one both fail.
  for (const [k, n] of cliHits) {
    // A single-spec check only sees the modules that spec imports; an entry for a module it never imports is not stale.
    if (opts.only !== undefined && !walked.has(path.join(root, k.file))) continue
    if (n !== 1) problem(`KNOWN_SPEC_CLI_READS entry ${k.member}(${k.arg}) in ${k.fn} (${k.file}) matches ${n} call sites inside an import.meta.url === argv[1] guard, expected exactly 1 — ${FIX} (and KNOWN_SPEC_CLI_READS in scripts/lib/sql-arms-completeness.mjs).`)
  }

  if (runnerEntry !== null) {
    const runnerAbs = path.join(root, runnerEntry)
    walk(runnerAbs, 'runner', '(entry)')
    const entry = walked.get(runnerAbs)
    if (entry) {
      const text = realReadFileSync(runnerAbs, 'utf8')
      const m = /const SPEC_DIR = path\.join\(([^)]*)\)/.exec(text)
      const want = specDir.split('/').map((p) => `'${p}'`).join(', ')
      if (!m || m[1].trim() !== want) problem(`${runnerEntry}: SPEC_DIR is no longer \`path.join(${want})\` — the runner may now list a different directory. ${FIX}`)
      // One entry, one call site: a stale entry (the read moved or vanished) and a doubled-up one both fail here.
      for (const k of knownFs) {
        const n = runnerFsUses.filter(({ hits }) => hits.includes(k)).length
        if (n !== 1) problem(`KNOWN_RUNNER_FS entry ${k.member}(${k.arg}${k.arg2 === undefined ? '' : `, ${k.arg2}`}) in ${k.fn} (${k.file}) matches ${n} call sites, expected exactly 1 — ${FIX} (and KNOWN_RUNNER_FS in scripts/lib/sql-arms-completeness.mjs).`)
      }
    }
  }

  // --- dynamic: import every spec with the readers recorded ----------------------------------------------------------
  const tmp = realpathOrSelf(os.tmpdir())
  const sites = new Map() // abs file -> Set<"line:col">
  const wrappers = installRecorder({
    root,
    tmp,
    onRead: (abs, how, siteFile, siteKey) => {
      const r = rel(abs)
      reads.push({ path: r, by: siteFile ? rel(siteFile) : '?', how })
      addDep(r, `read by ${siteFile ? rel(siteFile) : '?'} (${how})`)
      if (siteFile) {
        if (!sites.has(siteFile)) sites.set(siteFile, new Set())
        sites.get(siteFile).add(siteKey)
      }
    },
    onProblem: problem,
  })
  const defaults = new Map()
  try {
    for (const f of specFiles) {
      try {
        const mod = await import(pathToFileURL(f).href)
        defaults.set(f, mod.default)
      } catch (e) {
        problem(`${rel(f)}: failed to import: ${e?.message ?? e}`)
      }
    }
  } finally {
    wrappers.restore()
  }

  for (const [f, spec] of defaults) {
    const r = rel(f)
    if (spec === null || typeof spec !== 'object') {
      problem(`${r}: no default-exported spec object (the runner reads \`(await import(spec)).default\`)`)
      continue
    }
    checkSpecShape(r, spec, problem)
    if (spec.payloadFrom !== undefined) {
      const file = spec.payloadFrom?.file
      if (typeof file !== 'string') {
        problem(`${r}: payloadFrom.file is not a string`)
        continue
      }
      const abs = path.resolve(root, file)
      if (rel(abs).startsWith('..')) problem(`${r}: payloadFrom.file ${file} is outside the repo`)
      else {
        reads.push({ path: rel(abs), by: r, how: 'payloadFrom' })
        addDep(rel(abs), `payloadFrom of ${r}`)
      }
    }
  }

  // A read call that never ran while the specs were imported (inside a function nothing calls at import) is a path this
  // check never saw. Compare distinct call sites hit with the statically counted read calls, per file.
  for (const [abs, { role, info }] of walked) {
    if (role !== 'spec') continue
    const staticSites = info.fsUses.filter((u) => u.call && SPEC_READ_MEMBERS.has(u.member) && !cliUses.has(u)).length
    const hit = sites.get(abs)?.size ?? 0
    if (hit < staticSites) {
      problem(`${rel(abs)}: ${staticSites} read call(s) in the source but only ${hit} ran while the specs were imported — a read inside code that import does not run is invisible to this check. Run it at import time, or ${FIX}`)
    }
  }

  // --- the assertions ------------------------------------------------------------------------------------------------
  for (const [p, why] of deps) {
    if (p.startsWith('..') || path.isAbsolute(p)) {
      problem(`${p}: outside the repo (${why})`)
      continue
    }
    if (!realExistsSync(path.join(root, p))) problem(`${p}: does not exist (${why}) — a renamed or deleted input; the specs would fail, and the skip rule must not hide it`)
    if (!opts.isCovered(p)) problem(opts.notCovered ? opts.notCovered(p, why) : `${p}: NOT covered by SQL_ARMS_DEP_GLOBS (${why}) — a change to it would skip the arms. ${FIX}`)
  }

  return { problems, observed: [...deps.keys()].sort(), modules: [...walked.keys()].map(rel).sort(), specs: specNames, reads }
}

const knownMatches = (k, file, u) => k.file === file && k.fn === u.fn && k.member === u.member && k.arg === u.argText && (k.arg2 === undefined || k.arg2 === u.arg2Text)

/**
 * The runner consumes the spec lazily, at RUN time (spec.fixture, spec.template, arm.setup / payload / inject / check,
 * arm.race.s1 / s2), when the read recorder is long gone. So the default export must be plain data that cannot execute anything: no accessor,
 * no function, no Proxy, no class instance / Map / Set / RegExp / Date, `arms` an Array; leaves string / number / boolean /
 * null (undefined is inert and the runner `??`-defaults it).
 */
function checkSpecShape(r, spec, problem) {
  const seen = new Set()
  const visit = (v, where) => {
    if (v === null || v === undefined || ['string', 'number', 'boolean'].includes(typeof v)) return
    if (typeof v === 'function') return problem(`${r}: ${where} is a function — the runner calls it at run time, outside the read recorder. Use a plain string`)
    if (typeof v !== 'object') return problem(`${r}: ${where} is a ${typeof v} — only strings, numbers, booleans, null, plain objects and arrays`)
    if (seen.has(v)) return
    seen.add(v)
    if (utilTypes.isProxy(v)) return problem(`${r}: ${where} is a Proxy — its traps run at run time`)
    const proto = Object.getPrototypeOf(v)
    const plain = Array.isArray(v) ? proto === Array.prototype : proto === Object.prototype || proto === null
    if (!plain) return problem(`${r}: ${where} is not a plain object or array (prototype ${proto?.constructor?.name ?? 'null'}) — a class instance, Map, Set, RegExp or Date can run code or hide data`)
    for (const key of Reflect.ownKeys(v)) {
      const d = Object.getOwnPropertyDescriptor(v, key)
      const at = `${where}.${String(key)}`
      if (!d) continue
      if (d.get || d.set) problem(`${r}: ${at} is an accessor (get/set) — it would run at run time, outside the read recorder. Use a plain value`)
      else visit(d.value, at)
    }
  }
  if (spec.arms !== undefined && !Array.isArray(spec.arms)) problem(`${r}: arms is not an Array (the runner iterates it)`)
  visit(spec, 'default export')
}

function realpathOrSelf(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)

/** Frames: "at fn (file:line:col)" / "at file:line:col" / "at async fn (file:///x:l:c)". First one outside this file and node internals. */
const SELF = fileURLToPath(import.meta.url)
function callSite() {
  const lines = (new Error().stack ?? '').split('\n').slice(1)
  for (const l of lines) {
    const m = /\(?((?:file:\/\/)?[^()\s]+?):(\d+):(\d+)\)?\s*$/.exec(l)
    if (!m) continue
    let f = m[1]
    if (f.startsWith('node:')) continue
    if (f.startsWith('file://')) {
      try { f = fileURLToPath(f) } catch { continue }
    }
    if (f === SELF) continue
    return { file: f.split('?')[0], key: `${m[2]}:${m[3]}` }
  }
  return { file: null, key: '?' }
}

/** Wrap fs.readFileSync / fs.readFile / fs.promises.readFile; resolve relative paths against `root`. */
function installRecorder({ root, tmp, onRead, onProblem }) {
  const orig = { readFileSync: fs.readFileSync, readFile: fs.readFile, pReadFile: fsp.readFile }
  const resolveArg = (p, how) => {
    let s
    if (typeof p === 'string') s = p
    else if (p instanceof URL) s = fileURLToPath(p)
    else if (Buffer.isBuffer(p)) s = p.toString()
    else {
      onProblem(`${how}: unsupported path argument (${typeof p}) — a file descriptor or object cannot be mapped to a repo file`)
      return null
    }
    const abs = path.resolve(root, s)
    const real = abs
    if (inside(real, root)) {
      const r = posix(path.relative(root, abs))
      if (r.startsWith('node_modules/') || r.startsWith('.git/')) return { abs, record: false, untracked: r }
      return { abs, record: true }
    }
    if (inside(abs, tmp) || inside(abs, os.tmpdir())) return { abs, record: false }
    onProblem(`${how}(${s}): reads outside the repo (${abs}) — only the repo and os.tmpdir() are allowed`)
    return { abs, record: false }
  }
  const wrap = (how, fn) =>
    function (p, ...rest) {
      const r = resolveArg(p, how)
      if (r?.record) {
        const site = callSite()
        onRead(r.abs, how, site.file, site.key)
      } else if (r?.untracked) {
        // The harness (vite-node, vitest) reads node_modules itself while a spec is imported; only a read made by a file
        // of the repo outside node_modules is the spec's own.
        const site = callSite()
        const from = site.file ? posix(path.relative(root, site.file)) : ''
        if (site.file && inside(site.file, root) && !from.startsWith('node_modules/') && !from.startsWith('.git/')) {
          onProblem(`${from}: ${how}(${r.untracked}) reads under node_modules/.git — not a repo input the skip rule can track (an npm package or git state would change what the arms do without touching the dependency list)`)
        }
      }
      return fn.call(this, r ? r.abs : p, ...rest)
    }
  fs.readFileSync = wrap('readFileSync', orig.readFileSync)
  fs.readFile = wrap('readFile', orig.readFile)
  fsp.readFile = wrap('promises.readFile', orig.pReadFile)
  syncBuiltinESMExports()
  return {
    restore() {
      fs.readFileSync = orig.readFileSync
      fs.readFile = orig.readFile
      fsp.readFile = orig.pReadFile
      syncBuiltinESMExports()
    },
  }
}
