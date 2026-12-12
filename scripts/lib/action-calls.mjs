import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

// Parses a 'use server' module with the TypeScript compiler so "single render
// per click" guards can ask, per exported action: does it (directly, inside a
// closure, or through a same-module helper) call revalidatePath? Does it pass
// { revalidate: false } to submitMovement / transitionMovement? Comments are
// trivia to the parser, so they can neither hide nor fake a call.
//
// Known approximations. Most under-report "reaches" (false negatives), but the parameter-default
// bullets and the last one can OVER-report a revalidate, so a guard built on this helper can read green
// where the real call would not fire:
//  - It stops at the FILE boundary: a call into an imported helper that itself
//    revalidates (e.g. lib/movements/status-transitions.ts) is visible only as a
//    `callsTo` the imported name, never as a reach of what that helper calls.
//  - Object-method helpers are not followed: `const h = { bump() { revalidatePath() } }`
//    then `h.bump()` reads as a property call to `bump`, which never descends.
//  - `{ revalidate: false }` is read only from an inline object literal (optionally
//    cast / parenthesised): a variable option value (`{ revalidate: flag }` = 'other') is not modelled, and a spread
//    (`{ ...opts }`) is 'forwarded'. Properties are read last-wins at a call site as in a default (see below): a repeated
//    key takes its last value, `{ ...x, revalidate: false }` is false. A spread or computed key AFTER the literal is read
//    asymmetrically so it can never credit a revalidate: `{ revalidate: false, ...x }` stays false (a default-on guard
//    keeps failing), `{ revalidate: true, ...x }` is 'forwarded' (never satisfies an opt-in guard).
//    The two kinds of consumer need OPPOSITE safe directions, so the guarantee is stated per consumer (#1740):
//      * revalidateArg / guardsPass / paramState / defaultRevalidateOf (check-push-revalidate, mayRevalidate): a false RED is
//        fine, a false GREEN is not, so `{ revalidate: false, ...x }` reads as 'false' (the call is assumed not to revalidate).
//      * revalidateFalse (the single-render guards, `calls.every((c) => c.revalidateFalse)`): it is PROOF that the call does
//        NOT revalidate, so it is true ONLY for a clean false: no spread, computed key or method after the last
//        `revalidate` literal. `{ revalidate: false, ...rest }` is false there, since `rest` may carry `revalidate: true`.
//  - Parameter defaults are modelled for an OMITTED option (`bump()`), here and in the cross-file hop
//    (mayRevalidate in scripts/check-push-revalidate.mjs): a default that is an inline object literal
//    (`opts = { revalidate: false }`, `= {}` = not passed), a destructured element default
//    (`{ revalidate = false } = {}`, also used when the call passes an object without the key), a destructured
//    parameter default (`{ revalidate } = { revalidate: false }`) or a positional `revalidate = false` is read.
//    A default the analyzer cannot read (a variable, a call, a spread, a `revalidate: someVariable` value, a
//    `...rest` pattern, or several parameters that disagree) keeps the previous reading, "not passed": it never
//    credits an opt-in guard (no new false green) and still passes a default-on guard (the old blind spot).
//    Defaults are matched to a call by argument POSITION only through "was this parameter's slot omitted";
//    a call that passes a plain literal positionally (`bump(true)`) is still read as "not passed".
//    An object default is scanned property by property and the LAST one that can set `revalidate` wins: a repeated
//    key takes its last value, a leading spread is overridden by the literal after it, but a spread, a computed key or a
//    non-literal / shorthand / method `revalidate` AFTER the literal could override it. After `revalidate: false` the
//    default stays false (a default-on guard keeps failing); after `true` it is unreadable (`{ revalidate: true,
//    ...overrides }` is "not passed", never an opt-in).
//  - Parameter defaults are read ONLY for a plain function declaration, an arrow / function initialiser, or a bare alias of
//    one. A function reached through a wrapper CALL (`withUser(async (user, opts = …) => …)`, `cache(fn)`) is never read:
//    the wrapper can inject or drop arguments, so the caller's arguments do not line up with the inner parameters
//    (`save({ foo: 1 })` is `opts = { foo: 1 }`, not an omitted `opts`). Its omitted option reads as "not passed" (#1737).
//  - (over-reports) Any non-literal argument counts as "forwarded", so `bump(id)`
//    called from `save(opts)` keeps the helper's opt-in guard and is judged against
//    the OUTER option, even though the helper never received the options.

