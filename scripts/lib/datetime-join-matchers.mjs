// Scanner for `npm run lint:datetime-join` (scripts/check-datetime-join.mjs) and for the
// codemod that migrated the sites (scripts/codemods/datetime-presets.mjs) — ONE definition
// of "a combined date+time call". Unit tests: scripts/__tests__/datetime-join-matchers.test.ts.
//
// WHY. Safari (WebKit) joins the date and time halves of ONE Intl call with " at "
// ("Oct 4, 2026 at 8:05 PM"); Node, which renders the server HTML, joins them with ", "
// → client text ≠ server text → React hydration error 418 on every iPhone. Use
// formatPhtDateTime (lib/datetime/pht-datetime.ts), which formats the halves separately.
// Spec §3: docs/superpowers/specs/2026-10-05-webkit-datetime-join-design.md
//
// RULES
//   R1 combined — toLocaleString / Intl.DateTimeFormat whose options carry ≥1 DATE field
//      AND ≥1 TIME field; toLocaleDateString with a TIME field; toLocaleTimeString with a
//      DATE field.
//   R2 implicit date+time — toLocaleString whose options name no DATE/TIME field but do
//      name a date key (timeZone, hour12, hourCycle, timeZoneName, calendar): the default
//      output is date + time.
//   R3 unverifiable — options present but not provably resolved: a parameter, an import, a
//      let/var, a destructured const, a const that is written to / exported / used anywhere
//      but an Intl options slot, a call result, a computed key, or a call form the scanner
//      recognises but cannot read (.apply with a non-literal array, spread arguments).
//   R4 option-less on a Date — toLocaleString() / toLocaleString(locale) whose receiver is
//      syntactically a Date (inline `new Date(…)` or a lexical const initialised with one).
//   R5 Date → text coercion — `${d}`, String(d), d.toString() / toDateString() / toTimeString(),
//      '' + d / d + '' on a syntactic Date (same receiver test as R4, nearest binding wins):
//      the result is the runtime zone's engine format, so server and client text disagree.
//   R6 date-library import — date-fns(-tz), @date-fns/* (tz, utc, …), dayjs, moment(-timezone), luxon: static / re-export /
//      require / dynamic import / import-equals, subpaths included. They format in the runtime
//      zone and bypass the presets.
//
// RESOLUTION is lexical and sound: an identifier resolves to its NEAREST enclosing binding
// (shadowing respected); only a non-exported `const` whose every reference is an options
// slot (directly, through a spread, a conditional branch, or another such const) is read.
// `key: undefined` is absent; a non-literal value is "maybe present" — present for R1,
// and R3 when it alone decides R2 vs nothing. `c ? A : B` resolves both branches.
//
// BLIND SPOTS (eaglewatch-static-guards skill): R5 on a Date that is not syntactically one
// (a parameter, a call result, a property), and R5's textual forms it does not read: `s += d`,
// `'a' + 'b' + d` (the left operand of the + is not a string literal), and option-less toLocaleString() on a Date that is
// not syntactically one; options built in another file (→ R3, never silently passed);
// undiscovered call forms — `d.toLocaleString.call(x, …)` on a receiver that is not
// Date.prototype, `Reflect.apply(d.toLocaleString, …)`, a method alias
// (`const f = d.toLocaleString; f.call(d, …)`), a non-literal member `d[m](…)`. No
// type checker — syntax + lexical scope only.
//
// OPT-OUT: `// datetime-join-ok: <reason>` as a REAL comment (taken from the parser's
// comment ranges, never raw line text) on the line holding the method name /
// DateTimeFormat / the coercion / the module specifier, or on its own line directly above. Reason required; `tz-ok` does not
// exempt this guard.
import ts from 'typescript'

