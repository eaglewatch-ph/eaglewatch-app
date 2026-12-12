// Rule set for lint:safe-refresh, on the TypeScript AST via scripts/lib/error-ratchet.mjs (same per-file count ratchet as
// lint:raw-error-text). A BARE `router.refresh()` must not be added: Next 16.4.3 hard-reloads the page when a refresh's own request fails
// (offline: the service worker serves /offline and unsaved edits are lost), so every refresh goes through useSafeRefresh()
// (lib/ui/safe-refresh.ts, docs/agent-guide/hard-rules.md#h34). Legacy sites live in scripts/safe-refresh-baseline.json.
//
// What is flagged (a zero-argument call unless noted):
//   R1  `<x>.refresh()` where <x> LEXICALLY resolves to a `useRouter()` result of 'next/navigation': `const router = useRouter()`,
//       `useRouter().refresh()`, `const r = router` (simple aliases), a parameter / variable typed `AppRouterInstance`, and
//       `ref.current.refresh()` where `ref = useRef(<a router>)`. `ns.useRouter()` of `import * as ns from 'next/navigation'` counts.
//   R2  `<x>.refresh()` where the receiver is NAMED `router` (`props.router.refresh()`, a `router` parameter): routers travel as props
//       and parameters, which no lexical resolution can follow.
//   R3  a call of a refresh ALIAS: `const { refresh } = useRouter()` (or of a router) then `refresh()`, `const r = router.refresh`,
//       `const r = router.refresh.bind(router)`.
//   R4  `router.refresh` used as a VALUE, not called (`onClick={router.refresh}`, `setTimeout(router.refresh, 1)`, `.then(router.refresh)`),
//       which is the same bare refresh, also through `(…)`, `as T`, `!` and an inline `.bind(router)` / `.call(router)` (`onClick={router.refresh.bind(router)}`);
//       so is a refresh ALIAS used as a value (`const { refresh } = useRouter()` then `onClick={refresh}`). Creating an alias (`const r = router.refresh`)
//       counts here and its call counts as R3: both go when it is converted. Not flagged: a dependency array, a `.bind(…)` kept in a variable (its call is R3).
// Opt out in place: `// bare-refresh-ok: <reason>` as a REAL comment on a line the node spans or alone on the line above (reason mandatory).
// Resolution is lexical on the parsed tree (parameters, block/function/module scopes, imports); there is no type checker, so a router
// reached any other way (a prop with another name, a context) is only caught when it is named `router`.
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { collectHits, parseSource, unwrap } from './error-ratchet.mjs'

const NAV = 'next/navigation'
const fixtures = (name) => fileURLToPath(new URL(`../fixtures/${name}/`, import.meta.url))

/** [name, declaration node] pairs a binding name introduces (the node is the VariableDeclaration / BindingElement / Parameter). */
function bindingNames(name, decl, out) {
  if (ts.isIdentifier(name)) { out.push([name.text, decl]); return }
  for (const el of name.elements) if (ts.isBindingElement(el)) bindingNames(el.name, el, out)
}

/** The names a scope node declares directly (no hoisting of `var` out of nested blocks: rare in this codebase). */
function declsOf(scope) {
  const out = []
  const statements = (list) => {
    for (const st of list) {
      if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) bindingNames(d.name, d, out)
      else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) out.push([st.name.text, st])
      else if (ts.isImportDeclaration(st) && st.importClause) {
        const c = st.importClause
        if (c.name) out.push([c.name.text, c])
        if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) out.push([c.namedBindings.name.text, c.namedBindings])
        else if (c.namedBindings) for (const el of c.namedBindings.elements) out.push([el.name.text, el])
      }
    }
  }
  if (ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope)) statements(scope.statements)
  else if (ts.isFunctionLike(scope)) for (const p of scope.parameters) bindingNames(p.name, p, out)
  else if ((ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) && scope.initializer && ts.isVariableDeclarationList(scope.initializer))
    for (const d of scope.initializer.declarations) bindingNames(d.name, d, out)
  else if (ts.isCatchClause(scope) && scope.variableDeclaration) bindingNames(scope.variableDeclaration.name, scope.variableDeclaration, out)
  return out
}

const declCache = new WeakMap()
const declsOfCached = (scope) => {
  let v = declCache.get(scope)
  if (!v) { v = declsOf(scope); declCache.set(scope, v) }
  return v
}
/** The declaration node `id` lexically resolves to, or null (a global / undeclared name). */
function resolve(id) {
  for (let n = id.parent; n; n = n.parent) {
    const hit = declsOfCached(n).find(([name]) => name === id.text)
    if (hit) return hit[1]
  }
  return null
}

