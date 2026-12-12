// Fresh-process tracer for the SQL-arms local result cache (spec §1). Usage:
//   node scripts/lib/sql-arms-trace-child.mjs <spec-file-name> [root]
// Prints ONE JSON line, exit 0: { ok:true, observed, exportHash, image, solo } or { ok:false, why }. A crash (a payloadFrom anchor
// that is missing, a spec that does not import) exits non-zero and the caller treats it as "uncacheable". NOT a runner lib: it
// imports `typescript`, which the runner and its libs may not.
//
// WHY A CHILD PER SPEC. The completeness checker's module cache is per process (scripts/__tests__/sql-arms-frozen-completeness.test.ts
// explains why: a helper's module-init read happens, and is attributed, once per process), and the cache needs this
// materialisation of the spec to be independent of the runner's and of every other spec's. `exportHash` is the hash of the
// SQL the runner would execute (assembleArms → executionHash); the runner records the same hash as its `execHash`, so a pass
// is published only if the two independent imports agree.
//
// THE STATIC SCAN is a convenience, not the guarantee (the three-materialisation binding is): it names the usual sources of
// nondeterminism early. It flags `Date`, `performance`, `Math.random`; from `crypto` / `node:crypto` anything but
// `createHash` (deterministic: scripts/lib/admin-tier-contract.mjs uses it); any `os` / `node:os` import; and any `process.*`
// EXCEPT inside the run-as-a-script guard the completeness checker recognises (`inCliGuard`, exported from there, not
// re-implemented: helpers such as scripts/rls-admin-tier/dry-run-wrap.mjs read `process.argv` only there, in the guard's
// condition and body, which an import never runs). Nothing else is exempted. Source is parsed, never executed. Spec §1: the scan
// covers "the spec and every file it IMPORTS" — files only read as data are not scanned as code.

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { checkSqlArmsDeps, inCliGuard } from './sql-arms-completeness.mjs'
import { assembleArms, executionHash, payloadFrom } from './sql-arms-attempts.mjs'

const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'self', 'window'])
const CLOCKS = new Set(['Date', 'performance'])
const OS_MODULES = new Set(['os', 'node:os'])
const CRYPTO_MODULES = new Set(['crypto', 'node:crypto'])
const PROCESS_MODULES = new Set(['process', 'node:process'])
const JS_LIKE = /\.(mjs|js|cjs|ts|mts|cts)$/
const TS_LIKE = /\.(ts|mts|cts)$/
// The attempts lib imports node:crypto legitimately and is a shared input of the cache, not an input of any spec; the pipeline lib
// is the lock library. Neither is a spec input, so neither is scanned for a spec's nondeterminism.
const SKIPPED = (p) => p === 'scripts/lib/sql-arms-attempts.mjs' || p.startsWith('scripts/pipeline/')

const onlyCreateHash = (elements) => elements.every((e) => (e.propertyName ?? e.name).text === 'createHash')

/** Names of nondeterministic sources a file uses (static, never executed), sorted. */
export function forbiddenSources(text, fileName) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, TS_LIKE.test(fileName) ? ts.ScriptKind.TS : ts.ScriptKind.JS)
  const hits = new Set()

  const moduleHit = (mod) => hits.add(mod)
  const checkImport = (st) => {
    const mod = st.moduleSpecifier.text
    const c = st.importClause
    const nb = c?.namedBindings
    if (OS_MODULES.has(mod)) moduleHit(mod)
    else if (CRYPTO_MODULES.has(mod)) {
      // a bare `import 'crypto'` binds nothing; only createHash may be bound
      if (c?.name || (nb && !(ts.isNamedImports(nb) && onlyCreateHash(nb.elements)))) moduleHit(mod)
    } else if (PROCESS_MODULES.has(mod)) {
      // `import process from 'node:process'` just names the global; any other binding is a way to read it unseen
      const plain = (!c?.name || c.name.text === 'process') && (!nb || (ts.isNamespaceImport(nb) && nb.name.text === 'process'))
      if (!plain) moduleHit(mod)
    }
  }
  const checkExport = (st) => {
    const mod = st.moduleSpecifier.text
    if (OS_MODULES.has(mod) || PROCESS_MODULES.has(mod)) moduleHit(mod)
    else if (CRYPTO_MODULES.has(mod) && !(st.exportClause && ts.isNamedExports(st.exportClause) && onlyCreateHash(st.exportClause.elements))) moduleHit(mod)
  }

  const isMath = (e) => (ts.isIdentifier(e) && e.text === 'Math') || (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && GLOBAL_OBJECTS.has(e.expression.text) && e.name.text === 'Math')
  // an identifier that names a binding or global, not `a.NAME`, `{ NAME: … }` or a member's own name
  const isReference = (id) => {
    const p = id.parent
    if (ts.isPropertyAccessExpression(p) && p.name === id) return false
    if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isEnumMember(p)) && p.name === id) return false
    if (ts.isBindingElement(p) && p.propertyName === id) return false
    return true
  }

  const visit = (n) => {
    if (ts.isImportDeclaration(n)) { if (ts.isStringLiteral(n.moduleSpecifier)) checkImport(n); return }
    if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) { checkExport(n); return }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const a = n.arguments[0]
      if (a && ts.isStringLiteralLike(a) && (OS_MODULES.has(a.text) || CRYPTO_MODULES.has(a.text) || PROCESS_MODULES.has(a.text))) moduleHit(a.text)
    }
    if (ts.isPropertyAccessExpression(n)) {
      const e = n.expression
      if (isMath(e) && n.name.text === 'random') hits.add('Math.random')
      if (ts.isIdentifier(e) && GLOBAL_OBJECTS.has(e.text) && CLOCKS.has(n.name.text)) hits.add(n.name.text)
      if (ts.isIdentifier(e) && e.text === 'process' && !inCliGuard(n, sf)) hits.add(`process.${n.name.text}`)
    }
    if (ts.isElementAccessExpression(n) && isMath(n.expression) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === 'random') hits.add('Math.random')
    if (ts.isIdentifier(n) && isReference(n)) {
      if (CLOCKS.has(n.text) || n.text === 'crypto') hits.add(n.text)
      // `process.x` is judged above, as a whole; a bare `process` (`const p = process`, `process['env']`) is any use at all
      else if (n.text === 'process' && !(ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n) && !inCliGuard(n, sf)) hits.add('process')
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return [...hits].sort()
}

