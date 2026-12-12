// scripts/check-push-revalidate.mjs  —  `npm run lint:push-revalidate`
//
// WHY: on Next 16 a client handler that `await`s a server action and then `router.push()`es (or
// `router.replace()`s) shows PRE-ACTION data on Back/Forward unless that action revalidated something
// (revalidatePath / revalidateTag / updateTag, directly or through a helper it calls): Back replays the
// cached pre-action payload with no request. Next 15.5 refreshed automatically; 16 queues that refresh only when the
// action revalidated. docs/agent-guide/hard-rules.md#h21 (paragraph "A caller that `await`s the action and then
// `router.push()`es still owes a revalidate"). The model fix is `deleteMovementReport`
// (app/dashboard/admin/deployment/guard-movement/actions.ts): an opt-in `{ revalidate: true }` that ONLY the pushing
// caller passes, so a refreshing caller of the same action keeps its one render.
//
// WHAT IT FLAGS: in ONE function body, `await X(...)` where X is imported from a `'use server'` module, followed
// later in the SAME body by `router.push(` / `router.replace(`, when X cannot reach a revalidate on that call:
//   - X reaches no revalidate at all (own body, same-module helpers, and — up to 3 hops — repo modules it imports), or
//   - X's revalidate is opt-in (`if (opts.revalidate === true) revalidatePath(…)`) and the call omits `{ revalidate: true }`, or
//   - X revalidates by default and the call passes `{ revalidate: false }`.
// Powered by the shared analyzer scripts/lib/action-calls.mjs (also behind __tests__/single-render/*).
//
// OPT-OUT: `// push-revalidate-ok: <reason>` on the line above the push (reason REQUIRED — a bare marker is itself
// reported). Use it when Back freshness is irrelevant (the target page is never revisited, a toast-only handoff, a
// brand-new record whose list the destination re-reads anyway, …).
//
// KNOWN BLIND SPOTS (the scanner under-reports; it never invents a site):
//   - Only a direct `await X(...)`; `await Promise.all([X()])`, `X().then(...)`, a `const p = X(); … await p` are not seen.
//   - Only a push in the SAME function as the await (a push inside a nested callback, e.g. `startTransition(() =>
//     router.push())` after the await, or in another handler the await triggers, is not seen).
//   - Only a receiver named `router` or an identifier initialised from `useRouter()`; `window.location.assign` /
//     `redirect()` / `<Link>` are not pushes.
//   - Branch-exclusive pushes (await in one `if`/`switch` arm, push in a sibling arm), any push inside a `catch` (an
//     error / NEXT_REDIRECT path, not the success path of the awaited action), and an await whose action is also
//     awaited with a revalidating call in an exclusive arm (`redirectTo ? await del(id, { revalidate: true }) : await del(id)`)
//     are skipped; the push after an early `return` on error is still flagged (the success path reaches it).
//   - Action imports are followed only via named/default/namespace imports resolvable to a tracked file whose FIRST
//     statement is the `'use server'` directive; a re-export barrel (`export { a } from './x'`) or an inline
//     (`'use server'` inside a function) action is not resolved.
//   - Revalidation is judged from the action's static call graph: an object-method helper (`h.bump()`), a revalidate
//     reached only through a namespace-import call (`ns.fn()`), a callee that is not a tracked repo file, or a
//     `{ revalidate: someVariable }` forward are all treated as "may revalidate" (never flagged). An early-return
//     guard (`if (!opts.revalidate) return; revalidatePath()`) is read as unconditional.
//     An omitted option is resolved against the callee's readable parameter default (`opts = { revalidate: false }`,
//     `{ revalidate = false } = {}`); an unreadable default keeps the "not passed" reading (see scripts/lib/action-calls.mjs).
//   - The opt-in/default-on guard is recognised only as an `if`/`?:`/`&&` whose condition names an identifier
//     `revalidate`; a differently named option is read as an unconditional revalidate.
//
// Needs the `typescript` package, so it runs in checks.yml (after `npm ci`), and locally via
// `npm run lint:push-revalidate`.
//
// Usage:
//   node scripts/check-push-revalidate.mjs            # scan tracked app/ components/ hooks/ lib/
//   node scripts/check-push-revalidate.mjs <file...>  # scan specific files (census floor skipped)

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { analyzeModule, guardsPass, revalidateArgOf } from './lib/action-calls.mjs'