export const DATE_FIELDS = new Set(['year', 'month', 'day', 'weekday', 'era', 'dateStyle'])
export const TIME_FIELDS = new Set(['hour', 'minute', 'second', 'timeStyle', 'dayPeriod', 'fractionalSecondDigits'])
export const DATE_SIGNAL_KEYS = new Set(['timeZone', 'hour12', 'hourCycle', 'timeZoneName', 'calendar'])
export const METHODS = new Set(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'])
export const FAMILIES = ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString', 'DateTimeFormat', 'newDate']
// `new` then `Date` with anything the parser skips between them — whitespace and newlines, parentheses
// (`new (Date)(x)`), an `as` / `!` / `<T>` wrapper (`new (Date as any)(x)`, `new (<any>Date)(x)`), comments.
// The AST (isNewDate/unwrap) sees all of these, so the cheap text test must let them through too: R5 needs only a
// syntactic `new Date(…)`, no toLocale* text, so a file with just that spelling is decided by this regex alone.
// KNOWN HOLE: a type argument that itself nests angle brackets before Date (`new (<Wrap<T>>Date)(x)`) is not skipped by
// `<[^<>]*>`, so a file whose only Date construction is that contrived spelling is still skipped unread.
export const PREFILTER = /toLocale(?:Date|Time)?String|DateTimeFormat|\bnew(?:[\s(]|<[^<>]*>|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*Date\b|date-fns|dayjs|moment|luxon/
const DATE_LIB = /^(?:@date-fns\/[^/]+|date-fns(?:-tz)?|dayjs|moment(?:-timezone)?|luxon)(?:\/|$)/
// Families counted from `site.method`; `newDate` is counted separately (ctx.newDate).
const CALL_FAMILIES = new Set(FAMILIES.filter((f) => f !== 'newDate'))
export const MARKER = 'datetime-join-ok'
export const ROOTS = ['app', 'components', 'lib', 'hooks']
export const MAYBE = Symbol('maybe')
const EXTENSIONS = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/
const MAX_ALTS = 16
const RULE_ORDER = ['R1', 'R3', 'R2', 'R4']
const FN_KINDS = new Set([
  ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.FunctionExpression, ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration, ts.SyntaxKind.Constructor, ts.SyntaxKind.GetAccessor, ts.SyntaxKind.SetAccessor,
])

// ── files ────────────────────────────────────────────────────────────────────
export function isScanned(file) {
  return EXTENSIONS.test(file) && !file.split('/').includes('__tests__') && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
}
/** `git ls-files app components lib hooks` output → the scan set. */
export function scanSetFrom(lsFilesOutput) {
  return lsFilesOutput.split('\n').filter(Boolean).filter(isScanned)
}
function scriptKindFor(file) {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

// ── small AST helpers ────────────────────────────────────────────────────────
const isWrapper = (n) => ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) ||
  ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n)
function unwrap(e) {
  while (e && isWrapper(e)) e = e.expression
  return e
}
function climb(e) {
  while (e.parent && isWrapper(e.parent)) e = e.parent
  return e
}
const lineOf = (sf, pos) => sf.getLineAndCharacterOfPosition(pos).line + 1
const isFn = (n) => FN_KINDS.has(n.kind)

// ── lexical scope ────────────────────────────────────────────────────────────
function bindingNames(name, out = []) {
  if (ts.isIdentifier(name)) out.push(name)
  else for (const el of name.elements) if (!ts.isOmittedExpression(el)) bindingNames(el.name, out)
  return out
}
function declKind(list) {
  if (list.flags & ts.NodeFlags.Const) return 'const'
  if (list.flags & ts.NodeFlags.Let) return 'let'
  return 'var'
}
function findInStatements(statements, name) {
  for (const s of statements) {
    if (ts.isVariableStatement(s)) {
      const kind = declKind(s.declarationList)
      if (kind === 'var') continue
      for (const d of s.declarationList.declarations) {
        const hit = bindingNames(d.name).find((i) => i.text === name)
        if (hit) return { kind, decl: d, nameNode: hit, destructured: !ts.isIdentifier(d.name), statement: s }
      }
    } else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isEnumDeclaration(s)) && s.name?.text === name) {
      return { kind: 'other', decl: s }
    } else if (ts.isImportDeclaration(s) && s.importClause) {
      const c = s.importClause
      const names = []
      if (c.name) names.push(c.name)
      if (c.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings)) names.push(c.namedBindings.name)
        else for (const el of c.namedBindings.elements) names.push(el.name)
      }
      if (names.some((n) => n.text === name)) return { kind: 'import', decl: s }
    }
  }
  return null
}
function findVar(root, name) {
  let found = null
  const visit = (n) => {
    if (found || isFn(n)) return
    if (ts.isVariableDeclarationList(n) && declKind(n) === 'var') {
      for (const d of n.declarations) if (bindingNames(d.name).some((i) => i.text === name)) { found = { kind: 'var', decl: d }; return }
    }
    ts.forEachChild(n, visit)
  }
  ts.forEachChild(root, visit)
  return found
}
/** Nearest enclosing binding of an identifier: { kind: 'const'|'let'|'var'|'loop'|'param'|'import'|'other'|'global', decl?, nameNode?, destructured?, statement? } */
export function findBinding(id) {
  const name = id.text
  for (let n = id.parent; n; n = n.parent) {
    if (ts.isBlock(n) || ts.isModuleBlock(n) || ts.isSourceFile(n)) {
      const hit = findInStatements(n.statements, name)
      if (hit) return hit
    } else if (ts.isCaseBlock(n)) {
      for (const c of n.clauses) { const hit = findInStatements(c.statements, name); if (hit) return hit }
    } else if ((ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)) && n.initializer && ts.isVariableDeclarationList(n.initializer)) {
      for (const d of n.initializer.declarations) if (bindingNames(d.name).some((i) => i.text === name)) return { kind: declKind(n.initializer) === 'var' ? 'var' : 'loop', decl: d }
    } else if (ts.isCatchClause(n) && n.variableDeclaration && bindingNames(n.variableDeclaration.name).some((i) => i.text === name)) {
      return { kind: 'other', decl: n.variableDeclaration }
    }
    if (isFn(n)) {
      for (const p of n.parameters) if (bindingNames(p.name).some((i) => i.text === name)) return { kind: 'param', decl: p }
      if (ts.isFunctionExpression(n) && n.name?.text === name) return { kind: 'other', decl: n }
      if (n.body) { const v = ts.isBlock(n.body) ? findVar(n.body, name) : null; if (v) return v }
    }
    if (ts.isSourceFile(n)) { const v = findVar(n, name); if (v) return v }
  }
  return { kind: 'global' }
}
function isValueReference(id) {
  const p = id.parent
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p)) && p.name === id) return false
  if (ts.isBindingElement(p) && p.propertyName === id) return false
  if (ts.isQualifiedName(p) || ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p)) return false
  if (ts.isJsxAttribute(p) && p.name === id) return false
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return false
  return true
}
/** Every value reference to a block-scoped binding (from findBinding) within its scope. */
export function referencesOf(binding, sf) {
  let scope = binding.statement?.parent ?? sf
  if (ts.isCaseClause(scope) || ts.isDefaultClause(scope)) scope = scope.parent
  const refs = []
  const visit = (n) => {
    if (ts.isIdentifier(n) && n !== binding.nameNode && n.text === binding.nameNode.text && isValueReference(n) && findBinding(n).decl === binding.decl) refs.push(n)
    ts.forEachChild(n, visit)
  }
  visit(scope)
  return refs
}
const isExported = (stmt) => !!stmt?.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)

