// scripts/lib/ts-global-object.mjs
//
// Shared TypeScript-AST helpers for the guards that must recognise "the global object" (window | globalThis | self,
// an identifier bound directly to one, or document.defaultView) and honour lexical shadowing. Moved verbatim out of
// scripts/check-native-confirm.mjs so scripts/check-page-cover-keys.mjs resolves `window` exactly the same way.
// Needs the `typescript` package, so only guards that run after `npm ci` import it.

import ts from 'typescript'

const GLOBALS = new Set(['window', 'globalThis', 'self'])

export function scriptKindFor(file) {
  if (file.endsWith('x')) return file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.JSX
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

/** Strip parentheses and TS-only wrappers so `(window as any).confirm` and `(confirm)(…)` resolve. */
export function unwrap(node) {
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

export const isStringKey = (node, text) =>
  !!node &&
  ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === text)

/** `document` / `window.document` / `globalThis.document` (its `.defaultView` is the window). */
function isDocumentRef(node, depth) {
  const n = unwrap(node)
  if (ts.isIdentifier(n)) return n.text === 'document' && !declaredAsAnythingElse(n)
  if (ts.isPropertyAccessExpression(n)) return n.name.text === 'document' && isGlobalObject(n.expression, depth)
  if (ts.isElementAccessExpression(n)) return isStringKey(n.argumentExpression, 'document') && isGlobalObject(n.expression, depth)
  return false
}

/**
 * Is this expression the global object: window | globalThis | self, an identifier
 * bound directly to one (alias, followed through alias-of-alias), or
 * document.defaultView? `depth` bounds alias chains so `const a = b; const b = a`
 * cannot loop the scanner.
 */
export function isGlobalObject(node, depth = 0) {
  if (depth > 8) return false
  const n = unwrap(node)
  if (ts.isIdentifier(n)) return GLOBALS.has(n.text) || isGlobalAlias(n, depth)
  if (ts.isPropertyAccessExpression(n)) return n.name.text === 'defaultView' && isDocumentRef(n.expression, depth + 1)
  if (ts.isElementAccessExpression(n)) {
    return isStringKey(n.argumentExpression, 'defaultView') && isDocumentRef(n.expression, depth + 1)
  }
  return false
}

/** Is `document` redeclared locally? (Then it is not the DOM document.) */
const declaredAsAnythingElse = (id) => {
  for (let n = id.parent; n; n = n.parent) if (scopeDeclares(n, id.text)) return true
  return false
}

/**
 * Walk up from the identifier: the nearest scope declaring its name decides. A plain
 * `const|let|var w = <global object>` is an alias; any other declaration (parameter,
 * function, destructure, import…) is not.
 */
function isGlobalAlias(id, depth) {
  for (let n = id.parent; n; n = n.parent) {
    const sts = ts.isSourceFile(n) || ts.isModuleBlock(n) || ts.isBlock(n) ? n.statements : null
    if (sts) {
      for (const st of sts) {
        if (!ts.isVariableStatement(st)) continue
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.name.text === id.text) {
            return !!d.initializer && isGlobalObject(d.initializer, depth + 1)
          }
        }
      }
    }
    if (scopeDeclares(n, id.text)) return false
  }
  return false
}

/** Names introduced by a binding name (identifier or destructuring pattern). */
function bindingNames(name, out) {
  if (ts.isIdentifier(name)) {
    out.push(name.text)
    return
  }
  for (const el of name.elements) if (!ts.isOmittedExpression(el)) bindingNames(el.name, out)
}

/** Names a single statement declares in the scope that directly contains it. */
function statementNames(st, out) {
  if (ts.isVariableStatement(st)) {
    for (const d of st.declarationList.declarations) bindingNames(d.name, out)
  } else if (
    (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) &&
    st.name
  ) {
    out.push(st.name.text)
  } else if (ts.isModuleDeclaration(st) && ts.isIdentifier(st.name)) {
    out.push(st.name.text)
  } else if (ts.isImportEqualsDeclaration(st)) {
    out.push(st.name.text)
  } else if (ts.isImportDeclaration(st) && st.importClause) {
    const c = st.importClause
    if (c.name) out.push(c.name.text)
    if (c.namedBindings) {
      if (ts.isNamespaceImport(c.namedBindings)) out.push(c.namedBindings.name.text)
      else for (const el of c.namedBindings.elements) out.push(el.name.text)
    }
  }
}

/** `var` declarations hoist to the enclosing function / file, through nested blocks but not nested functions. */
function hoistedVarNames(node, out) {
  const visit = (n) => {
    if (ts.isFunctionLike(n) || ts.isClassLike(n)) return
    if (ts.isVariableDeclarationList(n) && !(n.flags & ts.NodeFlags.BlockScoped)) {
      for (const d of n.declarations) bindingNames(d.name, out)
    }
    ts.forEachChild(n, visit)
  }
  ts.forEachChild(node, visit)
}

/** Does this node, as a scope, directly declare `name`? */
export function scopeDeclares(n, name) {
  const names = []
  if (ts.isSourceFile(n) || ts.isModuleBlock(n) || ts.isBlock(n)) {
    for (const st of n.statements) statementNames(st, names)
    if (ts.isSourceFile(n)) hoistedVarNames(n, names)
  } else if (ts.isCaseBlock(n)) {
    for (const clause of n.clauses) for (const st of clause.statements) statementNames(st, names)
  } else if (ts.isFunctionLike(n)) {
    for (const p of n.parameters) bindingNames(p.name, names)
    if (ts.isFunctionExpression(n) && n.name) names.push(n.name.text)
    if (n.body) hoistedVarNames(n.body, names)
  } else if (ts.isCatchClause(n)) {
    if (n.variableDeclaration) bindingNames(n.variableDeclaration.name, names)
  } else if (ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n)) {
    if (n.initializer && ts.isVariableDeclarationList(n.initializer)) {
      for (const d of n.initializer.declarations) bindingNames(d.name, names)
    }
  } else if (ts.isClassLike(n)) {
    if (n.name) names.push(n.name.text)
  }
  return names.includes(name)
}