// Per-directory census floors, ~80% of the files scanned on 2026-11-06 (measured: app 1902, components 821, lib 1756, hooks 1). A drop below means the
// listing went blind. hooks/ holds a single file, so its floor is 1 (80% of 1 rounds to 0, and a floor of 0 can never trip).
export const DIR_FLOORS = { app: 1521, components: 656, lib: 1404, hooks: 1 }
const SEARCH_DIRS = ['app', 'components', 'hooks', 'lib']
const SOURCE_FILE = /\.[cm]?[jt]sx?$/
const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/
const REVALIDATE_FNS = new Set(['revalidatePath', 'revalidateTag', 'updateTag'])
const MAX_HOPS = 3
const OPT_OUT = /\/\/\s*push-revalidate-ok\b:?\s*(.*)$/

function scriptKindFor(file) {
  if (file.endsWith('x')) return file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.JSX
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

// ── resolving imports to 'use server' modules ─────────────────────────────────
const EXTS = ['.ts', '.tsx', '.js', '.mjs', '.jsx']

/** `@/x/y` or `./y` (relative to `fromFile`) -> an existing repo-relative file, or null (package imports etc.). */
export function resolveSpecifier(spec, fromFile, cwd) {
  let base
  if (spec.startsWith('@/')) base = spec.slice(2)
  else if (spec.startsWith('.')) base = normalize(join(dirname(fromFile), spec))
  else return null
  const cands = [base, ...EXTS.map((e) => base + e), ...EXTS.map((e) => `${base}/index${e}`)]
  for (const c of cands) {
    const p = join(cwd, c)
    if (/\.[cm]?[jt]sx?$/.test(c) && existsSync(p) && !p.endsWith('/')) {
      try {
        readFileSync(p, 'utf8')
        return c
      } catch {
        /* a directory */
      }
    }
  }
  return null
}

/** Does the file's directive prologue contain 'use server'? (Comments are trivia to the parser.) */
export function isUseServerSource(text, file = 'x.ts') {
  if (!text.includes('use server')) return false
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, scriptKindFor(file))
  for (const st of sf.statements) {
    if (!ts.isExpressionStatement(st) || !ts.isStringLiteral(st.expression)) return false
    if (st.expression.text === 'use server') return true
  }
  return false
}

/**
 * Cross-file knowledge about server actions, cached per run. `cwd` is the repo root.
 * mayRevalidate(file, exportName, callRev, argCount, hops) -> boolean: can calling `exportName` of `file` with `argCount`
 * arguments and a `revalidate` option state `callRev` ('true' | 'false' | 'other' | 'forwarded' | null) reach a
 * revalidate? A null (omitted) option is first resolved against the export's own parameter defaults.
 */
export function makeActionIndex({ cwd = process.cwd(), readText = (f) => readFileSync(join(cwd, f), 'utf8'), resolve = (spec, from) => resolveSpecifier(spec, from, cwd) } = {}) {
  const modules = new Map()
  const load = (file) => {
    if (modules.has(file)) return modules.get(file)
    let m = null
    try {
      const text = readText(file)
      m = { useServer: isUseServerSource(text, file), analysis: null, text }
    } catch {
      m = null
    }
    modules.set(file, m)
    return m
  }
  const analysisOf = (file) => {
    const m = load(file)
    if (!m) return null
    if (!m.analysis) {
      try {
        m.analysis = analyzeModule(m.text, file)
      } catch {
        m.analysis = false
      }
    }
    return m.analysis || null
  }
  const mayRevalidate = (file, exportName, rawRev, argCount, hops = 0, seen = new Set()) => {
    const a = analysisOf(file)
    if (!a || !a.hasAction(exportName)) return true // cannot see it -> assume it may (never flag on a guess)
    const callRev = rawRev === null ? a.omittedRevalidate(exportName, argCount) : rawRev
    const key = `${file}#${exportName}#${callRev}`
    if (seen.has(key)) return false
    seen.add(key)
    for (const e of a.effects(exportName)) {
      if (e.byReference && !REVALIDATE_FNS.has(e.callee)) continue
      if (REVALIDATE_FNS.has(e.callee)) {
        if (guardsPass(e.guards, callRev)) return true
        continue
      }
      if (hops >= MAX_HOPS) continue
      // `ns.fn()` through a namespace import follows to `fn` of that module; any other `obj.m()` never descends.
      const ns = e.viaProperty ? a.imports.get(e.receiver) : null
      const imp = e.viaProperty ? (ns && ns.name === '*' ? { from: ns.from, name: e.callee } : null) : a.imports.get(e.callee)
      if (!imp || imp.name === '*') continue
      const target = resolve(imp.from, file)
      if (!target) continue
      if (!guardsPass(e.guards, callRev)) continue
      if (mayRevalidate(target, imp.name, e.revalidateArg, e.argCount, hops + 1, seen)) return true
    }
    return false
  }
  return { cwd, resolve, load, analysisOf, mayRevalidate }
}

