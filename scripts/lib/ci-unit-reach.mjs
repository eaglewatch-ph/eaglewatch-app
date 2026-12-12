// Which Vitest files read a changed file AS TEXT, for the CI planner (scripts/ci-unit-plan.mjs).
//
// `vitest related` follows IMPORTS. A test that reads a file instead (readFileSync(join(process.cwd(), 'app/dashboard/layout.tsx')), the
// way app/dashboard/__tests__/layout-offline-mounts.test.ts does) has no import edge to it, so `related` never selects it. This module
// builds the other half: for every test file, the set of repo paths its code can read as text, and the tests whose reads cannot be told
// statically (those are "always run" in the plan).
//
// DEPENDENCY REACH (Codex F2). The read need not be in the test file: a test that imports a helper which reads a migration reads it too
// (scripts/__tests__/rls-differential.test.ts reaches scripts/sql-arms/20261013090600-rls-b1-differential.mjs, which reads migrations). So
// for each test this follows import edges (relative, and the `@/` alias to the repo root: the only alias vitest.config.ts / tsconfig.json
// define) transitively, bounded by MAX_MODULES, and takes the union of every reachable module's reads.
//
// FAIL CLOSED. A test goes into the always-run set (with the reason) when any module it reaches
//   - has an fs read whose path cannot be resolved to a repo path statically,
//   - walks the filesystem (the shared SCAN pattern of quick-unit-scan-tests.mjs), or uses import.meta.glob,
//   - imports dynamically with a non-literal specifier,
//   - touches child_process (a spawned script reads anything),
//   - imports something this resolver cannot follow (an unknown alias, a relative path that is not a tracked file), or
//   - the reach exceeds MAX_MODULES (not proven bounded).
// A helper that reads through a parameter and is EXPORTED (or has no call site in its module) is unresolved too: its callers are in other
// modules and arguments are not followed across modules. An import of a data / asset file that is not tracked (deleted or renamed by the change
// under test) is recorded as a read of its would-be path, so a change to that path selects the importer (`vitest related` cannot start from it).
// Reads of a temp directory (os.tmpdir(), mkdtemp*) are not repo reads and are ignored.
//
// WHAT IS RESOLVED (TypeScript AST, no execution): string / no-substitution template literals, `+` and template concatenation, join /
// resolve / normalize / dirname (as a bare name or on `path` / `posix`, never `[..].join` or `require.resolve`), process.cwd(), __dirname, __filename, import.meta.{url,dirname,filename}, new URL(rel, import.meta.url),
// fileURLToPath, module-level `const x = <resolvable>` (all declarations of a name must agree), a local helper called with literals
// (`const read = (rel) => readFileSync(join(ROOT, rel))` then `read('docs/x.md')`; every use of the helper must be such a call), and a
// local value helper inlined (`const abs = (p) => join(ROOT, p)`). Anything else is "unresolved".
//
// Pure: takes the tracked paths and a read function; no filesystem access of its own.
import ts from 'typescript'
import { SCAN, TEST_FILE, resolveImport } from './quick-unit-scan-tests.mjs'

/** More modules than this reachable from one test = reach not proven bounded, so the test always runs. */
export const MAX_MODULES = 3000