// A call site, or a bare-identifier REFERENCE to a function (`xs.forEach(revalidatePath)`,
// `.then(bump)`), which is as good as a call for "does this reach X".
//  - viaProperty: the callee is `obj.name()`. Such a call still MATCHES a target
//    name (so `cache.revalidatePath()` counts) but never descends into a
//    same-module helper that merely shares the name (`db.update()` is not the
//    local `update`).
//  - byReference: the identifier was not called here, only passed/referenced.
//    callsTo() includes these too; revalidateFalse is always false for them.
//  - revalidateFalse: the option is a CLEAN `revalidate: false` (see the per-consumer bullet in the header).
// @typedef {{ callee: string, revalidateFalse: boolean, viaProperty: boolean, byReference: boolean, argCount: number | null }} CallSite

// A function may have several bodies: `export const x = wrap(a, async () => {...})`
// is analysed as every function-valued argument of the (possibly nested) wrapper call.
// Fn = { bodies: ts.Node[], wrapped?: boolean } (wrapped: reached through a call expression, see resolveBodies)

function hasExportModifier(node) {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
}

function unwrap(e) {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) e = e.expression
  return e
}

// Where a module-level name gets its function bodies from, resolved AFTER every
// statement has been seen so declaration order never matters.

// `via.wrapped` is set when a call expression sat between the name and the bodies: `withUser(async (user, opts = …) => …)` may
// pass different arguments to the inner function than its caller wrote, so the bodies' parameter lists mean nothing for a call.
function resolveBodies(e, fns, pending, seen, via) {
  const x = unwrap(e)
  if (ts.isArrowFunction(x) || ts.isFunctionExpression(x)) return [x.body]
  if (ts.isCallExpression(x)) {
    // every function-valued argument of the (possibly nested) wrapper call; a bare
    // identifier argument (`withRateLimit(null, _impl)`) resolves to the local function.
    via.wrapped = true
    return x.arguments.flatMap((a) => resolveBodies(a, fns, pending, seen, via))
  }
  if (ts.isIdentifier(x)) {
    // alias / identifier argument: only a LOCAL function (or a local that itself resolves to one)
    if (seen.has(x.text)) return []
    seen.add(x.text)
    const direct = fns.get(x.text)
    if (direct) return direct.bodies
    const p = pending.get(x.text)
    return p ? resolveBodies(p, fns, pending, seen, via) : []
  }
  return []
}

function collectFunctions(sf) {
  const fns = new Map()
  const pending = new Map() // const x = <call | identifier>, resolved in pass 2
  const exports = [] // [exported name, local name], statement order
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.body) {
      fns.set(st.name.text, { bodies: [st.body] })
      if (hasExportModifier(st)) exports.push([st.name.text, st.name.text])
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue
        const init = unwrap(d.initializer)
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) fns.set(d.name.text, { bodies: [init.body] })
        else if (ts.isCallExpression(init) || ts.isIdentifier(init)) pending.set(d.name.text, init)
        else continue
        if (hasExportModifier(st)) exports.push([d.name.text, d.name.text])
      }
    } else if (ts.isExportDeclaration(st) && !st.moduleSpecifier && !st.isTypeOnly && st.exportClause && ts.isNamedExports(st.exportClause)) {
      // `export { a, b as c }`: the action is named by its EXPORTED name, analysed from the local body.
      for (const el of st.exportClause.elements) {
        if (!el.isTypeOnly) exports.push([el.name.text, (el.propertyName ?? el.name).text])
      }
    }
  }
  // Pass 2: wrapper calls and aliases. Resolving against the complete `fns` map (pass 1)
  // makes `export const x = wrap(null, _impl)` and `export const y = z` work whichever
  // side of the local function they sit on. Resolved results are written to a copy so one
  // pending name cannot see another's resolution depending on iteration order.
  const resolved = new Map()
  for (const [name, init] of pending) {
    const via = { wrapped: false }
    const bodies = resolveBodies(init, fns, pending, new Set([name]), via)
    if (bodies.length) resolved.set(name, { bodies, wrapped: via.wrapped })
  }
  for (const [name, fn] of resolved) fns.set(name, fn)
  return { fns, exports }
}

