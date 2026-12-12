// Rule set for lint:signed-out-catch (#2066 part 4), on the TypeScript AST via scripts/lib/error-ratchet.mjs (same per-file COUNT ratchet
// as lint:raw-error-text / lint:safe-refresh; the baseline starts EMPTY, so every site is a new violation).
//
// WHY: a server-action call made with no session REJECTS (middleware.ts answers the POST with a plain-text 401, lib/auth/signed-out.ts). A
// client catch must therefore (A) show the signed-out note for that rejection, not "check your connection", and (B) not re-read the page:
// a session-less router.refresh() / safeRefresh() / location.reload() is a GET the middleware redirects to /login, which loses the form.
// Brief: ~/claude-notes/handoffs/eaglewatch-2066-files/brief-2066.md; wording helpers: lib/ui/failure-text.ts.
//
// SCOPE: any module under app/ components/ hooks/ lib/ that is not a test, has no top-level 'use server' directive and no
// `import 'server-only'` (a server action's own failure text is server-side; `thrownFailure` already rethrows a signed-out rejection), and
// a page / layout / route / template / default / loading / not-found file without 'use client' (a server component: its catch wraps a
// reader, not a rejected action, and it has no session-less refresh to avoid).
//
// A "catch" is a `catch (x) { … }` / `catch { … }` clause, or the callback of `.catch(fn)` / `.then(_, fn)`. Its "caught variable" is the
// clause binding / first callback parameter (none for `catch {}`, `.catch(() => …)` or a destructured parameter).
//
// NESTED FUNCTIONS (decision): a function written inside a catch (a `setTimeout(() => …)`, `startTransition(() => …)`, a promise
// callback) is part of that catch — the caught variable is in its lexical scope and the text / re-read it produces is still the
// reaction to that failure, merely delayed. So everything under the catch counts, nested functions included. The INNERMOST enclosing
// catch decides which variable must be named (a nested try/catch or `.catch` inside a catch has its own rejection). A nested scope that REDECLARES the caught name (an inner `catch (e)`, a `(e) => …` callback) is not searched for
// the outer catch's isSignedOutRejection(e): that check is about the inner variable.
//
//   A1  a call of failedText / maybeDoneText / loadFailedText (named import under any local name, or `ns.failedText` of a namespace
//       import of failure-text / action-failure) inside a catch that is NOT within the FALLBACK (2nd) argument of
//       `actionFailureText(<the caught variable>, …)` — anywhere inside that argument expression (a ternary, a template…) is fine.
//   A2  a reference to a MODULE-LEVEL const whose initializer contains such a call (`const REJECTED = maybeDoneText(…)`), same rule.
//   A3  a reference to a string-literal const (module level or local: `const SAVE_FAILED = "Couldn't save …"`), or an inline string literal /
//       no-substitution template that reads as a sentence (a space inside: `'Could not save.'`; `setStage('failed')` is a state value, not
//       text), passed to a state setter `setX(<it>)` (also through a ternary / `||` / `??` / template, or as an error|message|text|note|…
//       property of an object argument) inside a catch, same rule as A1: it belongs in the FALLBACK of actionFailureText(<the caught variable>, …).
//       A string that is not handed to a `set[A-Z]…` call in the catch (a log key, a breadcrumb name, a route) is not failure text and is not
//       flagged. A catch around client-side work only (an image compress, a file parse, a canvas, a fetch of a public route) takes the opt-out.
//   B1  a call of safeRefresh (any binding of `useSafeRefresh()`), `<router>.refresh()` (a `useRouter()` binding, `router`, `props.router`)
//       or `<location>.reload()` (location / window.location / document.location / globalThis.location / self.location) inside a catch whose
//       caught variable is not tested by `isSignedOutRejection(<it>)` EARLIER in the same catch's source text (a condition before the re-read:
//       `if (!isSignedOutRejection(e)) await safeRefresh()`, an early return, a `const signedOut = isSignedOutRejection(e)` above it).
//
//   B2  the same re-reads AFTER the try statement (below the catch, `finally` included, in the same function) that run on a boolean flag
//       the catch assigned (`let rejected = false … catch { rejected = true } … if (rejected) await safeRefresh()`, `if (!ok) …`, an early
//       `if (!rejected) return` above it, `rejected && safeRefresh()`) — unless the catch tests isSignedOutRejection(<caught>) anywhere (it can then
//       record it: `signedOut = isSignedOutRejection(e)` and skip the re-read, the #2267 R3-F1 fix in lib/promotion-order/PromotionOrderPreview.tsx)
//       or the re-read itself sits behind an isSignedOutRejection(…) test (`if (!isSignedOutRejection(rejection)) void safeRefresh()`).
//       Reported on the re-read. Only a `catch` clause is followed (a flag set in a `.catch(cb)` callback is not), and only an identifier flag
//       assigned the literal true / false (not `failedRef.current = true`, not a flag the catch derives from another call).
//
// BLIND SPOTS (the scan under-reports; it never invents a site): a failure text built by a helper this file cannot see (`reportFailure(e)`
// from another module — that helper is its own file's catch-less code and is judged by the PR that threads `err` into it); a handler
// passed by reference (`.catch(onFail)`); a re-read through a wrapper (`refreshRows()`); a re-read after the catch that is guarded by anything but a flag the catch assigns true/false
// (rule B2 above: a counter, a ref, a state setter, a result object); a failure text held in an object / array / function const, or one
// built by concatenation or a template with substitutions around an inline literal (A3 sees only a string literal const, or an inline
// sentence literal / no-substitution template, handed to a `set…()` call: not `toast.error(…)`, not a template with substitutions); `.refresh` on a receiver this file does not show to be a router; names are matched per file, not per scope (except that a
// name redeclared below the file's top level is not the import, and a B2 flag name redeclared by a function / block between the re-read and the
// scope that declares the catch's flag is another variable: a closure over the SAME binding still counts).
//
// Opt out in place: `// signed-out-ok: <reason>` on the node's line or the line above (reason mandatory).
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { collectComments, hasBareImport, hasDirective, optedOut, parseSource, unwrap } from './error-ratchet.mjs'
import { scopeDeclares } from './ts-global-object.mjs'