const CODE = /\.(?:[cm]?[jt]sx?)$/
// A read of any receiver (`fs.readFileSync`, `host.readFile`, `ts.sys.readFile` ...): conservative, an unknown path then runs the test.
const CORE_READ_FNS = new Set([
  'readFileSync', 'readFile', 'createReadStream', 'existsSync', 'statSync', 'lstatSync', 'accessSync', 'openSync',
  'readlinkSync', 'realpathSync', 'copyFileSync', 'cpSync', 'openAsBlob',
])
// Names too common elsewhere (`window.open`) to count unless the receiver is an fs object or the name is imported from fs.
const FS_ONLY_READ_FNS = new Set(['access', 'stat', 'lstat', 'open', 'readlink', 'realpath', 'copyFile', 'cp', 'exists'])
const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises'])
const FS_OBJECTS = new Set(['fs', 'fsp', 'promises'])
const TMP_FNS = new Set(['tmpdir', 'mkdtemp', 'mkdtempSync'])
const CHILD_PROCESS = /(?:from\s*|require\s*\(\s*|import\s*\(\s*)['"](?:node:)?child_process['"]/
const IMPORT_META_GLOB = /\bimport\.meta\.glob\b/
// vi.mock(path) of a module that is not a tracked file is a fiction (nothing loads it), so it is not an unresolved import; the importActual family loads the real one
const SOFT_MOCK_FNS = new Set(['mock', 'doMock', 'unmock', 'doUnmock'])
const MOCK_FNS = new Set([...SOFT_MOCK_FNS, 'importActual', 'importMock', 'importOriginal'])
const MAX_INLINE_DEPTH = 4

// ── values the evaluator produces ────────────────────────────────────────────
const EXT = { t: 'ext' } // a path outside the repo (temp dir, absolute path, a file descriptor)
const str = (v) => ({ t: 's', v })
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function joinPaths(parts) {
  const out = []
  for (const p of parts) {
    for (const seg of String(p).split('/')) {
      if (seg === '' || seg === '.') continue
      if (seg === '..') {
        if (out.length === 0) return null // climbs out of the repo
        out.pop()
      } else out.push(seg)
    }
  }
  return out.join('/')
}

const scriptKind = (p) => (/\.[jt]sx$/.test(p) ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
// join / resolve / normalize / dirname are path functions only as a bare name or on a path-like receiver (`path`, `posix`, `path.posix` ...);
// `[a, b].join('/')` and `require.resolve(x)` are not, and are left unresolved
const PATH_OBJECTS = new Set(['path', 'posix', 'win32', 'nodePath'])
const isPathCall = (call) => {
  const e = call.expression
  if (ts.isIdentifier(e)) return true
  if (!ts.isPropertyAccessExpression(e)) return false
  const r = unwrap(e.expression)
  if (ts.isIdentifier(r)) return PATH_OBJECTS.has(r.text)
  return ts.isPropertyAccessExpression(r) && ts.isIdentifier(r.expression) && r.expression.text === 'path' && (r.name.text === 'posix' || r.name.text === 'win32')
}
const calleeName = (call) => {
  const e = call.expression
  if (ts.isIdentifier(e)) return e.text
  if (ts.isPropertyAccessExpression(e)) return e.name.text
  return null
}
const unwrap = (n) => {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n) || ts.isAwaitExpression(n)) n = n.expression
  return n
}
const isImportMeta = (n) => ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword

/**
 * One module's own facts (not its dependencies').
 * @returns {{ imports: string[], softImports: string[], reads: string[], flags: string[] }} imports: every specifier; softImports: vi.mock paths; reads: repo-relative paths read as text;
 *   flags: why a test reaching this module cannot be narrowed (see the header)
 */
export function analyzeModule(path, source) {
  const imports = []
  const softImports = []
  const reads = new Set()
  const flags = []
  const flag = (why, node) => {
    const line = node ? sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 : 0
    flags.push(line ? `${why} (${path}:${line})` : `${why} (${path})`)
  }
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, scriptKind(path))
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''

  if (SCAN.test(source) || IMPORT_META_GLOB.test(source)) flag('walks the filesystem', null)
  if (CHILD_PROCESS.test(source)) flag('uses child_process', null)

  // pass 1: declarations, fs aliases, every call
  const decls = new Map() // name -> initializer expressions
  const fnDecls = new Map() // name -> function declaration
  const fsObjects = new Set(FS_OBJECTS)
  const fsNamed = new Set() // local names imported/destructured from an fs module
  const calls = []
  const exportedNames = new Set() // names this module exports: their callers are in other modules
  const identUses = new Map() // name -> identifier nodes (every reference except declarations)
  const visit = (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier)) {
      imports.push(n.moduleSpecifier.text)
      if (FS_MODULES.has(n.moduleSpecifier.text) && n.importClause) {
        const c = n.importClause
        if (c.name) fsObjects.add(c.name.text)
        if (c.namedBindings) {
          if (ts.isNamespaceImport(c.namedBindings)) fsObjects.add(c.namedBindings.name.text)
          else for (const el of c.namedBindings.elements) (el.propertyName?.text === 'promises' || el.name.text === 'promises' ? fsObjects : fsNamed).add(el.name.text)
        }
      }
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteralLike(n.moduleSpecifier)) {
      imports.push(n.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(n) && n.exportClause && ts.isNamedExports(n.exportClause)) {
      for (const el of n.exportClause.elements) exportedNames.add((el.propertyName ?? el.name).text)
    } else if (ts.isExportAssignment(n) && ts.isIdentifier(n.expression)) {
      exportedNames.add(n.expression.text)
    } else if (ts.isVariableDeclaration(n) && n.initializer) {
      if (ts.isIdentifier(n.name)) {
        if (ts.isVariableDeclarationList(n.parent) && ts.isVariableStatement(n.parent.parent) && ts.getModifiers(n.parent.parent)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) exportedNames.add(n.name.text)
        const list = decls.get(n.name.text) ?? []
        list.push(n.initializer)
        decls.set(n.name.text, list)
      }
      const init = unwrap(n.initializer)
      // const fs = require('node:fs') / const { readFileSync } = require('node:fs') / const fs = await import('node:fs')
      const req = ts.isCallExpression(init) ? init : null
      const spec = req && (calleeName(req) === 'require' || req.expression.kind === ts.SyntaxKind.ImportKeyword) && req.arguments[0]
      if (spec && ts.isStringLiteralLike(spec) && FS_MODULES.has(spec.text)) {
        if (ts.isIdentifier(n.name)) fsObjects.add(n.name.text)
        else if (ts.isObjectBindingPattern(n.name)) for (const el of n.name.elements) if (ts.isIdentifier(el.name)) (el.propertyName?.getText(sf) === 'promises' || el.name.text === 'promises' ? fsObjects : fsNamed).add(el.name.text)
      }
    } else if (ts.isFunctionDeclaration(n) && n.name) {
      fnDecls.set(n.name.text, n)
      if (ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) exportedNames.add(n.name.text)
    } else if (ts.isCallExpression(n)) {
      calls.push(n)
    } else if (ts.isIdentifier(n)) {
      const p = n.parent
      const isDecl =
        (ts.isVariableDeclaration(p) && p.name === n) || (ts.isFunctionDeclaration(p) && p.name === n) || (ts.isParameter(p) && p.name === n) ||
        (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n) || (ts.isBindingElement(p) && p.name === n)
      if (!isDecl) {
        const list = identUses.get(n.text) ?? []
        list.push(n)
        identUses.set(n.text, list)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)

  const fnOf = (name) => {
    if (fnDecls.has(name)) return fnDecls.get(name)
    const inits = (decls.get(name) ?? []).map(unwrap)
    return inits.length === 1 && (ts.isArrowFunction(inits[0]) || ts.isFunctionExpression(inits[0])) ? inits[0] : null
  }
  const fnBodyExpr = (fn) => {
    if (!fn.body) return null
    if (!ts.isBlock(fn.body)) return fn.body
    const ret = fn.body.statements.length === 1 && ts.isReturnStatement(fn.body.statements[0]) ? fn.body.statements[0].expression : null
    return ret ?? null
  }
  const enclosingFn = (n) => {
    for (let p = n.parent; p; p = p.parent) if (ts.isFunctionLike(p)) return p
    return null
  }
  const fnName = (fn) => {
    if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text
    const p = fn.parent
    return p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) ? p.name.text : null
  }
  const paramIndexOf = (id) => {
    for (let p = id.parent; p; p = p.parent) {
      if (ts.isFunctionLike(p)) {
        const i = p.parameters.findIndex((q) => ts.isIdentifier(q.name) && q.name.text === id.text)
        if (i >= 0) return { fn: p, idx: i }
      }
    }
    return null
  }

  /** Value of an expression: {t:'s',v} | EXT | {t:'param',fn,idx,pre} | null (cannot tell). `env` binds inlined helper parameters. */
  const ev = (node, env, seen, depth) => {
    const n = unwrap(node)
    if (ts.isStringLiteralLike(n)) return str(n.text)
    if (ts.isNumericLiteral(n)) return EXT
    if (ts.isTemplateExpression(n)) {
      let cur = str(n.head.text)
      for (const span of n.templateSpans) {
        const v = ev(span.expression, env, seen, depth)
        cur = concat(cur, v)
        if (!cur) return null
        cur = concat(cur, str(span.literal.text))
        if (!cur) return null
      }
      return cur
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) return concat(ev(n.left, env, seen, depth), ev(n.right, env, seen, depth))
    if (ts.isIdentifier(n)) {
      if (n.text === '__dirname') return str(dir)
      if (n.text === '__filename') return str(path)
      if (env.has(n.text)) return env.get(n.text)
      const pi = paramIndexOf(n)
      if (pi) {
        const name = fnName(pi.fn)
        return name ? { t: 'param', fn: name, idx: pi.idx, pre: '' } : null
      }
      if (seen.has(n.text)) return null
      const inits = decls.get(n.text)
      if (!inits || inits.length === 0) return null
      const vals = inits.map((i) => ev(i, env, new Set([...seen, n.text]), depth))
      return vals.every((v) => v && same(v, vals[0])) ? vals[0] : null
    }
    if (ts.isPropertyAccessExpression(n)) {
      if (isImportMeta(n.expression)) {
        if (n.name.text === 'url' || n.name.text === 'filename') return str(path)
        if (n.name.text === 'dirname') return str(dir)
      }
      return null
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'URL' && n.arguments?.length === 2) {
      const rel = ev(n.arguments[0], env, seen, depth)
      const base = unwrap(n.arguments[1])
      if (rel?.t === 's' && ts.isPropertyAccessExpression(base) && isImportMeta(base.expression) && base.name.text === 'url') {
        const r = joinPaths([dir, rel.v])
        return r === null ? EXT : str(r)
      }
      return null
    }
    if (ts.isCallExpression(n)) {
      const name = calleeName(n)
      const args = n.arguments
      if (name === 'cwd' && args.length === 0) return { t: 's', v: '', cwd: true } // the repo root; a '/dir' appended to it is still inside the repo
      if (TMP_FNS.has(name)) return EXT
      if (name === 'fileURLToPath' && args.length === 1) return ev(args[0], env, seen, depth)
      if (name === 'dirname' && args.length === 1 && isPathCall(n)) {
        const v = ev(args[0], env, seen, depth)
        if (v === EXT) return EXT
        if (v?.t !== 's') return null
        return str(v.v.includes('/') ? v.v.slice(0, v.v.lastIndexOf('/')) : '')
      }
      if (name === 'realpathSync' && args.length >= 1) return ev(args[0], env, seen, depth)
      if ((name === 'join' || name === 'resolve' || name === 'normalize') && isPathCall(n)) {
        const vals = [...args].map((a) => ev(a, env, seen, depth))
        if (vals.some((v) => v === null)) return null
        if (vals.some((v) => v === EXT)) return EXT
        const params = vals.filter((v) => v.t === 'param')
        if (params.length > 1 || (params.length === 1 && vals[vals.length - 1].t !== 'param')) return null
        const strs = vals.filter((v) => v.t === 's').map((v) => v.v)
        if (vals.some((v) => v.t === 's' && !v.cwd && v.v.startsWith('/'))) return EXT // an absolute path: outside the repo
        const joined = joinPaths(strs)
        if (joined === null) return EXT
        return params.length ? { ...params[0], pre: joined } : str(joined)
      }
      // a local value helper, inlined: const abs = (p) => join(ROOT, p)
      if (ts.isIdentifier(n.expression) && depth < MAX_INLINE_DEPTH) {
        const fn = fnOf(n.expression.text)
        const body = fn && fnBodyExpr(fn)
        if (fn && body && !seen.has(`fn:${n.expression.text}`)) {
          const bound = new Map(env)
          for (let i = 0; i < fn.parameters.length; i++) {
            const p = fn.parameters[i]
            if (!ts.isIdentifier(p.name)) return null
            const v = i < args.length ? ev(args[i], env, seen, depth) : null
            if (v === null) return null
            bound.set(p.name.text, v)
          }
          return ev(body, bound, new Set([...seen, `fn:${n.expression.text}`]), depth + 1)
        }
      }
    }
    return null
  }

  function concat(a, b) {
    if (!a || !b) return null
    if (a === EXT || b === EXT) return EXT
    if (a.t === 's' && a.cwd && b.t === 's') return { t: 's', v: a.v + b.v, cwd: true } // cwd + '/docs' stays repo-relative
    if (b.t === 's' && b.v === '') return a
    if (a.t === 's' && a.v === '') return b
    if (a.t === 's' && b.t === 's') return str(a.v + b.v)
    if (a.t === 's' && b.t === 'param') return { ...b, pre: a.v + b.pre }
    return null
  }

  const toRepoPath = (v) => {
    if (v === EXT) return null
    const p = joinPaths([v.v])
    return p === null || p === '' ? null : p
  }

  const isFsRead = (call) => {
    const e = call.expression
    const name = calleeName(call)
    if (!name) return false
    if (CORE_READ_FNS.has(name)) return true
    if (!FS_ONLY_READ_FNS.has(name)) return false
    if (ts.isIdentifier(e)) return fsNamed.has(e.text)
    if (ts.isPropertyAccessExpression(e)) {
      const base = unwrap(e.expression)
      if (ts.isIdentifier(base)) return fsObjects.has(base.text)
      return ts.isPropertyAccessExpression(base) && ts.isIdentifier(base.expression) && fsObjects.has(base.expression.text) && base.name.text === 'promises'
    }
    return false
  }

  const helperSites = new Map() // helper name -> param reads to resolve at its call sites [{ idx, pre, node }]
  for (const call of calls) {
    const name = calleeName(call)
    const callee = unwrap(call.expression)
    // imports / mocks
    if (callee.kind === ts.SyntaxKind.ImportKeyword || name === 'require' || (name && MOCK_FNS.has(name) && ts.isPropertyAccessExpression(callee))) {
      const a = call.arguments[0]
      if (a && ts.isStringLiteralLike(a)) (SOFT_MOCK_FNS.has(name) ? softImports : imports).push(a.text)
      else if (callee.kind === ts.SyntaxKind.ImportKeyword || name === 'require') flag('imports a module by a computed specifier', call)
      else if (a && !ts.isArrowFunction(a)) flag('mocks / imports a module by a computed specifier', call)
      continue
    }
    if (!isFsRead(call)) continue
    const a0 = call.arguments[0]
    if (!a0) continue
    const v = ev(a0, new Map(), new Set(), 0)
    if (v === null) flag(`reads a file whose path is not statically known (${name})`, call)
    else if (v === EXT) continue
    else if (v.t === 's') {
      const p = toRepoPath(v)
      if (p) reads.add(p)
    } else {
      const list = helperSites.get(v.fn) ?? []
      list.push({ idx: v.idx, pre: v.pre, node: call })
      helperSites.set(v.fn, list)
    }
  }
  // a read through a helper parameter: resolve at every call site; any non-call use of the helper, or a site whose argument is not a literal path, is unresolved
  for (const [helper, sites] of helperSites) {
    // an exported helper is called from other modules, whose arguments are not analysed across modules: unresolved
    if (exportedNames.has(helper)) {
      flag(`reads a file through exported helper ${helper}(...): its callers are in other modules`, sites[0].node)
      continue
    }
    const uses = identUses.get(helper) ?? []
    const callNodes = new Set(calls.filter((c) => ts.isIdentifier(unwrap(c.expression)) && unwrap(c.expression).text === helper).map((c) => unwrap(c.expression)))
    if (callNodes.size === 0) {
      flag(`reads a file through helper ${helper}(...) that has no call site here`, sites[0].node)
      continue
    }
    if (uses.some((u) => !callNodes.has(u))) {
      flag(`reads a file through helper ${helper}(...) that is also used as a value`, sites[0].node)
      continue
    }
    for (const c of calls) {
      const ce = unwrap(c.expression)
      if (!ts.isIdentifier(ce) || ce.text !== helper) continue
      for (const s of sites) {
        const arg = c.arguments[s.idx]
        // a call inside the helper itself (recursion) or inside another function's parameter is not resolvable here
        const v = arg ? ev(arg, new Map(), new Set(), 0) : null
        if (v?.t === 's') {
          const p = toRepoPath(str(joinPaths([s.pre, v.v]) ?? ''))
          if (p) reads.add(p)
        } else if (v === EXT) continue
        else flag(`reads a file through helper ${helper}(...) called with a path that is not statically known`, c)
      }
    }
  }
  return { imports, softImports, reads: [...reads], flags }
}

/**
 * For every test: the repo paths its reachable code reads as text, and why it must always run.
 * @param {string[]} trackedPaths repo-relative posix paths of every tracked file
 * @param {(path: string) => string | null} read file source or null
 * @param {{ skip?: (p: string) => boolean, maxModules?: number }} [opts] skip: test files to leave out (default: none; vitest's own exclusions are e2e/ and node_modules/)
 * @returns {{ readsByTest: Map<string, Set<string>>, alwaysRun: Map<string, string[]>, tests: string[], stats: { modules: number, maxReach: number } }}
 */
export function buildReach(trackedPaths, read, { skip = (p) => p.startsWith('e2e/') || p.split('/').includes('node_modules'), maxModules = MAX_MODULES } = {}) {
  const tracked = new Set(trackedPaths)
  const cache = new Map() // module -> { deps: string[], reads, flags } | null
  const moduleInfo = (p) => {
    if (cache.has(p)) return cache.get(p)
    let info = null
    const src = CODE.test(p) ? read(p) : null
    if (src !== null) {
      try {
        const a = analyzeModule(p, src)
        const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''
        const deps = []
        const flags = [...a.flags]
        const assets = [] // imported data / asset files that are not tracked at head (deleted or renamed by the change under test)
        const follow = (specs, soft) => {
          for (const spec of specs) {
            if (spec.startsWith('./') || spec.startsWith('../')) deps.push(resolveSpec(tracked, dir, spec, p, soft ? [] : flags, spec, assets))
            else if (spec.startsWith('@/')) deps.push(resolveSpec(tracked, '', `./${spec.slice(2)}`, p, soft ? [] : flags, spec, assets))
            else if (soft) continue
            else if (/^(?:[a-z0-9_-]|@[a-z0-9_-]+\/)/i.test(spec) || spec.startsWith('node:')) continue // a package or a node built-in
            else flags.push(`imports ${spec}, an alias the planner cannot follow (${p})`)
          }
        }
        follow(a.imports, false)
        follow(a.softImports, true)
        info = { deps: deps.filter(Boolean), reads: [...a.reads, ...assets], flags }
      } catch (err) {
        info = { deps: [], reads: [], flags: [`could not be parsed: ${err.message} (${p})`] }
      }
    }
    cache.set(p, info)
    return info
  }

  const readsByTest = new Map()
  const alwaysRun = new Map()
  const tests = [...tracked].filter((p) => TEST_FILE.test(p) && !skip(p)).sort()
  let maxReach = 0
  for (const t of tests) {
    const reads = new Set()
    const why = []
    const seen = new Set([t])
    const queue = [t]
    let over = false
    while (queue.length) {
      const m = queue.pop()
      const info = moduleInfo(m)
      if (!info) {
        if (m === t) why.push(`unreadable (${t})`)
        continue
      }
      for (const r of info.reads) reads.add(r)
      for (const f of info.flags) if (why.length < 3) why.push(f)
      for (const d of info.deps) {
        if (seen.has(d)) continue
        if (seen.size >= maxModules) {
          over = true
          break
        }
        seen.add(d)
        queue.push(d)
      }
      if (over) break
    }
    if (over) why.push(`reaches more than ${maxModules} modules (${t})`)
    maxReach = Math.max(maxReach, seen.size)
    readsByTest.set(t, reads)
    if (why.length) alwaysRun.set(t, why)
  }
  return { readsByTest, alwaysRun, tests, stats: { modules: cache.size, maxReach } }
}

function resolveSpec(tracked, dir, spec, from, flags, shown = spec, assets = []) {
  let target = resolveImport(tracked, dir, spec)
  if (!target && /\.(?:m?js|jsx)$/.test(spec)) {
    const stem = spec.replace(/\.(?:m?js|jsx)$/, '')
    for (const ext of ['.ts', '.tsx', '.mts']) {
      target = resolveImport(tracked, dir, stem + ext)
      if (target) break
    }
  }
  if (target) return target
  // an asset or data import that is not tracked is not a code edge; code that does not resolve is something this cannot follow
  // Its would-be path is recorded as a READ of the importing module: when that path is the one a PR deleted or renamed, the importer is selected
  // (`vitest related` cannot start from a file that is gone).
  if (/\.(?:css|scss|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|json|txt|md|sql|yml|yaml)$/i.test(spec)) {
    const p = joinPaths([dir, spec])
    if (p) assets.push(p)
    return null
  }
  flags.push(`imports ${shown}, which is not a tracked file (${from})`)
  return null
}

/**
 * The tests that read any of `changed` (a path, or a directory a read names, counts), for the paths `changed`.
 * @param {Map<string, Set<string>>} readsByTest
 * @param {string[]} changed repo-relative paths (a rename lists both)
 * @returns {string[]} sorted
 */
export function testsReading(readsByTest, changed) {
  const ancestors = (c) => {
    const out = [c]
    for (let i = c.lastIndexOf('/'); i > 0; i = c.lastIndexOf('/', i - 1)) out.push(c.slice(0, i))
    return out
  }
  const touched = new Set(changed.flatMap(ancestors)) // a read names the file or one of its directories
  const out = []
  for (const [test, reads] of readsByTest) {
    for (const r of reads) {
      if (touched.has(r)) {
        out.push(test)
        break
      }
    }
  }
  return out.sort()
}