// Is this identifier a value reference (not a callee, declaration name, property name, type, label)?
function isValueReference(n) {
  const p = n.parent
  if (!p) return false
  if (ts.isCallExpression(p) && p.expression === n) return false // callee: recorded as a call
  if (ts.isShorthandPropertyAssignment(p)) return p.name === n
  if (ts.isPropertyAccessExpression(p) && p.name === n) return false
  if (ts.isQualifiedName(p) || ts.isTypeNode(p)) return false
  if (ts.isBreakOrContinueStatement(p) || ts.isLabeledStatement(p)) return false
  const named = p
  if (named.name === n || named.propertyName === n) return false // any declaration / property-assignment / specifier name
  return true
}

// An `if (…revalidate…)` / `cond && call` / `cond ? a : b` whose condition names a `revalidate` option guards what it
// controls: 'opt-in' (`opts.revalidate === true`, `if (revalidate)`) fires only when the caller passes true;
// 'default-on' (`opts.revalidate !== false`) fires unless the caller passes false. Anything else is unguarded.
function guardKind(cond) {
  let mentions = false
  let hasFalse = false
  const v = (n) => {
    if (ts.isIdentifier(n) && n.text === 'revalidate') mentions = true
    else if (n.kind === ts.SyntaxKind.FalseKeyword) hasFalse = true
    ts.forEachChild(n, v)
  }
  v(cond)
  return mentions ? (hasFalse ? 'default-on' : 'opt-in') : null
}

// 'false' | 'true' | 'other' (a variable / shorthand value) when an inline object arg names `revalidate`;
// 'forwarded' when an argument could carry the caller's options along (an identifier or other non-literal
// expression, or an object literal with a spread) and none names it; null when the option is OMITTED (no
// arguments, or only plain literals / object literals with neither a `revalidate` key nor a spread).
export function revalidateArgOf(call) {
  const state = revalidateStateOf(call)
  return state === 'false-tail' ? 'false' : state
}

// revalidateArgOf, but a 'false' followed by an unreadable member stays 'false-tail' (only a clean 'false' proves "no revalidate").
function revalidateStateOf(call) {
  let forwarded = false
  for (const a of call.arguments) {
    // `{ revalidate: false } as Opts` / `satisfies Opts` / `({ … })` read exactly like the bare literal.
    const x = unwrap(a)
    if (!ts.isObjectLiteralExpression(x)) {
      const plain = ts.isStringLiteralLike(x) || ts.isNumericLiteral(x) || x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword || x.kind === ts.SyntaxKind.NullKeyword
      if (!plain) forwarded = true
      continue
    }
    // the last property that can set the key wins (objectKeyState); a spread / computed key AFTER it makes it unreadable
    const state = objectKeyState(x)
    if (state === 'unknown') forwarded = true
    else if (state !== 'absent') return state
  }
  return forwarded ? 'forwarded' : null
}