const fixtures = (name) => fileURLToPath(new URL(`../fixtures/${name}/`, import.meta.url))
const TEXT_HELPERS = new Set(['failedText', 'maybeDoneText', 'loadFailedText'])
const WORDING_MODULE = /(^|\/)(failure-text|action-failure)$/

/** Is `id` (an identifier whose name is a top-level binding) redeclared below the file's top level on the way up? */
function shadowed(id) {
  for (let n = id.parent; n && !ts.isSourceFile(n); n = n.parent) if (scopeDeclares(n, id.text)) return true
  return false
}

/** Local names for the failure-text / signed-out functions, the module-level consts built from them, and the re-read bindings. */
function fileInfo(sf) {
  const info = { helpers: new Set(), failure: new Set(), signedOut: new Set(), namespaces: new Set(), consts: new Set(), refreshers: new Set(['safeRefresh']), routers: new Set(['router']) }
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || st.importClause.isTypeOnly) continue
    const b = st.importClause.namedBindings
    if (!b || !ts.isStringLiteral(st.moduleSpecifier)) continue
    if (ts.isNamespaceImport(b)) { if (WORDING_MODULE.test(st.moduleSpecifier.text) || st.moduleSpecifier.text.endsWith('/signed-out')) info.namespaces.add(b.name.text); continue }
    for (const el of b.elements) {
      if (el.isTypeOnly) continue
      const imported = (el.propertyName ?? el.name).text
      if (TEXT_HELPERS.has(imported)) info.helpers.add(el.name.text)
      else if (imported === 'actionFailureText') info.failure.add(el.name.text)
      else if (imported === 'isSignedOutRejection') info.signedOut.add(el.name.text)
    }
  }
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const init = unwrap(n.initializer)
      if (ts.isCallExpression(init)) {
        const c = unwrap(init.expression)
        const name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : null
        if (name === 'useSafeRefresh') info.refreshers.add(n.name.text)
        else if (name === 'useRouter') info.routers.add(n.name.text)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  const hasHelperCall = (n) => {
    let found = false
    const v = (x) => { if (!found) { if (isHelperCall(x, info)) found = true; else ts.forEachChild(x, v) } }
    v(n)
    return found
  }
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const)) continue
    for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer && hasHelperCall(d.initializer)) info.consts.add(d.name.text)
  }
  return info
}