// ── options slots and resolution ─────────────────────────────────────────────
function isOptionsUse(ref, ctx) {
  const e = climb(ref)
  const p = e.parent
  if (!p) return false
  if (ts.isConditionalExpression(p) && p.condition !== e) return isOptionsUse(p, ctx)
  if (ts.isSpreadAssignment(p)) return isOptionsObject(p.parent, ctx)
  return ctx.optionArgs.has(e)
}
function isOptionsObject(obj, ctx) {
  const e = climb(obj)
  const p = e.parent
  if (p && ts.isVariableDeclaration(p) && p.initializer === e && ts.isIdentifier(p.name)) {
    const b = findBinding(p.name)
    return b.kind === 'const' && b.decl === p && constOnlyFeedsOptions(b, ctx)
  }
  return isOptionsUse(e, ctx)
}
function constOnlyFeedsOptions(b, ctx) {
  if (ctx.memo.has(b.decl)) return ctx.memo.get(b.decl)
  ctx.memo.set(b.decl, false) // cycle guard
  const ok = !isExported(b.statement) && referencesOf(b, ctx.sf).every((r) => isOptionsUse(r, ctx))
  ctx.memo.set(b.decl, ok)
  return ok
}
const UNDEF = Symbol('undefined')
function literalValue(expr) {
  const e = unwrap(expr)
  if (!e) return MAYBE
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text
  if (ts.isNumericLiteral(e)) return Number(e.text)
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false
  if (ts.isVoidExpression(e)) return UNDEF
  if (ts.isIdentifier(e)) {
    if (e.text === 'undefined') return UNDEF
    const b = findBinding(e)
    if (b.kind === 'const' && !b.destructured && b.decl.initializer) {
      const init = unwrap(b.decl.initializer)
      if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init) || ts.isNumericLiteral(init) ||
        init.kind === ts.SyntaxKind.TrueKeyword || init.kind === ts.SyntaxKind.FalseKeyword) return literalValue(init)
    }
  }
  return MAYBE
}
function propName(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text
  if (ts.isComputedPropertyName(name)) {
    const e = unwrap(name.expression)
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text
  }
  return null
}
export function resolveOptions(expr, ctx, depth = 0) {
  if (depth > 20) return { kind: 'unresolved', why: 'options nest too deep' }
  const e = unwrap(expr)
  if (!e) return { kind: 'none' }
  if ((ts.isIdentifier(e) && e.text === 'undefined') || ts.isVoidExpression(e)) return { kind: 'none' }
  if (ts.isObjectLiteralExpression(e)) {
    let alts = [new Map()]
    for (const p of e.properties) {
      if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
        const key = propName(p.name)
        if (key === null) return { kind: 'unresolved', why: `computed option key at line ${lineOf(ctx.sf, p.getStart(ctx.sf))}` }
        const v = literalValue(ts.isPropertyAssignment(p) ? p.initializer : p.name)
        for (const m of alts) { if (v === UNDEF) m.delete(key); else m.set(key, v) }
      } else if (ts.isSpreadAssignment(p)) {
        const r = resolveOptions(p.expression, ctx, depth + 1)
        if (r.kind === 'unresolved') return r
        if (r.kind === 'alts') {
          const next = []
          for (const m of alts) for (const s of r.alts) next.push(new Map([...m, ...s]))
          if (next.length > MAX_ALTS) return { kind: 'unresolved', why: 'too many conditional option combinations' }
          alts = next
        }
      } else {
        return { kind: 'unresolved', why: `method or accessor in options at line ${lineOf(ctx.sf, p.getStart(ctx.sf))}` }
      }
    }
    return { kind: 'alts', alts }
  }
  if (ts.isConditionalExpression(e)) {
    const a = resolveOptions(e.whenTrue, ctx, depth + 1)
    if (a.kind === 'unresolved') return a
    const b = resolveOptions(e.whenFalse, ctx, depth + 1)
    if (b.kind === 'unresolved') return b
    const alts = [...(a.kind === 'alts' ? a.alts : [new Map()]), ...(b.kind === 'alts' ? b.alts : [new Map()])]
    return alts.length > MAX_ALTS ? { kind: 'unresolved', why: 'too many conditional option combinations' } : { kind: 'alts', alts }
  }
  if (ts.isIdentifier(e)) {
    const b = findBinding(e)
    if (b.kind !== 'const' || b.destructured || !b.decl.initializer) {
      return { kind: 'unresolved', why: `${e.text} is a ${b.kind === 'const' ? 'destructured const' : b.kind} binding` }
    }
    if (!constOnlyFeedsOptions(b, ctx)) return { kind: 'unresolved', why: `${e.text} is exported, written to or used outside an Intl options slot` }
    return resolveOptions(b.decl.initializer, ctx, depth + 1)
  }
  return { kind: 'unresolved', why: `options are a ${ts.SyntaxKind[e.kind]} at line ${lineOf(ctx.sf, e.getStart(ctx.sf))}` }
}