// ── finding push-after-await sites in one client file ─────────────────────────
const isFunctionLike = (n) =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) ||
  ts.isGetAccessor(n) || ts.isSetAccessor(n) || ts.isConstructorDeclaration(n)

const enclosingFunction = (n) => {
  for (let p = n.parent; p; p = p.parent) if (isFunctionLike(p)) return p
  return null
}

const ancestors = (n) => {
  const out = []
  for (let p = n; p; p = p.parent) out.push(p)
  return out
}

/** Are a and b in mutually exclusive arms (if/else, ternary, switch clauses) or is b in a catch clause? */
function exclusiveArms(a, b) {
  const pa = ancestors(a)
  const pb = new Set(ancestors(b))
  const lca = pa.find((n) => pb.has(n))
  if (!lca) return true
  const armOf = (x) => {
    for (let c = x; c && c !== lca; c = c.parent) if (c.parent === lca) return c
    return x === lca ? lca : null
  }
  const ca = armOf(a)
  const cb = armOf(b)
  if (ts.isIfStatement(lca) && ca !== cb && ca !== lca.expression && cb !== lca.expression) return true
  if (ts.isConditionalExpression(lca) && ca !== cb && ca !== lca.condition && cb !== lca.condition) return true
  if (ts.isCaseBlock(lca) && ca !== cb) return true
  if (ts.isTryStatement(lca) && cb === lca.catchClause) return true
  return false
}

const inCatch = (n) => {
  for (let p = n; p; p = p.parent) if (ts.isCatchClause(p)) return true
  return false
}

/** Names bound as routers in this file: `router` plus anything initialised from `useRouter()`. */
function routerNames(sf) {
  const names = new Set(['router'])
  const v = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const i = n.initializer
      if (ts.isCallExpression(i) && ts.isIdentifier(i.expression) && i.expression.text === 'useRouter') names.add(n.name.text)
    }
    ts.forEachChild(n, v)
  }
  v(sf)
  return names
}

const isPushCall = (n, routers) =>
  ts.isCallExpression(n) &&
  ts.isPropertyAccessExpression(n.expression) &&
  (n.expression.name.text === 'push' || n.expression.name.text === 'replace') &&
  ts.isIdentifier(n.expression.expression) &&
  routers.has(n.expression.expression.text)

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

/**
 * Sites in `text` (a client source file at repo-relative `file`) where an awaited server action is followed by a router
 * push that the action cannot back with a revalidate.
 * @returns {{ line:number, col:number, action:string, why:string, code:string }[]} plus `.badOptOuts` via findAll
 */