/** The callee names a call by import: `name(…)` with `name` in `names` (not shadowed), or `ns.<member in members>(…)` of a wording namespace import. */
function calleeIs(call, names, members, info) {
  const c = unwrap(call.expression)
  if (ts.isIdentifier(c)) return names.has(c.text) && !shadowed(c)
  return ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && members.has(c.name.text) && info.namespaces.has(c.expression.text) && !shadowed(c.expression)
}
const FAILURE_MEMBER = new Set(['actionFailureText'])
const SIGNED_OUT_MEMBER = new Set(['isSignedOutRejection'])
const isHelperCall = (n, info) => ts.isCallExpression(n) && calleeIs(n, info.helpers, TEXT_HELPERS, info)
const isActionFailureCall = (n, info) => ts.isCallExpression(n) && calleeIs(n, info.failure, FAILURE_MEMBER, info)
const isSignedOutCall = (n, info) => ts.isCallExpression(n) && calleeIs(n, info.signedOut, SIGNED_OUT_MEMBER, info)

const isLocationRef = (e) => {
  const x = unwrap(e)
  if (ts.isIdentifier(x)) return x.text === 'location'
  return ts.isPropertyAccessExpression(x) && x.name.text === 'location' && ts.isIdentifier(unwrap(x.expression)) && ['window', 'document', 'globalThis', 'self'].includes(unwrap(x.expression).text)
}
const isRouterRef = (e, info) => {
  const x = unwrap(e)
  if (ts.isIdentifier(x)) return info.routers.has(x.text)
  if (ts.isPropertyAccessExpression(x)) return x.name.text === 'router'
  if (ts.isCallExpression(x)) { const c = unwrap(x.expression); return ts.isIdentifier(c) && c.text === 'useRouter' }
  return false
}
/** A page re-read: safeRefresh() / <router>.refresh() / <location>.reload(). */
function isReread(n, info) {
  if (!ts.isCallExpression(n)) return false
  const c = unwrap(n.expression)
  if (ts.isIdentifier(c)) return info.refreshers.has(c.text)
  if (!ts.isPropertyAccessExpression(c)) return false
  if (c.name.text === 'refresh') return isRouterRef(c.expression, info) || (ts.isIdentifier(unwrap(c.expression)) && info.refreshers.has(unwrap(c.expression).text))
  return c.name.text === 'reload' && isLocationRef(c.expression)
}

/** The `catch` frame a node opens, or null: { binding, region, signedOutAt: [start offsets of isSignedOutRejection(<binding>)] }. */
function frameOf(node, info) {
  let binding = null
  let region = null
  if (ts.isCatchClause(node)) {
    region = node.block
    const d = node.variableDeclaration
    if (d && ts.isIdentifier(d.name)) binding = d.name.text
  } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const call = node.parent
    if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return null
    const name = call.expression.name.text
    if (!((name === 'catch' && call.arguments[0] === node) || (name === 'then' && call.arguments[1] === node))) return null
    region = node
    const p = node.parameters[0]
    if (p && ts.isIdentifier(p.name)) binding = p.name.text
  } else return null
  const signedOutAt = []
  if (binding) {
    const v = (n) => {
      // a nested scope that redeclares the binding (an inner `catch (e)`, a `(e) => …` callback) checks ITS variable, not this one
      if (n !== region && scopeDeclares(n, binding)) return
      if (isSignedOutCall(n, info) && n.arguments[0] && ts.isIdentifier(unwrap(n.arguments[0])) && unwrap(n.arguments[0]).text === binding) signedOutAt.push(n.getStart())
      ts.forEachChild(n, v)
    }
    v(region)
  }
  return { binding, region, signedOutAt }
}

/** Is `node` inside the fallback (2nd) argument of `actionFailureText(<frame.binding>, …)` that itself sits within the frame? */
function wrappedByActionFailure(node, frame, info) {
  if (!frame.binding) return false
  for (let n = node.parent; n && n !== frame.region.parent; n = n.parent) {
    if (!isActionFailureCall(n, info) || n.arguments.length < 2) continue
    const first = unwrap(n.arguments[0])
    const fb = n.arguments[1]
    if (ts.isIdentifier(first) && first.text === frame.binding && node.getStart() >= fb.getStart() && node.getEnd() <= fb.getEnd()) return true
  }
  return false
}