// ── rules ────────────────────────────────────────────────────────────────────
function isSyntacticDate(recv) {
  const e = unwrap(recv)
  if (!e) return false
  const isNewDate = (x) => ts.isNewExpression(x) && ts.isIdentifier(unwrap(x.expression)) && unwrap(x.expression).text === 'Date'
  if (isNewDate(e)) return true
  if (ts.isIdentifier(e)) {
    const b = findBinding(e)
    return b.kind === 'const' && !b.destructured && !!b.decl.initializer && isNewDate(unwrap(b.decl.initializer))
  }
  return false
}
function isSyntacticNumber(recv) {
  const e = unwrap(recv)
  if (!e) return false
  if (ts.isNumericLiteral(e)) return true
  if (ts.isPrefixUnaryExpression(e) && (e.operator === ts.SyntaxKind.MinusToken || e.operator === ts.SyntaxKind.PlusToken)) return true
  if (ts.isBinaryExpression(e) && [ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken,
    ts.SyntaxKind.PercentToken, ts.SyntaxKind.AsteriskAsteriskToken].includes(e.operatorToken.kind)) return true
  if (ts.isPropertyAccessExpression(e) && e.name.text === 'length') return true
  if (ts.isCallExpression(e)) {
    const c = unwrap(e.expression)
    if (ts.isIdentifier(c) && c.text === 'Number') return true
    if (ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && c.expression.text === 'Math') return true
  }
  return false
}
function classifyKeys(method, keys, receiverIsDate) {
  const hasDate = [...keys].some((k) => DATE_FIELDS.has(k))
  const hasTime = [...keys].some((k) => TIME_FIELDS.has(k))
  if (method === 'toLocaleDateString') return hasTime ? 'R1' : null
  if (method === 'toLocaleTimeString') return hasDate ? 'R1' : null
  if (method === 'DateTimeFormat') return hasDate && hasTime ? 'R1' : null
  if (hasDate && hasTime) return 'R1'
  if (hasDate || hasTime) return null
  if ([...keys].some((k) => DATE_SIGNAL_KEYS.has(k))) return 'R2'
  if (keys.size === 0) return receiverIsDate ? 'R4' : null
  return null
}
function classifyAlt(method, m, receiverIsDate) {
  const present = new Set(m.keys())
  const absent = new Set([...m].filter(([, v]) => v !== MAYBE).map(([k]) => k))
  const a = classifyKeys(method, present, receiverIsDate)
  const b = classifyKeys(method, absent, receiverIsDate)
  if (a === b) return a
  if (a === 'R1' || b === 'R1') return 'R1'
  return 'R3'
}
function ruleFor(site, ctx) {
  if (site.fixedRule) return { rule: site.fixedRule, why: site.fixedRule === 'R5' ? 'a Date turned into text prints the runtime zone/engine format' : 'date libraries format in the runtime zone and bypass the presets' }
  if (site.unreadableForm) { site.options = { kind: 'unresolved', why: site.unreadableForm }; return { rule: 'R3', why: site.unreadableForm } }
  const r = resolveOptions(site.optsNode, ctx)
  site.options = r
  if (r.kind === 'unresolved') {
    if (site.method === 'toLocaleString' && site.receiverNode && isSyntacticNumber(site.receiverNode)) return { rule: null }
    return { rule: 'R3', why: r.why }
  }
  const alts = r.kind === 'none' ? [new Map()] : r.alts
  const recvDate = site.receiverNode ? isSyntacticDate(site.receiverNode) : false
  let best = null
  for (const m of alts) {
    const x = classifyAlt(site.method, m, recvDate)
    if (x && (best === null || RULE_ORDER.indexOf(x) < RULE_ORDER.indexOf(best))) best = x
  }
  return { rule: best, why: null }
}