// What an OMITTED `revalidate` option means for a function: the state its parameter defaults give it when a call
// passes `argCount` arguments and none names `revalidate` ('false' | 'true'), or null for "not passed" (no default says
// otherwise, or a default the analyzer cannot read; see the header). `params` are the function's ts parameters.
const isRevalidateKey = (n) => (ts.isIdentifier(n) || ts.isStringLiteral(n)) && n.text === 'revalidate'
const literalState = (e, otherwise = 'unknown') => (e.kind === ts.SyntaxKind.FalseKeyword ? 'false' : e.kind === ts.SyntaxKind.TrueKeyword ? 'true' : otherwise)

// 'false' | 'false-tail' | 'true' | 'other' (a shorthand / non-literal value) | 'absent' (an object literal that does not name the key) |
// 'unknown' (a spread, computed key, method or accessor that can decide the key). Every property is scanned in order and the
// LAST one that can set the key wins, as at runtime: a `revalidate` property replaces whatever came before it (a leading
// spread, an earlier duplicate), while a spread / computed key / method AFTER it can override it. That is ASYMMETRIC so it can
// never credit a revalidate: after `revalidate: false` (even an earlier one) the object stays false but is reported as 'false-tail'
// (the push-revalidate path reads it as 'false': a default-on guard keeps failing; the single-render guards must NOT read it as a
// proven false, only a clean 'false'), after anything else it is 'unknown' (an opt-in guard fails, a default-on guard behaves as for an omitted option).
// Shared by the parameter defaults (paramState) and the call-site option (revalidateArgOf).
function objectKeyState(obj) {
  let state = 'absent'
  let sawFalse = false // any `revalidate: false` so far: a later unreadable member must not turn it into a pass
  for (const p of obj.properties) {
    let unreadable = ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name))
    if (!unreadable && p.name && isRevalidateKey(p.name)) {
      if (ts.isShorthandPropertyAssignment(p)) state = 'other'
      else if (ts.isPropertyAssignment(p)) state = literalState(unwrap(p.initializer), 'other')
      else unreadable = true // a method / accessor named revalidate
    }
    if (state === 'false') sawFalse = true
    if (unreadable) state = sawFalse ? 'false-tail' : 'unknown'
  }
  return state
}

function paramState(p, omitted) {
  let v = 'absent'
  if (omitted && p.initializer) {
    const init = unwrap(p.initializer)
    if (ts.isObjectLiteralExpression(init)) {
      v = objectKeyState(init)
      if (v === 'false-tail') v = 'false' // the conservative reading for the push-revalidate path
      if (v === 'other') v = 'unknown' // a variable value: unreadable as a default
    }
    else if (ts.isIdentifier(p.name) && p.name.text === 'revalidate') v = literalState(init) // positional `revalidate = false`
    else if (!(ts.isStringLiteralLike(init) || ts.isNumericLiteral(init) || init.kind === ts.SyntaxKind.TrueKeyword || init.kind === ts.SyntaxKind.FalseKeyword || init.kind === ts.SyntaxKind.NullKeyword)) v = 'unknown'
  }
  if (v === 'absent' && ts.isObjectBindingPattern(p.name)) {
    for (const el of p.name.elements) {
      if (el.dotDotDotToken || (el.propertyName && ts.isComputedPropertyName(el.propertyName))) return 'unknown'
      if (!isRevalidateKey(el.propertyName ?? el.name)) continue
      return el.initializer ? literalState(unwrap(el.initializer)) : 'absent'
    }
  }
  return v
}

export function defaultRevalidateOf(params, argCount) {
  const states = new Set()
  params.forEach((p, i) => {
    if (ts.isIdentifier(p.name) && p.name.text === 'this') return
    states.add(paramState(p, i >= argCount))
  })
  if (states.has('unknown')) return null
  const set = ['false', 'true'].filter((x) => states.has(x))
  return set.length === 1 ? set[0] : null
}