export function findPushSites(text, file, index) {
  if (!/\.(push|replace)\(/.test(text) || !text.includes('await')) return []
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const lines = text.split('\n')
  const routers = routerNames(sf)
  const imports = new Map() // local name -> { file, name } for names imported from a 'use server' module
  const namespaces = new Map() // local namespace name -> file
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.importClause || st.importClause.isTypeOnly) continue
    const target = index.resolve(st.moduleSpecifier.text, file)
    if (!target) continue
    const mod = index.load(target)
    if (!mod || !mod.useServer) continue
    const c = st.importClause
    if (c.name) imports.set(c.name.text, { file: target, name: 'default' })
    if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) namespaces.set(c.namedBindings.name.text, target)
    else if (c.namedBindings) {
      for (const el of c.namedBindings.elements) if (!el.isTypeOnly) imports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text })
    }
  }
  if (!imports.size && !namespaces.size) return []

  // function -> its direct awaits-of-actions and its direct pushes
  const awaits = []
  const pushes = []
  const visit = (n) => {
    if (ts.isAwaitExpression(n)) {
      let inner = n.expression
      while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isNonNullExpression(inner)) inner = inner.expression
      if (ts.isCallExpression(inner)) {
        const e = inner.expression
        if (ts.isIdentifier(e) && imports.has(e.text)) awaits.push({ node: n, call: inner, ...imports.get(e.text), local: e.text })
        else if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && namespaces.has(e.expression.text)) {
          awaits.push({ node: n, call: inner, file: namespaces.get(e.expression.text), name: e.name.text, local: `${e.expression.text}.${e.name.text}` })
        }
      }
    }
    if (isPushCall(n, routers)) pushes.push(n)
    ts.forEachChild(n, visit)
  }
  visit(sf)

  const hits = []
  for (const aw of awaits) {
    const fn = enclosingFunction(aw.node)
    if (!fn) continue
    const callRev = revalidateArgOf(aw.call)
    if (index.mayRevalidate(aw.file, aw.name, callRev, aw.call.arguments.length)) continue
    const why =
      callRev === 'false'
        ? `${aw.local} is called with { revalidate: false }`
        : index.analysisOf(aw.file)?.effects(aw.name)?.some((e) => REVALIDATE_FNS.has(e.callee))
          ? `${aw.local} revalidates only with { revalidate: true } and this call does not pass it`
          : `${aw.local} reaches no revalidatePath/revalidateTag/updateTag`
    for (const push of pushes) {
      if (push.getStart(sf) <= aw.node.getEnd()) continue
      if (enclosingFunction(push) !== fn) continue
      if (exclusiveArms(aw.node, push) || inCatch(push)) continue
      // the handler picks the call per path (`redirectTo ? await del(id, { revalidate: true }) : await del(id)`): a clean
      // call of the same action in an arm exclusive with this one covers it
      if (awaits.some((o) => o !== aw && o.file === aw.file && o.name === aw.name && enclosingFunction(o.node) === fn && index.mayRevalidate(o.file, o.name, revalidateArgOf(o.call), o.call.arguments.length) && exclusiveArms(aw.node, o.node))) continue
      const reason = optOutReason(push, sf, lines)
      if (reason) continue
      const { line, character } = sf.getLineAndCharacterOfPosition(push.getStart(sf))
      hits.push({
        line: line + 1,
        col: character + 1,
        action: aw.local,
        why: reason === '' ? `${why} (push-revalidate-ok needs a reason)` : why,
        code: push.getText(sf).split('\n')[0],
        awaitLine: sf.getLineAndCharacterOfPosition(aw.node.getStart(sf)).line + 1,
      })
    }
  }
  return hits.sort((a, b) => a.line - b.line || a.col - b.col)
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

/** Scan `files` (default: the tracked tree). `scanned` counts files read; `missing` lists tracked-but-absent ones. */
export function scanTree(files = listSourceFiles(), cwd = process.cwd()) {
  const index = makeActionIndex({ cwd })
  const hits = []
  const missing = []
  for (const file of files) {
    let text
    try {
      text = readFileSync(`${cwd}/${file}`, 'utf8')
    } catch (e) {
      if (e && e.code === 'ENOENT') { missing.push(file); continue }
      throw e
    }
    if (isUseServerSource(text, file)) continue // a server module: no router
    for (const h of findPushSites(text, file, index)) hits.push({ file, ...h })
  }
  return { scanned: files.length - missing.length, hits, missing }
}