// ── discovery ────────────────────────────────────────────────────────────────
const isIntlObject = (x) => {
  const e = unwrap(x)
  return (ts.isIdentifier(e) && e.text === 'Intl') ||
    (ts.isPropertyAccessExpression(e) && e.name.text === 'Intl' && ts.isIdentifier(e.expression) && ['globalThis', 'window', 'self'].includes(e.expression.text))
}
function collectIntlAliases(sf) {
  const aliases = new Map() // VariableDeclaration → Set(local names bound to DateTimeFormat)
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && n.initializer) {
      const init = unwrap(n.initializer)
      if (ts.isIdentifier(n.name) && ts.isPropertyAccessExpression(init) && init.name.text === 'DateTimeFormat' && isIntlObject(init.expression)) {
        aliases.set(n, new Set([n.name.text]))
      } else if (ts.isObjectBindingPattern(n.name) && isIntlObject(init)) {
        const names = new Set()
        for (const el of n.name.elements) {
          const prop = el.propertyName ? propName(el.propertyName) : ts.isIdentifier(el.name) ? el.name.text : null
          if (prop === 'DateTimeFormat' && ts.isIdentifier(el.name)) names.add(el.name.text)
        }
        if (names.size) aliases.set(n, names)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return aliases
}
function intlName(callee, ctx) {
  const e = unwrap(callee)
  if (ts.isPropertyAccessExpression(e) && e.name.text === 'DateTimeFormat' && isIntlObject(e.expression)) return e.name
  if (ts.isElementAccessExpression(e) && isIntlObject(e.expression)) {
    const a = unwrap(e.argumentExpression)
    if ((ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) && a.text === 'DateTimeFormat') return a
  }
  if (ts.isIdentifier(e)) {
    const b = findBinding(e)
    if (b.decl && ctx.intlAliases.get(b.decl)?.has(e.text)) return e
  }
  return null
}
function makeSite(node, method, form, receiverNode, localeNode, optsNode, nameNode, optional, unreadableForm) {
  return { node, method, form, receiverNode: receiverNode ?? null, localeNode: localeNode ? unwrap(localeNode) : null, optsNode: optsNode ?? null, nameNode, optional, unreadableForm: unreadableForm ?? null }
}
function discover(sf, ctx) {
  const sites = []
  const push = (s) => { sites.push(s); if (s.optsNode) ctx.optionArgs.add(s.optsNode) }
  const spreadArgs = (args) => (args?.some(ts.isSpreadElement) ? 'spread arguments' : null)
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression)
      const [a0, a1, a2] = n.arguments
      if (ts.isPropertyAccessExpression(callee) && METHODS.has(callee.name.text)) {
        push(makeSite(n, callee.name.text, 'member', callee.expression, a0, a1, callee.name, !!(n.flags & ts.NodeFlags.OptionalChain), spreadArgs(n.arguments)))
      } else if (ts.isElementAccessExpression(callee) && (ts.isStringLiteral(unwrap(callee.argumentExpression)) || ts.isNoSubstitutionTemplateLiteral(unwrap(callee.argumentExpression))) && METHODS.has(unwrap(callee.argumentExpression).text)) {
        push(makeSite(n, unwrap(callee.argumentExpression).text, 'element', callee.expression, a0, a1, callee.argumentExpression, false, spreadArgs(n.arguments)))
      } else if (ts.isPropertyAccessExpression(callee) && (callee.name.text === 'call' || callee.name.text === 'apply')) {
        const target = unwrap(callee.expression)
        if (ts.isPropertyAccessExpression(target) && METHODS.has(target.name.text) && target.expression.getText(sf).replace(/\s+/g, '') === 'Date.prototype') {
          if (callee.name.text === 'call') {
            push(makeSite(n, target.name.text, 'call', a0, a1, a2, target.name, false, spreadArgs(n.arguments)))
          } else {
            const arr = a1 && unwrap(a1)
            if (arr && ts.isArrayLiteralExpression(arr) && !arr.elements.some(ts.isSpreadElement)) push(makeSite(n, target.name.text, 'apply', a0, arr.elements[0], arr.elements[1], target.name, false, null))
            else push(makeSite(n, target.name.text, 'apply', a0, null, null, target.name, false, 'apply with a non-literal argument array'))
          }
        }
      }
      const nm = intlName(n.expression, ctx)
      if (nm) push(makeSite(n, 'DateTimeFormat', 'intl', null, a0, a1, nm, false, spreadArgs(n.arguments)))
    } else if (ts.isNewExpression(n)) {
      const nm = intlName(n.expression, ctx)
      if (nm) { const [a0, a1] = n.arguments ?? []; push(makeSite(n, 'DateTimeFormat', 'intl', null, a0, a1, nm, false, spreadArgs(n.arguments))) }
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(unwrap(n.expression)) && unwrap(n.expression).text === 'Date') ctx.newDate++
    // R5 / R6 sites carry a fixedRule: no options to resolve, and they feed no call-family count.
    const coerced = (e, nameNode) => sites.push({ ...makeSite(n, 'coercion', 'coercion', e, null, null, nameNode, false, null), fixedRule: 'R5' })
    const imported = (nameNode) => sites.push({ ...makeSite(n, 'import', 'import', null, null, null, nameNode, false, null), fixedRule: 'R6' })
    if (ts.isTemplateSpan(n) && isSyntacticDate(n.expression)) coerced(n.expression, n.expression)
    if (ts.isCallExpression(n)) {
      const c = unwrap(n.expression)
      if (ts.isIdentifier(c) && c.text === 'String' && n.arguments[0] && isSyntacticDate(n.arguments[0])) coerced(n.arguments[0], c)
      if (ts.isPropertyAccessExpression(c) && ['toString', 'toDateString', 'toTimeString'].includes(c.name.text) && n.arguments.length === 0 && isSyntacticDate(c.expression)) coerced(c.expression, c.name)
      const isReq = ts.isIdentifier(c) && c.text === 'require'
      const isDyn = n.expression.kind === ts.SyntaxKind.ImportKeyword
      const spec = n.arguments[0] && unwrap(n.arguments[0])
      if ((isReq || isDyn) && spec && (ts.isStringLiteral(spec) || ts.isNoSubstitutionTemplateLiteral(spec)) && DATE_LIB.test(spec.text)) imported(spec)
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const strish = (x) => { x = unwrap(x); return ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x) || ts.isTemplateExpression(x) }
      if ((isSyntacticDate(n.left) && strish(n.right)) || (isSyntacticDate(n.right) && strish(n.left))) coerced(isSyntacticDate(n.left) ? n.left : n.right, n.operatorToken)
    }
    if ((ts.isImportDeclaration(n) || (ts.isExportDeclaration(n) && n.moduleSpecifier)) && ts.isStringLiteral(n.moduleSpecifier) && DATE_LIB.test(n.moduleSpecifier.text)) imported(n.moduleSpecifier)
    if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression) && DATE_LIB.test(n.moduleReference.expression.text)) imported(n.moduleReference.expression)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return sites
}