/** A reference to a name as a VALUE (not a declaration, a property name, an object key, an import binding). */
function isValueReference(id) {
  const p = id.parent
  if (!p) return false
  if (ts.isPropertyAccessExpression(p)) return p.expression === id
  if (ts.isPropertyAssignment(p) || ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return p.name !== id && !(ts.isPropertyAssignment(p) && p.name === id)
  if (ts.isBindingElement(p)) return p.name !== id && p.propertyName !== id
  return !ts.isTypeReferenceNode(p)
}

/** A `set[A-Z]…(…)` call (a state setter): `setError(…)`, `props.setError(…)`. */
const isSetterCall = (n) => {
  if (!ts.isCallExpression(n)) return false
  const c = unwrap(n.expression)
  const name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : ''
  return /^set[A-Z]/.test(name)
}
/** A string literal that reads as a sentence (two words or more): `setError('Could not save.')` is failure text, `setStage('failed')` is a state value. */
const SENTENCE = /\S\s+\S/
const FAILURE_PROP = /(error|err|message|msg|text|note|hint|notice|fail)/i

/** Does `id` resolve (nearest declaring scope) to a `const` initialised with a non-empty string literal? */
function isStringLiteralConst(id) {
  for (let n = id.parent; n; n = n.parent) {
    if (!scopeDeclares(n, id.text)) continue
    if (!(ts.isSourceFile(n) || ts.isModuleBlock(n) || ts.isBlock(n))) return false
    for (const st of n.statements) {
      if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const)) continue
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || d.name.text !== id.text || !d.initializer) continue
        const i = unwrap(d.initializer)
        return (ts.isStringLiteral(i) || ts.isNoSubstitutionTemplateLiteral(i)) && i.text.trim() !== ''
      }
    }
    return false
  }
  return false
}

/** Is `id` (a string const reference) shown to the user through a state setter in this catch: `setX(id)`, `setX(a ? id : …)`, `setX({ error: id })`? */
function handedToSetter(id, frame, info) {
  let child = id
  for (let n = id.parent; n && n !== frame.region.parent; n = n.parent) {
    if (ts.isCallExpression(n)) {
      if (isActionFailureCall(n, info) && n.arguments.includes(child)) { child = n; continue } // actionFailureText(<not the caught variable>, TEXT) still yields TEXT
      return n.arguments.includes(child) && isSetterCall(n)
    }
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isTemplateExpression(n) || ts.isTemplateSpan(n) || ts.isObjectLiteralExpression(n)) { child = n; continue }
    if (ts.isConditionalExpression(n)) { if (n.condition === child) return false; child = n; continue }
    if (ts.isBinaryExpression(n)) { if (['+', '||', '??'].includes(n.operatorToken.getText())) { child = n; continue } return false }
    if (ts.isPropertyAssignment(n)) { if (n.initializer !== child || !FAILURE_PROP.test(n.name.getText())) return false; child = n; continue }
    if (ts.isShorthandPropertyAssignment(n)) { if (!FAILURE_PROP.test(n.name.text)) return false; child = n; continue }
    return false
  }
  return false
}

/** { name → Set<boolean> } of the identifiers assigned the literal true / false anywhere under `region`. */
function flagsAssignedIn(region) {
  const flags = new Map()
  const v = (n) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && (n.right.kind === ts.SyntaxKind.TrueKeyword || n.right.kind === ts.SyntaxKind.FalseKeyword)) {
      if (!flags.has(n.left.text)) flags.set(n.left.text, new Set())
      flags.get(n.left.text).add(n.right.kind === ts.SyntaxKind.TrueKeyword)
    }
    ts.forEachChild(n, v)
  }
  v(region)
  return flags
}

/** Does `cond` hold when `name` is true (true), when it is false (false), or does it not name it (null)? */
function polarity(cond, name) {
  const c = unwrap(cond)
  if (ts.isPrefixUnaryExpression(c) && c.operator === ts.SyntaxKind.ExclamationToken) { const p = polarity(c.operand, name); return p === null ? null : !p }
  if (ts.isIdentifier(c)) return c.text === name ? true : null
  if (ts.isBinaryExpression(c) && ['&&', '||'].includes(c.operatorToken.getText())) return polarity(c.left, name) ?? polarity(c.right, name)
  return null
}
const exits = (st) => ts.isReturnStatement(st) || ts.isThrowStatement(st) || (ts.isBlock(st) && st.statements.length > 0 && exits(st.statements[st.statements.length - 1]))