const isNavImport = (decl, importedName) => {
  if (!decl) return false
  const spec = ts.isImportSpecifier(decl) ? decl : null
  if (!spec) return false
  const imp = spec.parent.parent.parent
  return ts.isStringLiteral(imp.moduleSpecifier) && imp.moduleSpecifier.text === NAV && (spec.propertyName ?? spec.name).text === importedName
}
const isNavNamespace = (decl) => !!decl && ts.isNamespaceImport(decl) && ts.isStringLiteral(decl.parent.parent.moduleSpecifier) && decl.parent.parent.moduleSpecifier.text === NAV

/** `useRouter()` of 'next/navigation' (named, aliased or namespace import). */
function isUseRouterCall(x) {
  if (!ts.isCallExpression(x)) return false
  const c = unwrap(x.expression)
  if (ts.isIdentifier(c)) return isNavImport(resolve(c), 'useRouter')
  return ts.isPropertyAccessExpression(c) && c.name.text === 'useRouter' && ts.isIdentifier(c.expression) && isNavNamespace(resolve(c.expression))
}
const isUseRefCall = (x) => {
  if (!ts.isCallExpression(x)) return false
  const c = unwrap(x.expression)
  return (ts.isIdentifier(c) && c.text === 'useRef') || (ts.isPropertyAccessExpression(c) && c.name.text === 'useRef')
}
const typeIsRouter = (t) => !!t && ts.isTypeReferenceNode(t) && t.typeName.getText().endsWith('AppRouterInstance')

/** Receiver is (an alias of) a `useRouter()` result: resolved lexically. */
function isRouterExpr(e, depth = 0) {
  const x = unwrap(e)
  if (depth > 6) return false
  if (isUseRouterCall(x)) return true
  if (ts.isIdentifier(x)) {
    const d = resolve(x)
    if (d && (ts.isVariableDeclaration(d) || ts.isParameter(d))) {
      if (typeIsRouter(d.type)) return true
      if (ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && d.initializer) return isRouterExpr(d.initializer, depth + 1)
    }
    return false
  }
  // `routerRef.current` where `const routerRef = useRef(router)` (the shape of the helper's own call).
  if (ts.isPropertyAccessExpression(x) && x.name.text === 'current' && ts.isIdentifier(x.expression)) {
    const d = resolve(x.expression)
    if (d && ts.isVariableDeclaration(d) && d.initializer) {
      const init = unwrap(d.initializer)
      return isUseRefCall(init) && init.arguments.length > 0 && isRouterExpr(init.arguments[0], depth + 1)
    }
  }
  return false
}
/** Receiver named `router`: `router`, `props.router`, `this.props.router`. */
function isRouterName(e) {
  const x = unwrap(e)
  return (ts.isIdentifier(x) && x.text === 'router') || (ts.isPropertyAccessExpression(x) && x.name.text === 'router')
}
const accessName = (x) => {
  if (ts.isPropertyAccessExpression(x)) return x.name.text
  if (ts.isElementAccessExpression(x) && ts.isStringLiteralLike(x.argumentExpression)) return x.argumentExpression.text
  return null
}
const receiverOf = (x) => unwrap(x.expression)

/** `<router>.refresh` (the function value), or `<router>.refresh.bind(…)`. */
function isRefreshValue(e, depth = 0) {
  const x = unwrap(e)
  if (depth > 6) return false
  if (accessName(x) === 'refresh' && (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x))) return isRouterExpr(receiverOf(x)) || isRouterName(receiverOf(x))
  if (ts.isCallExpression(x)) {
    const c = unwrap(x.expression)
    return ts.isPropertyAccessExpression(c) && c.name.text === 'bind' && isRefreshValue(c.expression, depth + 1)
  }
  if (ts.isIdentifier(x)) return isRefreshAlias(resolve(x), depth + 1)
  return false
}
/** A declaration that holds the router's refresh function: `const { refresh } = router`, `const r = router.refresh`. */
function isRefreshAlias(d, depth = 0) {
  if (!d || depth > 6) return false
  if (ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && d.initializer) return isRefreshValue(d.initializer, depth + 1)
  if (ts.isBindingElement(d) && ts.isObjectBindingPattern(d.parent) && !d.dotDotDotToken) {
    const key = d.propertyName ? (ts.isIdentifier(d.propertyName) || ts.isStringLiteral(d.propertyName) ? d.propertyName.text : null) : ts.isIdentifier(d.name) ? d.name.text : null
    const owner = d.parent.parent
    return key === 'refresh' && ts.isVariableDeclaration(owner) && !!owner.initializer && (isRouterExpr(owner.initializer) || isRouterName(owner.initializer))
  }
  return false
}

/** An identifier in a position that READS a binding (not a declaration name, a property / attribute / member name, a type or an import). */
function isValueReference(id) {
  const p = id.parent
  if (!p) return false
  if ((ts.isPropertyAccessExpression(p) || ts.isQualifiedName(p)) && (p.name === id || p.right === id)) return false
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionLike(p) || ts.isClassLike(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) ||
    ts.isPropertySignature(p) || ts.isJsxAttribute(p) || ts.isLabeledStatement(p) || ts.isEnumMember(p)) && p.name === id) return false
  if (ts.isBindingElement(p) && (p.name === id || p.propertyName === id)) return false
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isTypeReferenceNode(p) || ts.isBreakOrContinueStatement(p)) return false
  return true
}