// ── comments / opt-out ───────────────────────────────────────────────────────
function collectComments(sf) {
  const text = sf.text
  const jsxText = []
  const byPos = new Map()
  const add = (pos, end) => { if (!byPos.has(pos)) byPos.set(pos, end) }
  const visit = (n) => {
    if (n.kind === ts.SyntaxKind.JsxText) { jsxText.push([n.pos, n.end]); return }
    ts.forEachLeadingCommentRange(text, n.pos, add)
    ts.forEachTrailingCommentRange(text, n.end, add)
    for (const c of n.getChildren(sf)) visit(c)
  }
  visit(sf)
  const out = []
  for (const [pos, end] of byPos) {
    if (jsxText.some(([a, b]) => pos >= a && pos < b)) continue
    const start = sf.getLineAndCharacterOfPosition(pos)
    const lineStart = sf.getPositionOfLineAndCharacter(start.line, 0)
    // "own line": only whitespace before it — or a JSX `{` (`{/* datetime-join-ok: … */}` on its own line).
    const before = text.slice(lineStart, pos).trim()
    out.push({ text: text.slice(pos, end), startLine: start.line + 1, endLine: lineOf(sf, end), ownLine: before === '' || before === '{' })
  }
  return out
}
function markerOf(comment) {
  const m = /datetime-join-ok:([\s\S]*)$/.exec(comment.text)
  if (!m) return null
  return { reason: m[1].replace(/\*\/\s*$/, '').replace(/\}\s*$/, '').trim() }
}