// ── anti-blindness: does the matcher still bite? ──────────────────────────────
// A tiny virtual repo: one 'use server' module with an always-, an opt-in-, a default-on-, a never-revalidating
// and a helper-chained action, and a client file exercising flagged / passed / opted-out shapes.
const SELF_FILES = {
  'srv/actions.ts': `'use server'
import { revalidatePath } from 'next/cache'
import { bump } from './helper'
import * as h from './helper'
export async function always() { revalidatePath('/x') }
export async function never() { return 1 }
export async function optIn(opts: { revalidate?: boolean } = {}) { if (opts.revalidate === true) revalidatePath('/x') }
export async function defaultOn(opts: { revalidate?: boolean } = {}) { if (opts.revalidate !== false) revalidatePath('/x') }
export async function viaHelper() { await bump() }
export async function viaNs() { await h.bump() }
`,
  'srv/helper.ts': `import { revalidatePath } from 'next/cache'
export async function bump() { revalidatePath('/y') }
`,
  'srv/Client.tsx': `'use client'
import { useRouter } from 'next/navigation'
import * as ns from './actions'
import { always, never, optIn, defaultOn, viaHelper, viaNs } from './actions'
export function C() {
  const router = useRouter()
  async function a() { await never(); router.push('/1') } // FLAG
  async function b() { await optIn(); router.push('/2') } // FLAG
  async function c() { await optIn({ revalidate: true }); router.push('/3') }
  async function d() { await always(); router.push('/4') }
  async function e() { await defaultOn({ revalidate: false }); router.replace('/5') } // FLAG
  async function f() {
    await never()
    // push-revalidate-ok: target page is never revisited
    router.push('/6')
  }
  async function g() { await viaHelper(); router.push('/7') }
  async function h() { if (x) { await never() } else { router.push('/8') } }
  async function i() { router.push('/9'); await never() }
  async function j() {
    await never()
    // push-revalidate-ok:
    router.push('/10') // FLAG
  }
  async function k() { await never(); [1].forEach(() => router.push('/11')) }
  async function l() { await ns.never(); router.push('/12') } // FLAG
  async function m() { await viaNs(); router.push('/13') }
  async function n() { try { await never() } catch { router.push('/14') } }
  async function o() { const r = x ? await optIn({ revalidate: true }) : await optIn(); router.push('/15') }
}
`,
}
export function selfTest() {
  const index = makeActionIndex({
    cwd: '/virtual',
    readText: (f) => {
      if (f in SELF_FILES) return SELF_FILES[f]
      throw new Error('ENOENT')
    },
    resolve: (spec, from) => {
      const base = normalize(join(dirname(from), spec))
      return [base, `${base}.ts`, `${base}.tsx`].find((c) => c in SELF_FILES) ?? null
    },
  })
  const got = findPushSites(SELF_FILES['srv/Client.tsx'], 'srv/Client.tsx', index).map((h) => h.line)
  // Flagged: no revalidate (a), opt-in not passed (b), default-on passed false (e), a bare marker without a reason (j),
  // a namespace call (l). Clean: opt-in passed (c), always (d), reasoned opt-out (f), a revalidating helper (g), sibling
  // arms (h), push before the await (i), push in a nested callback (k), a namespace-reached helper (m), a catch (n).
  const want = SELF_FILES['srv/Client.tsx'].split('\n').flatMap((l, i) => (l.includes('// FLAG') ? [i + 1] : []))
  return JSON.stringify(got) === JSON.stringify(want) ? null : `expected lines ${JSON.stringify(want)}, got ${JSON.stringify(got)}`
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
        'check-push-revalidate: SELF-TEST FAILED — the matcher is broken,',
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
          'check-push-revalidate: the scan is almost certainly blind.',
          ...blind.map((b) => `  ${b}`),
          'Fix the file listing, or lower DIR_FLOORS deliberately in the same commit that removed the files.',
        ],
      }
    }
  }
  const { scanned, hits, missing } = scanTree(files)
  const note = missing.length
    ? [`⚠ push-revalidate guard: skipped ${missing.length} tracked file(s) missing on disk: ${missing.join(', ')}`]
    : []
  if (hits.length === 0) {
    return { code: 0, out: [...note, `✓ push-revalidate guard: ${scanned} files scanned (${fmtCounts(files)}), no push after a non-revalidating action`], err: [] }
  }
  const err = [...note, `\n✗ push-revalidate guard: ${hits.length} site(s) in ${scanned} files\n`]
  for (const h of hits) err.push(`  ${h.file}:${h.line}:${h.col}  ${h.action}\n      ${h.why}\n      ${h.code.slice(0, 120)}`)
  err.push(`
On Next 16 Back/Forward replays PRE-ACTION data after \`await action(); router.push()\` unless the action revalidated
(docs/agent-guide/hard-rules.md#h21).

Fix: make the action revalidate — an opt-in \`{ revalidate: true }\` passed only by the pushing caller when other callers
\`router.refresh()\` (see deleteMovementReport) — or, when Back freshness is irrelevant, put
\`// push-revalidate-ok: <reason>\` on the line above the push.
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