// SCHEDULING METADATA (not part of the cache key): a "solo" spec must not share the machine with another spec of the same run, because
// it measures time or watches another connection. Any race arm, any of these words in the SQL it executes, or `export const SOLO = true`.
// Over-matching only costs parallelism; under-matching could cost a flaky pass, so the pattern is deliberately broad.
export const SOLO_PATTERN = /\b(dblink\w*|pg_sleep\w*|clock_timestamp|statement_timeout|lock_timeout|pg_stat_activity|pg_advisory\w*|pg_locks|pg_blocking_pids|pg_terminate_backend|pg_cancel_backend|deadlock_timeout|transaction_timeout|idle_in_transaction_session_timeout|pg_notify|listen|notify)\b/i

/**
 * Pure classifier behind `solo`. `assembled` is assembleArms()'s result (every arm's fixture, setup, payload, inject and check
 * are already folded into its `sql` / `pre` / `check` / `race` strings).
 * @param {{ arms?: any[] } | null | undefined} assembled
 * @param {{ soloExport?: unknown }} [o]  the spec module's `SOLO` export
 * @returns {boolean}
 */
export function classifySolo(assembled, { soloExport } = {}) {
  if (soloExport === true) return true
  const arms = assembled?.arms
  if (!Array.isArray(arms)) return true // unreadable shape: fail closed
  for (const arm of arms) {
    if (arm?.kind === 'race' || arm?.race) return true
    const texts = [arm?.sql, arm?.pre, arm?.check, arm?.race?.s1, arm?.race?.s2]
    if (texts.some((t) => typeof t === 'string' && SOLO_PATTERN.test(t))) return true
  }
  return false
}

const out = (o) => new Promise((resolve) => process.stdout.write(`${JSON.stringify(o)}\n`, resolve))

async function main() {
  const [name, rootArg] = process.argv.slice(2)
  if (!name) throw new Error('usage: node scripts/lib/sql-arms-trace-child.mjs <spec-file-name> [root]')
  const root = path.resolve(rootArg ?? '.')
  process.chdir(root)
  const r = await checkSqlArmsDeps({ root, runnerEntry: null, only: [name], knownRunnerFs: [], isCovered: () => true })
  if (r.problems.length > 0) return out({ ok: false, why: `trace: ${r.problems[0]}${r.problems.length > 1 ? ` (+${r.problems.length - 1} more)` : ''}` })
  // Only code that RUNS is scanned: the spec and the modules it imports (`modules`). A file merely read as data (readFileSync,
  // payloadFrom) is fingerprinted into the key but may mention `Date` all it likes.
  const observed = new Set(r.observed)
  for (const p of r.modules) {
    if (!observed.has(p) || !JS_LIKE.test(p) || SKIPPED(p)) continue
    const sources = forbiddenSources(fs.readFileSync(path.join(root, p), 'utf8'), p)
    if (sources.length > 0) return out({ ok: false, why: `nondeterministic source: ${p}: ${sources.join(', ')}` })
  }
  const mod = await import(pathToFileURL(path.join(root, 'scripts/sql-arms', name)).href)
  const spec = mod.default
  const assembled = assembleArms(spec, spec.payload ?? payloadFrom(spec.payloadFrom))
  return out({ ok: true, observed: [...r.observed].sort(), exportHash: executionHash(assembled), image: assembled.image, solo: classifySolo(assembled, { soloExport: mod.SOLO }) })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // exit explicitly: an imported spec or helper may leave a handle open, and the caller waits on the process
  main().then(() => process.exit(0), (e) => { console.error(e?.stack ?? e); process.exit(1) })
}