// Do these guards let a revalidate fire for a call whose `revalidate` option is `callRev` ('false' | 'true' | 'other' | 'forwarded' | null)?
// opt-in needs true/other; default-on needs anything but false.
export const guardsPass = (guards, callRev) =>
  guards.every((g) => (g === 'opt-in' ? callRev === 'true' || callRev === 'other' : callRev !== 'false'))

// CallSite = { callee, receiver (identifier before a `.name()` call, else ''), revalidateFalse, revalidateArg, argCount (null by reference), viaProperty, byReference, guards: string[] }
function callsIn(node) {
  const out = []
  const visit = (n, guards) => {
    if (ts.isIfStatement(n) || ts.isConditionalExpression(n)) {
      visit(n.condition ?? n.expression, guards)
      const g = guardKind(n.condition ?? n.expression)
      const thenN = ts.isIfStatement(n) ? n.thenStatement : n.whenTrue
      const elseN = ts.isIfStatement(n) ? n.elseStatement : n.whenFalse
      visit(thenN, g ? [...guards, g] : guards)
      if (elseN) visit(elseN, guards)
      return
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      visit(n.left, guards)
      const g = guardKind(n.left)
      visit(n.right, g ? [...guards, g] : guards)
      return
    }
    if (ts.isCallExpression(n)) {
      const e = n.expression
      const callee = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : ''
      const revalidateState = revalidateStateOf(n)
      const revalidateArg = revalidateState === 'false-tail' ? 'false' : revalidateState
      const receiver = ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) ? e.expression.text : ''
      out.push({ callee, receiver, revalidateFalse: revalidateState === 'false', revalidateArg, argCount: n.arguments.length, viaProperty: ts.isPropertyAccessExpression(e), byReference: false, guards })
    } else if (ts.isIdentifier(n) && isValueReference(n)) {
      out.push({ callee: n.text, receiver: '', revalidateFalse: false, revalidateArg: null, argCount: null, viaProperty: false, byReference: true, guards })
    }
    ts.forEachChild(n, (c) => visit(c, guards))
  }
  visit(node, [])
  return out
}

// import maps: local name -> { from, name } (name 'default' for a default import, '*' for a namespace import).
function collectImports(sf) {
  const imports = new Map()
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue
    const c = st.importClause
    if (!c || c.isTypeOnly) continue
    const from = st.moduleSpecifier.text
    if (c.name) imports.set(c.name.text, { from, name: 'default' })
    if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) imports.set(c.namedBindings.name.text, { from, name: '*' })
    else if (c.namedBindings) {
      for (const el of c.namedBindings.elements) if (!el.isTypeOnly) imports.set(el.name.text, { from, name: (el.propertyName ?? el.name).text })
    }
  }
  return imports
}