/** Does the re-read at `node` run when `name` has the value `value` (it sits in a branch that tests the flag, or below an early exit on it)? */
function runsOnFlag(node, name, value, fn) {
  let child = node
  for (let n = node.parent; n && n !== fn; n = n.parent) {
    if (ts.isIfStatement(n) && (child === n.thenStatement || child === n.elseStatement)) {
      const p = polarity(n.expression, name)
      if (p !== null && (child === n.thenStatement ? p : !p) === value) return true
    } else if (ts.isConditionalExpression(n) && (child === n.whenTrue || child === n.whenFalse)) {
      const p = polarity(n.condition, name)
      if (p !== null && (child === n.whenTrue ? p : !p) === value) return true
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && child === n.right) {
      const p = polarity(n.left, name)
      if (p !== null && p === value) return true
    } else if (ts.isBlock(n) || ts.isSourceFile(n)) {
      // an early `if (<flag>) return` above the statement holding the re-read: the re-read runs when the flag test is false
      for (const st of n.statements) {
        if (st === child) break
        if (ts.isIfStatement(st) && !st.elseStatement && exits(st.thenStatement)) {
          const p = polarity(st.expression, name)
          if (p !== null && !p === value) return true
        }
      }
    }
    child = n
  }
  return false
}

/** Is the re-read at `node` itself behind a signed-out test (`if (!isSignedOutRejection(rejection)) safeRefresh()`, or below an early `if (isSignedOutRejection(x)) return`)? */
function behindSignedOutTest(node, fn, info) {
  const mentions = (cond) => { let found = false; const v = (x) => { if (!found) { if (isSignedOutCall(x, info)) found = true; else ts.forEachChild(x, v) } }; v(cond); return found }
  let child = node
  for (let n = node.parent; n && n !== fn; n = n.parent) {
    if (ts.isIfStatement(n) && (child === n.thenStatement || child === n.elseStatement) && mentions(n.expression)) return true
    if (ts.isConditionalExpression(n) && child !== n.condition && mentions(n.condition)) return true
    if (ts.isBinaryExpression(n) && child === n.right && mentions(n.left)) return true
    if (ts.isBlock(n) || ts.isSourceFile(n)) {
      for (const st of n.statements) {
        if (st === child) break
        if (ts.isIfStatement(st) && !st.elseStatement && exits(st.thenStatement) && mentions(st.expression)) return true
      }
    }
    child = n
  }
  return false
}

/** A Next.js special file that runs only on the server unless it says 'use client': its catch is around a reader, never a rejected server action. */
const isServerEntry = (sf) => /(^|\/)(page|layout|route|template|default|loading|not-found)\.[cm]?[jt]sx?$/.test(sf.fileName) && !hasDirective(sf, 'use client')
const inScope = (sf) => !hasDirective(sf, 'use server') && !hasBareImport(sf, 'server-only') && !isServerEntry(sf)