/**
 * Judge a refresh VALUE (`router.refresh` or a refresh alias) by what it ends up as: climb out through `(…)`, `as T`, `!`, `<T>x`,
 * `satisfies T` and `.bind(…)` / `.call(…)` / `.apply(…)`, then 'R4' unless the outermost expression is
 *   - the callee of a call (a zero-arg `router.refresh()` / `refresh()` is R1 / R2 / R3; it is only judged here when a bind is in between), or
 *   - the initializer of a variable declaration holding a `.bind(…)` (its call is R3, the alias creation is not counted twice), or
 *   - an element of an array literal (a dependency array).
 * `.call(…)` / `.apply(…)` INVOKE the refresh, so they are always flagged.
 */
function valueUse(node) {
  let top = node
  let bound = false
  for (;;) {
    const p = top.parent
    if ((ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isAsExpression(p) || ts.isTypeAssertionExpression(p) || ts.isSatisfiesExpression(p)) && p.expression === top) top = p
    else if (ts.isPropertyAccessExpression(p) && p.expression === top && ts.isCallExpression(p.parent) && p.parent.expression === p && ['bind', 'call', 'apply'].includes(p.name.text)) {
      if (p.name.text !== 'bind') return 'R4'
      bound = true
      top = p.parent
    } else break
  }
  const parent = top.parent
  if (ts.isCallExpression(parent) && parent.expression === top) return bound ? 'R4' : null
  if (bound && ts.isVariableDeclaration(parent) && parent.initializer === top) return null
  if (ts.isArrayLiteralExpression(parent) && !bound) return null
  if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === top) return null // `router.refresh.name`: not a use of it
  return 'R4'
}

function matchNode(node) {
  if (ts.isCallExpression(node) && node.arguments.length === 0) {
    const c = unwrap(node.expression)
    if (accessName(c) === 'refresh' && (ts.isPropertyAccessExpression(c) || ts.isElementAccessExpression(c))) {
      const recv = receiverOf(c)
      if (isRouterExpr(recv)) return 'R1'
      if (isRouterName(recv)) return 'R2'
      return null
    }
    if (ts.isIdentifier(c) && isRefreshAlias(resolve(c))) return 'R3'
    return null
  }
  if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && accessName(node) === 'refresh') {
    const recv = receiverOf(node)
    return isRouterExpr(recv) || isRouterName(recv) ? valueUse(node) : null
  }
  // A refresh ALIAS used as a value (`onClick={refresh}`, `setTimeout(refresh, 0)`, `.then(refresh)`): the same bare refresh.
  if (ts.isIdentifier(node) && isValueReference(node) && isRefreshAlias(resolve(node))) return valueUse(node)
  return null
}

export const scanParsed = (sf, src) => collectHits(sf, src, 'bare-refresh-ok', matchNode)
/** Hits in a source: [{ line, rule, code }]. `file` picks the parser flavour (default TSX). */
export const scan = (src, file = 'file.tsx') => scanParsed(parseSource(src, file), src)

export const SAFE_REFRESH_RULES = {
  name: 'safe-refresh guard', script: 'scripts/check-safe-refresh.mjs', marker: 'bare-refresh-ok',
  baselinePath: 'scripts/safe-refresh-baseline.json', fixtureDir: fixtures('safe-refresh'),
  // A stale baseline (a lower count, an entry with no sites left) is a warning here, not a failure: the merge queue tests a PR on top of a newer main, and
  // another PR that converted a site there must not turn this PR red. Growth (a higher count, a file missing from the baseline) stays fatal.
  staleIsWarning: true,
  scopeLabel: 'source (app/components/hooks/lib files mentioning refresh)', hints: ['refresh'], needle: 'refresh', inScope: () => true,
  minFiles: 360 /* ~60% of the 601 files mentioning `refresh` the scan saw when the baseline was generated; a scan that sees fewer is blind */,
  scan, scanParsed,
  selfTest: { positive: { R1: 9, R2: 2, R3: 3, R4: 14 }, optout: 4 },
  fixHint: `A bare router.refresh() hard-reloads the page when its own request fails (Next 16.4.3): offline, the service worker serves /offline and
unsaved edits are lost. Use the hook (lib/ui/safe-refresh.ts):  const safeRefresh = useSafeRefresh()  then  void safeRefresh()
(  { silent: true } for background refreshes, { message: UNSAVED_EDITS_TOAST_TEXT } where a form has unsaved edits on screen ).
Recipe: docs/agent-guide/hard-rules.md#h34.  Where a bare refresh is truly right, say so in place:   // bare-refresh-ok: <why>
If you FIXED a site, lower the baseline in this PR:   node scripts/check-safe-refresh.mjs --write-baseline`,
}