export function analyzeModule(src, fileName = 'module.ts') {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  // A garbled parse would silently yield a partial action list (and a vacuous green guard), so be loud.
  // `parseDiagnostics` is populated by createSourceFile but not part of the public typings.
  const parseDiagnostics = sf.parseDiagnostics ?? []
  if (parseDiagnostics.length) {
    throw new Error(`${fileName}: failed to parse: ${ts.flattenDiagnosticMessageText(parseDiagnostics[0].messageText, '\n')}`)
  }
  const { fns, exports } = collectFunctions(sf)
  const direct = new Map([...fns].map(([name, f]) => [name, f.bodies.flatMap((b) => callsIn(b))]))
  const exportedAs = new Map(exports.filter(([, local]) => fns.has(local)))
  const actions = [...exportedAs.keys()]

  // The revalidate state of an OMITTED option for a function called with `argCount` arguments (see defaultRevalidateOf);
  // several bodies must agree. null when the call is by reference (no argument list), the function was reached through a
  // wrapper call (the wrapper may inject or drop arguments, so the parameter list says nothing about what the caller wrote)
  // or nothing is known.
  const omittedRev = (fn, argCount) => {
    const f = fns.get(fn)
    if (argCount === null || !f || f.wrapped) return null
    const states = new Set()
    for (const b of f.bodies) states.add(defaultRevalidateOf(b.parent?.parameters ?? [], argCount))
    return states.size === 1 ? [...states][0] : null
  }
  const need = (action) => {
    if (!exportedAs.has(action)) throw new Error(`no exported action "${action}"`)
  }
  // Call sites reachable from `fn`: its own calls/references plus those of same-module
  // helpers it calls or passes by reference. `obj.name()` never descends into a local `name`.
  // Each site's `guards` also carry the guards of the calls that led to it (`via`). When the call that
  // descends into a helper names a literal `revalidate` option (`callRev`), the helper's OWN guards are
  // resolved against it right here, as the cross-file hop in check-push-revalidate does: a site whose guard
  // fails is unreachable, one that passes loses the guard. An OMITTED option (null: `bump()`) resolves the
  // same way, against the helper's parameter default when it has a readable one, else "not passed". Only a call that may forward the caller's options ('forwarded': an
  // identifier / spread argument) keeps the helper's guards on the site, to be judged against the outermost
  // call. The root analysis (`callRev` undefined) has no call, so nothing is resolved.
  /** @param {string} fn @param {Set<string>} [seen] @param {string[]} [via] @param {string | null | undefined} [callRev] @returns {ReturnType<typeof callsIn>} */
  const reachable = (fn, seen = new Set(), via = [], callRev = undefined) => {
    // `via` is part of the key (normalised: only 'opt-in' / 'default-on' exist and guardsPass is `every`): the returned
    // sites carry it, so a guarded first path to a helper must not hide a later, unguarded one. Still bounded.
    const key = `${fn}#${callRev}#${[...new Set(via)].sort()}`
    if (seen.has(key)) return []
    seen.add(key)
    const own = []
    for (const c of direct.get(fn) ?? []) {
      let guards = c.guards
      if (callRev !== undefined && callRev !== 'forwarded') {
        if (!guardsPass(guards, callRev)) continue
        guards = []
      }
      own.push(via.length || guards !== c.guards ? { ...c, guards: [...via, ...guards] } : c)
    }
    return [
      ...own,
      ...own.filter((c) => !c.viaProperty && direct.has(c.callee) && c.callee !== fn).flatMap((c) => reachable(c.callee, seen, c.guards, c.revalidateArg === null ? omittedRev(c.callee, c.argCount) : c.revalidateArg)),
    ]
  }
  return {
    actions,
    // True when `action` reaches a call to / reference of `callee` through its own body and
    // same-MODULE helpers only. It does not cross the file boundary (an imported helper that
    // revalidates is only visible via `callsTo` on the imported name) and does not follow
    // object-method helpers (`h.bump()`); both are known false-negative shapes.
    reaches(action, callee) {
      need(action)
      return reachable(exportedAs.get(action)).some((c) => c.callee === callee)
    },
    callsTo(action, callee) {
      need(action)
      return reachable(exportedAs.get(action)).filter((c) => c.callee === callee)
    },
    // Every call site reachable from `action` (same module), each with its accumulated `guards`.
    // `hasAction` lets a cross-file caller probe an export without catching a throw.
    effects(action) {
      need(action)
      return reachable(exportedAs.get(action))
    },
    hasAction: (action) => exportedAs.has(action),
    // The `revalidate` state a call to exported `action` that passes `argCount` arguments (none naming it) gets from the
    // action's own parameter defaults: 'false' | 'true' | null. The cross-file hop resolves an omitted option with this.
    omittedRevalidate(action, argCount) {
      need(action)
      return omittedRev(exportedAs.get(action), argCount)
    },
    imports: collectImports(sf),
  }
}

export function analyzeFile(repoRelativePath) {
  return analyzeModule(readFileSync(join(process.cwd(), repoRelativePath), 'utf8'), repoRelativePath)
}