export function scanParsed(sf, src) {
  if (!inScope(sf)) return []
  const info = fileInfo(sf)
  if (!info.helpers.size && !info.namespaces.size && !info.consts.size && !/[Rr]efresh|reload|\bcatch\b|\bthen\b/.test(src)) return []
  let comments = null
  const hits = []
  const frames = []
  const report = (node, rule) => {
    const first = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line
    const last = sf.getLineAndCharacterOfPosition(node.getEnd()).line
    comments ??= collectComments(sf)
    if (!optedOut(comments, first, last, 'signed-out-ok')) hits.push({ line: first + 1, rule, code: node.getText(sf).split('\n')[0].trim().slice(0, 140) })
  }
  const flagged = new Set()
  const inCatch = (n) => { for (let a = n.parent; a; a = a.parent) if (frameOf(a, info)) return true; return false }
  /** B2: re-reads below this catch clause that run on a flag the catch assigned, when the catch never tests isSignedOutRejection(<caught>). */
  const flagRereads = (clause, frame) => {
    if (frame.signedOutAt.length) return
    const flags = flagsAssignedIn(clause.block)
    if (!flags.size) return
    let fn = clause.parent
    while (fn && !ts.isFunctionLike(fn) && !ts.isSourceFile(fn)) fn = fn.parent
    if (!fn) return
    // the scope that declares the catch's flag: a re-read guarded by a SAME-NAMED binding declared below it (a nested function's own parameter / local) tests another variable
    const declaredAt = new Map()
    for (const name of flags.keys()) { let d = clause.parent; while (d && !scopeDeclares(d, name)) d = d.parent; declaredAt.set(name, d) }
    const shadowedFlag = (n, name) => { for (let a = n.parent; a && a !== declaredAt.get(name); a = a.parent) if (scopeDeclares(a, name)) return true; return false }
    const v = (n) => {
      if (n.getStart() >= clause.getEnd() && isReread(n, info) && !flagged.has(n.getStart()) && !inCatch(n) && !behindSignedOutTest(n, fn, info)) {
        for (const [name, values] of flags) {
          if (!shadowedFlag(n, name) && [...values].some((val) => runsOnFlag(n, name, val, fn))) { flagged.add(n.getStart()); report(n, 'B2'); break }
        }
      }
      ts.forEachChild(n, v)
    }
    v(fn)
  }
  const visit = (node) => {
    const frame = frameOf(node, info)
    if (frame) frames.push(frame)
    if (frame && ts.isCatchClause(node)) flagRereads(node, frame)
    const top = frames[frames.length - 1]
    if (top) {
      if (isHelperCall(node, info) && !wrappedByActionFailure(node, top, info)) report(node, 'A1')
      else if (ts.isIdentifier(node) && info.consts.has(node.text) && isValueReference(node) && !shadowed(node) && !wrappedByActionFailure(node, top, info)) report(node, 'A2')
      else if (ts.isIdentifier(node) && isValueReference(node) && !wrappedByActionFailure(node, top, info) && handedToSetter(node, top, info) && isStringLiteralConst(node)) report(node, 'A3')
      else if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && SENTENCE.test(node.text) && !wrappedByActionFailure(node, top, info) && handedToSetter(node, top, info)) report(node, 'A3')
      else if (isReread(node, info) && !(top.binding && top.signedOutAt.some((at) => at < node.getStart()))) report(node, 'B1')
    }
    ts.forEachChild(node, visit)
    if (frame) frames.pop()
  }
  visit(sf)
  return hits.sort((a, b) => a.line - b.line)
}
/** Hits in a source: [{ line, rule, code }]. `file` picks the parser flavour (default TSX). */
export const scan = (src, file = 'file.tsx') => scanParsed(parseSource(src, file), src)

export const SIGNED_OUT_CATCH_RULES = {
  name: 'signed-out-catch guard', script: 'scripts/check-signed-out-catch.mjs', marker: 'signed-out-ok',
  baselinePath: 'scripts/signed-out-catch-baseline.json', fixtureDir: fixtures('signed-out-catch'),
  // Like lint:safe-refresh: a stale baseline entry (a site another PR already fixed) warns, growth stays fatal. The baseline is empty today.
  staleIsWarning: true,
  scopeLabel: 'client source (app/components/hooks/lib files that are not server modules and mention failure text, a re-read or a catch)',
  hints: ['failedText', 'maybeDoneText', 'loadFailedText', 'refresh', 'Refresh', 'reload', 'catch', 'then'], needle: '',
  inScope,
  minFiles: 890 /* ~60% of the 1480 files the scan sees since A3/B2 widened it to every client file with a catch or a .then (2026-11-17); a scan that sees fewer is blind */,
  // `directive` is only read by the ratchet's self-test: the positive fixture's text, under this directive, must yield nothing.
  directive: 'use server',
  scan, scanParsed,
  selfTest: { positive: { A1: 8, A2: 1, A3: 7, B1: 8, B2: 5 }, optout: 5 },
  fixHint: `A signed-out server-action call REJECTS; showing "check your connection" sends the user round in circles, and a page re-read after it
(router.refresh / safeRefresh / location.reload) is a session-less GET that the middleware redirects to /login, losing the form (#2066).
In every catch: show   actionFailureText(e, failedText('…'))   (also maybeDoneText / loadFailedText; bind the error: catch (e) / .catch((e) => …)),
and re-read only when   !isSignedOutRejection(e)   (lib/ui/failure-text.ts, lib/auth/signed-out.ts; recipe: components/arrival-soundoff/RecordArrivalModal.tsx).
A site where the caught variable truly cannot be signed-out, say so in place:   // signed-out-ok: <why>
If you FIXED a site, lower the baseline in this PR:   node scripts/check-signed-out-catch.mjs --write-baseline`,
}