// ── entry points ─────────────────────────────────────────────────────────────
const zeroSeen = () => Object.fromEntries(FAMILIES.map((f) => [f, 0]))
function stripNodes(s) {
  const { node, receiverNode, localeNode, optsNode, nameNode, options, ...rest } = s
  return rest
}
export function scanSource(file, text, { keepNodes = false } = {}) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const parseErrors = (sf.parseDiagnostics ?? []).map((d) => `${file}:${lineOf(sf, d.start ?? 0)} parse error: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
  const ctx = { sf, optionArgs: new Set(), memo: new Map(), intlAliases: collectIntlAliases(sf), newDate: 0 }
  const sites = discover(sf, ctx)
  const comments = sites.length ? collectComments(sf) : []
  const seen = zeroSeen()
  const findings = []
  const lines = text.split('\n')
  for (const s of sites) {
    if (CALL_FAMILIES.has(s.method)) seen[s.method]++
    const { rule, why } = ruleFor(s, ctx)
    s.rule = rule
    s.why = why ?? null
    const pos = sf.getLineAndCharacterOfPosition(s.nameNode.getStart(sf))
    s.line = pos.line + 1
    s.column = pos.character + 1
    const marks = comments
      .filter((c) => c.startLine === s.line || c.endLine === s.line || (c.endLine === s.line - 1 && c.ownLine))
      .map(markerOf).filter(Boolean)
    s.optOut = marks.find((m) => m.reason)?.reason ?? null
    s.emptyMarker = !s.optOut && marks.length > 0
    if (rule && !s.optOut) {
      findings.push({ rule, line: s.line, column: s.column, method: s.method, why: s.why, emptyMarker: s.emptyMarker, text: (lines[s.line - 1] ?? '').trim().slice(0, 140) })
    }
  }
  seen.newDate = ctx.newDate
  return { sf: keepNodes ? sf : undefined, parseErrors, sites: keepNodes ? sites : sites.map(stripNodes), findings, seen }
}
/** The full pipeline the guard runs: prefilter, then scan. */
export function scanFile(file, text) {
  if (!PREFILTER.test(text)) return { parseErrors: [], sites: [], findings: [], seen: zeroSeen(), skipped: true }
  return { ...scanSource(file, text), skipped: false }
}

// ── self-test: run through scanFile (prefilter → discovery → resolution → rules → opt-out) ──
const C = `{ dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' }`
export const SELF_TEST = [
  // Fail-closed canary: scanSource reads TypeScript's INTERNAL sf.parseDiagnostics. If a TS upgrade renamed it,
  // broken files would scan clean; this fixture then stops reporting a parse error and the self-test breaks.
  { name: 'parse error is detected (TS internal parseDiagnostics still readable)', file: 'a.ts', src: `export const s = d.toLocaleString('en-PH', { dateStyle: 'medium', ) )`, expect: 'parse-error' },
  { name: 'R1 inline', file: 'a.ts', src: `export const s = new Date(x).toLocaleString('en-PH', ${C})`, expect: 'R1' },
  { name: 'R1 multi-line fields', file: 'a.ts', src: `export const s = d.toLocaleString('en-PH', {\n  year: 'numeric',\n  month: 'short',\n  hour: '2-digit',\n  timeZone: 'Asia/Manila',\n})`, expect: 'R1' },
  { name: 'R1 const-held', file: 'a.ts', src: `const O = { month: 'short', hour: 'numeric', timeZone: 'Asia/Manila' }\nexport const s = d.toLocaleString('en-PH', O)`, expect: 'R1' },
  { name: 'R1 spread', file: 'a.ts', src: `const B = { month: 'short', day: 'numeric' }\nexport const s = d.toLocaleString('en-PH', { ...B, hour: 'numeric', timeZone: 'Asia/Manila' })`, expect: 'R1' },
  { name: 'R1 conditional', file: 'a.ts', src: `export const s = d.toLocaleString('en-PH', c ? { month: 'short', timeZone: 'Asia/Manila' } : { month: 'short', hour: 'numeric', timeZone: 'Asia/Manila' })`, expect: 'R1' },
  { name: 'R1 undefined overwritten by spread', file: 'a.ts', src: `const H = { hour: 'numeric' }\nexport const s = d.toLocaleString('en-PH', { month: 'short', hour: undefined, ...H })`, expect: 'R1' },
  { name: 'R1 toLocaleDateString + time field', file: 'a.ts', src: `export const s = d.toLocaleDateString('en-PH', { day: 'numeric', hour: 'numeric', timeZone: 'Asia/Manila' })`, expect: 'R1' },
  { name: 'R1 toLocaleTimeString + date field', file: 'a.ts', src: `export const s = d.toLocaleTimeString('en-PH', { month: 'short', hour: 'numeric', timeZone: 'Asia/Manila' })`, expect: 'R1' },
  { name: 'R1 bracket access', file: 'a.ts', src: `export const s = d['toLocaleString']('en-PH', ${C})`, expect: 'R1' },
  { name: 'R1 prototype .call', file: 'a.ts', src: `export const s = Date.prototype.toLocaleString.call(d, 'en-PH', ${C})`, expect: 'R1' },
  { name: 'R1 Intl', file: 'a.ts', src: `export const F = new Intl.DateTimeFormat('en-PH', { month: 'short', hour: 'numeric' })`, expect: 'R1' },
  { name: 'R1 Intl alias', file: 'a.ts', src: `const G = Intl.DateTimeFormat\nexport const F = new G('en-PH', { month: 'short', hour: 'numeric' })`, expect: 'R1' },
  { name: 'R1 formatToParts rebuild', file: 'a.ts', src: `export const s = new Intl.DateTimeFormat('en-PH', ${C}).formatToParts(d).map((p) => p.value).join('')`, expect: 'R1' },
  { name: 'R1 .jsx file', file: 'Fixture.jsx', src: `export const X = () => <p>{d.toLocaleString('en-PH', ${C})}</p>`, expect: 'R1' },
  { name: 'R1 marker inside a string', file: 'a.ts', src: `const m = '// datetime-join-ok: not a comment'; export const s = d.toLocaleString('en-PH', ${C})`, expect: 'R1' },
  { name: 'R1 empty-reason marker', file: 'a.ts', src: `export const s = d.toLocaleString('en-PH', ${C}) // datetime-join-ok:`, expect: 'R1' },
  { name: 'R2 zone only', file: 'a.ts', src: `export const s = d.toLocaleString('en-PH', { timeZone: 'Asia/Manila' })`, expect: 'R2' },
  { name: 'R2 zone + hour12', file: 'a.ts', src: `export const s = d.toLocaleString('en-PH', { timeZone: 'Asia/Manila', hour12: false })`, expect: 'R2' },
  { name: 'R3 mutated options', file: 'a.ts', src: `const O: any = { month: 'short', timeZone: 'Asia/Manila' }\nO.hour = 'numeric'\nexport const s = d.toLocaleString('en-PH', O)`, expect: 'R3' },
  { name: 'R3 shadowed binding', file: 'a.ts', src: `const O = { month: 'short', timeZone: 'Asia/Manila' }\nexport function g() { const O = build(); return d.toLocaleString('en-PH', O) }`, expect: 'R3' },
  { name: 'R3 parameter', file: 'a.ts', src: `export function f(o: Intl.DateTimeFormatOptions) { return d.toLocaleDateString('en-PH', o) }`, expect: 'R3' },
  { name: 'R4 inline Date', file: 'a.ts', src: `export const s = new Date(x).toLocaleString()`, expect: 'R4' },
  { name: 'R4 const Date', file: 'a.ts', src: `const now = new Date(x)\nexport const s = now.toLocaleString('en-PH')`, expect: 'R4' },
  { name: 'R5 template', file: 'a.ts', src: 'export const s = `${new Date(x)}`', expect: 'R5' },
  { name: 'R5 String()', file: 'a.ts', src: `const d = new Date(x)\nexport const s = String(d)`, expect: 'R5' },
  { name: 'R6 static import', file: 'a.ts', src: `import { format } from 'date-fns'`, expect: 'R6' },
  { name: 'R6 scoped @date-fns/*', file: 'a.ts', src: `import { TZDate } from '@date-fns/tz'`, expect: 'R6' },
  { name: 'R6 require', file: 'a.ts', src: `const m = require('moment')`, expect: 'R6' },
  { name: 'R5 shadowed non-Date d', file: 'a.ts', src: 'const d = new Date(x)\nexport function f(d: string) { return `${d}_ds_count` }', expect: null },
  { name: 'R5 ISO string', file: 'a.ts', src: 'const d = new Date(x)\nexport const s = `${d.toISOString()}`', expect: null },
  { name: 'R6 react-day-picker', file: 'a.ts', src: `import { DayPicker } from 'react-day-picker'\nconst d = new Date(x)\nexport const t = d.getTime()`, expect: null },
  { name: 'number, bare', file: 'a.ts', src: `export const s = total.toLocaleString()`, expect: null },
  { name: 'number, fraction digits', file: 'a.ts', src: `export const s = n.toLocaleString('en-PH', { maximumFractionDigits: 2 })`, expect: null },
  { name: 'number, currency', file: 'a.ts', src: `export const s = n.toLocaleString('en-PH', { style: 'currency', currency: 'PHP' })`, expect: null },
  { name: 'date-only', file: 'a.ts', src: `export const s = d.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })`, expect: null },
  { name: 'time-only', file: 'a.ts', src: `export const s = d.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' })`, expect: null },
  { name: 'Intl date-only', file: 'a.ts', src: `export const F = new Intl.DateTimeFormat('en-PH', { month: 'long' })`, expect: null },
  { name: 'helper body (split calls, opted out)', file: 'a.ts', src: `export function f(d: Date, p: any) {\n  // datetime-join-ok: date-only half of a preset (the fix itself)\n  const a = d.toLocaleDateString('en-PH', { ...p.date, timeZone: 'Asia/Manila' })\n  // datetime-join-ok: time-only half of a preset (the fix itself)\n  const b = d.toLocaleTimeString('en-PH', { ...p.time, timeZone: 'Asia/Manila' })\n  return a + ', ' + b\n}`, expect: null },
  { name: 'reasoned opt-out on the line', file: 'a.ts', src: `export const s = d.toLocaleString('en-PH', ${C}) // datetime-join-ok: CSV cell, never rendered in a browser`, expect: null },
  { name: 'reasoned opt-out above', file: 'a.ts', src: `// datetime-join-ok: CSV cell, never rendered in a browser\nexport const s = d.toLocaleString('en-PH', ${C})`, expect: null },
]
export function runSelfTest() {
  const bad = []
  for (const c of SELF_TEST) {
    const r = scanFile(c.file, c.src)
    const got = r.findings.map((f) => f.rule)
    if (c.expect === 'parse-error') {
      if (r.parseErrors.length === 0) bad.push(`${c.name}: expected a parse error, got none`)
      continue
    }
    const ok = r.parseErrors.length === 0 && (c.expect === null ? got.length === 0 : got.length === 1 && got[0] === c.expect)
    if (!ok) bad.push(`${c.name}: expected ${c.expect ?? 'no finding'}, got ${got.join(',') || 'none'}${r.parseErrors.length ? ` (${r.parseErrors[0]})` : ''}`)
  }
  return bad
}
