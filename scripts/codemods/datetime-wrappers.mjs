#!/usr/bin/env node
// scripts/codemods/datetime-wrappers.mjs — PR B §6.2: delete every PURE wrapper of
// formatPhtDateTime (a one-parameter function whose body is at most `const d = new Date(p)`,
// one guard returning a string literal, and one formatPhtDateTime call) and call the helper
// directly, passing the wrapper's literal as `fallback`. Everything else is KEPT and reported.
//
//   NODE_OPTIONS=--max-old-space-size=8192 node scripts/codemods/datetime-wrappers.mjs --manifest
//   NODE_OPTIONS=--max-old-space-size=8192 node scripts/codemods/datetime-wrappers.mjs --apply
//
// Needs the type checker (param types: `!v` on a number-admitting param would turn epoch 0
// into the fallback; cross-file references of exported wrappers), so it builds a full
// ts.Program from tsconfig.json — hence the heap flag.
import { readFileSync, writeFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execSync } from 'node:child_process'
import ts from 'typescript'
import { scanSetFrom } from '../lib/datetime-join-matchers.mjs'
import { formatOverrides, applyEdits, importEdit } from './datetime-presets.mjs'

export const MANIFEST_PATH = 'scripts/codemods/datetime-wrappers.manifest.json'
const HELPER = 'formatPhtDateTime'
const HELPER_IMPORT = `import { ${HELPER} } from '@/lib/datetime/pht-datetime'`
const unwrap = (e) => { while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e))) e = e.expression; return e }
const isLit = (e) => e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e))
const lineCol = (sf, n) => { const p = sf.getLineAndCharacterOfPosition(n.getStart(sf)); return `${p.line + 1}:${p.character + 1}` }

/** fn = FunctionDeclaration | ArrowFunction | FunctionExpression. */
export function analyseWrapper(fn, sf, checker) {
  if (fn.parameters.length !== 1) return { ok: false, reason: 'not exactly one parameter' }
  const param = fn.parameters[0]
  if (!ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken) return { ok: false, reason: 'parameter is destructured, defaulted or rest' }
  const p = param.name.text
  const isP = (e) => { e = unwrap(e); return ts.isIdentifier(e) && e.text === p }
  let dName = null
  const isNewDateP = (e) => { e = unwrap(e); return ts.isNewExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'Date' && e.arguments?.length === 1 && isP(e.arguments[0]) }
  const isCall = (e) => {
    e = unwrap(e)
    if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression) || e.expression.text !== HELPER) return null
    const [recv, preset, obj] = e.arguments
    if (!recv || !isLit(preset) || e.arguments.length > 3) return null
    const r = unwrap(recv)
    const receiverKind = isP(r) ? 'param' : isNewDateP(r) ? 'newDateParam' : ts.isIdentifier(r) && r.text === dName ? 'newDateParam' : null
    if (!receiverKind) return null
    const overrides = {}
    if (obj) {
      if (!ts.isObjectLiteralExpression(obj)) return null
      for (const prop of obj.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return null
        const k = prop.name.text
        const v = unwrap(prop.initializer)
        if (k === 'hour12' && v.kind === ts.SyntaxKind.FalseKeyword) overrides.hour12 = false
        else if (k === 'timeZone' && isLit(v) && v.text === 'UTC') overrides.timeZone = 'UTC'
        else return null
      }
    }
    return { preset: preset.text, overrides, receiverKind }
  }
  const guardKind = (cond, negated) => {
    // negated=false: cond true ⇒ return literal. Recognised: !p | p == null | p === null || p === undefined
    cond = unwrap(cond)
    if (!negated && ts.isPrefixUnaryExpression(cond) && cond.operator === ts.SyntaxKind.ExclamationToken && isP(cond.operand)) return 'falsy'
    if (negated && isP(cond)) return 'falsy'
    const isNullCmp = (c, ops) => ts.isBinaryExpression(c) && ops.includes(c.operatorToken.kind) &&
      ((isP(c.left) && unwrap(c.right).kind === ts.SyntaxKind.NullKeyword) || (isP(c.right) && unwrap(c.left).kind === ts.SyntaxKind.NullKeyword))
    if (!negated && isNullCmp(cond, [ts.SyntaxKind.EqualsEqualsToken])) return 'nullish'
    if (negated && isNullCmp(cond, [ts.SyntaxKind.ExclamationEqualsToken])) return 'nullish'
    if (!negated && ts.isBinaryExpression(cond) && cond.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const parts = [unwrap(cond.left), unwrap(cond.right)]
      const isStrict = (c, kw) => ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && isP(c.left) &&
        (kw === 'null' ? unwrap(c.right).kind === ts.SyntaxKind.NullKeyword : ts.isIdentifier(unwrap(c.right)) && unwrap(c.right).text === 'undefined')
      if ((isStrict(parts[0], 'null') && isStrict(parts[1], 'undefined')) || (isStrict(parts[0], 'undefined') && isStrict(parts[1], 'null'))) return 'nullish'
    }
    return null
  }
  let guard = 'none'
  let fallback = null
  let call = null
  const stmts = fn.body && ts.isBlock(fn.body) ? [...fn.body.statements] : fn.body ? [fn.body] : []
  for (const st of stmts) {
    if (ts.isVariableStatement(st) && dName === null && !call && st.declarationList.declarations.length === 1 && (st.declarationList.flags & ts.NodeFlags.Const)) {
      const d = st.declarationList.declarations[0]
      if (ts.isIdentifier(d.name) && d.initializer && isNewDateP(d.initializer)) { dName = d.name.text; continue }
      return { ok: false, reason: 'a local other than `const d = new Date(p)`' }
    }
    if (ts.isIfStatement(st) && !st.elseStatement && guard === 'none' && !call) {
      const ret = ts.isBlock(st.thenStatement) ? (st.thenStatement.statements.length === 1 ? st.thenStatement.statements[0] : null) : st.thenStatement
      const k = guardKind(st.expression, false)
      if (!k || !ret || !ts.isReturnStatement(ret) || !isLit(unwrap(ret.expression))) return { ok: false, reason: 'unrecognised guard' }
      guard = k; fallback = unwrap(ret.expression).text; continue
    }
    const expr = ts.isReturnStatement(st) ? st.expression : st === fn.body ? st : null
    if (!expr) return { ok: false, reason: `unrecognised statement ${ts.SyntaxKind[st.kind]}` }
    const e = unwrap(expr)
    const direct = isCall(e)
    if (direct && !call) { call = direct; continue }
    if (ts.isConditionalExpression(e) && guard === 'none' && !call) {
      const a = isCall(e.whenTrue), b = isCall(e.whenFalse)
      if (a && isLit(unwrap(e.whenFalse))) { const k = guardKind(e.condition, true); if (k) { guard = k; fallback = unwrap(e.whenFalse).text; call = a; continue } }
      if (b && isLit(unwrap(e.whenTrue))) { const k = guardKind(e.condition, false); if (k) { guard = k; fallback = unwrap(e.whenTrue).text; call = b; continue } }
    }
    return { ok: false, reason: 'body does more than guard + format' }
  }
  if (!call) return { ok: false, reason: 'no formatPhtDateTime call' }
  if (call.overrides.timeZone === 'UTC') return { ok: false, reason: 'UTC pin documents a pre-shifted wall-clock input — kept' }
  const t = checker.getTypeAtLocation(param)
  const paramType = checker.typeToString(t)
  const admitsNumber = (ty) => (ty.isUnion() ? ty.types.some(admitsNumber) : !!(ty.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.Any | ts.TypeFlags.Unknown)))
  if (guard === 'falsy' && admitsNumber(t)) return { ok: false, reason: `falsy guard on a number-admitting param (${paramType}) — 0 would become the fallback` }
  const admitsNullish = (ty) => (ty.isUnion() ? ty.types.some(admitsNullish) : !!(ty.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Any | ts.TypeFlags.Unknown)))
  if (guard === 'none' && admitsNullish(t)) return { ok: false, reason: `unguarded wrapper on a nullable param (${paramType}) — null printed "Jan 1, 1970", the helper would print the fallback; listed for the owner, not changed` }
  return { ok: true, preset: call.preset, overrides: call.overrides, receiverKind: call.receiverKind, guard, fallback, paramType }
}

function wrapperDecls(sf) {
  const out = []
  const visit = (n) => {
    if (ts.isFunctionDeclaration(n) && n.name && n.body) out.push({ name: n.name, fn: n, statement: n })
    else if (ts.isVariableStatement(n) && (n.declarationList.flags & ts.NodeFlags.Const) && n.declarationList.declarations.length === 1) {
      const d = n.declarationList.declarations[0]
      const init = d.initializer && unwrap(d.initializer)
      if (ts.isIdentifier(d.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) out.push({ name: d.name, fn: init, statement: n })
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out.filter((w) => w.fn.getText(sf).includes(HELPER))
}

/**
 * The text range that deletes a whole statement: its own lines (JSDoc included) and, when it
 * sat alone between two blank lines, one of them. Statements sharing a line with other code
 * are cut exactly.
 */
function lineRange(sf, node, withJsDoc) {
  const text = sf.text
  const first = node.getStart(sf, withJsDoc)
  const last = node.getEnd()
  const start = text.lastIndexOf('\n', first - 1) + 1
  const nl = text.indexOf('\n', last)
  if (text.slice(start, first).trim() !== '' || text.slice(last, nl === -1 ? text.length : nl).trim() !== '') return { start: first, end: last }
  let end = nl === -1 ? text.length : nl + 1
  const blankBefore = start === 0 || (text[start - 1] === '\n' && (start === 1 || text[start - 2] === '\n'))
  if (blankBefore && text[end] === '\n') end += 1
  return { start, end }
}

/**
 * Edits for one import declaration that loses `gone` specifiers (a Set of ImportSpecifier).
 * Returns { start, end, text, removedDecl? }.
 */
function importDeclEdit(sf, decl, gone) {
  const named = decl.importClause.namedBindings
  const keep = named.elements.filter((e) => !gone.has(e))
  if (keep.length === 0) {
    if (decl.importClause.name) return { start: decl.importClause.name.getEnd(), end: named.getEnd(), text: '' }
    return { ...lineRange(sf, decl, false), text: '', removedDecl: decl.getStart(sf) }
  }
  const multiline = sf.text.slice(named.getStart(sf), named.getEnd()).includes('\n')
  if (!multiline) return { start: named.getStart(sf), end: named.getEnd(), text: `{ ${keep.map((e) => e.getText(sf)).join(', ')} }` }
  const first = named.elements[0].getStart(sf)
  const indent = sf.text.slice(sf.text.lastIndexOf('\n', first - 1) + 1, first)
  const closeIndent = sf.text.slice(sf.text.lastIndexOf('\n', named.getEnd() - 1) + 1, named.getEnd() - 1)
  return { start: named.getStart(sf), end: named.getEnd(), text: `{\n${keep.map((e) => `${indent}${e.getText(sf)},`).join('\n')}\n${closeIndent}}` }
}

/**
 * program: a ts.Program. files: the program file names to scan for wrappers. opts.rel maps a
 * program file name to the repo-relative name used in ids, edit keys and the lib/datetime
 * scope check (identity for the in-memory tests, path.relative(cwd, …) in main).
 */
export function planWrappers(program, files, opts = {}) {
  const R = opts.rel ?? ((f) => f)
  const checker = program.getTypeChecker()
  const scoped = files.filter((f) => !R(f).startsWith('lib/datetime/'))
  const wrappers = []
  const kept = []
  const edits = new Map()
  const push = (f, e) => (edits.get(f) ?? edits.set(f, []).get(f)).push(e)
  // callers: every project source file (tests included — a deleted export must not strand a test)
  const allFiles = program.getSourceFiles().filter((sf) => !sf.isDeclarationFile && !R(sf.fileName).split('/').includes('node_modules'))
  const gone = new Map() // import declaration → Set(ImportSpecifier) losing a name
  for (const file of scoped) {
    const sf = program.getSourceFile(file)
    if (!sf) continue
    for (const w of wrapperDecls(sf)) {
      const id = `${R(file)}:${lineCol(sf, w.name)} ${w.name.text}`
      const a = analyseWrapper(w.fn, sf, checker)
      if (!a.ok) { kept.push({ id, reason: a.reason }); continue }
      const sym = checker.getSymbolAtLocation(w.name)
      const calls = []
      const importSpecs = []
      let blocked = null
      for (const other of allFiles) {
        if (!other.text.includes(w.name.text)) continue
        const visit = (n) => {
          if (blocked) return
          if (ts.isIdentifier(n) && n.text === w.name.text && n !== w.name) {
            const s = checker.getSymbolAtLocation(n)
            const target = s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s
            if (target === sym) {
              const p = n.parent
              if (ts.isImportSpecifier(p)) importSpecs.push({ sf: other, spec: p })
              else if (ts.isExportSpecifier(p)) blocked = `re-exported in ${R(other.fileName)}`
              else if (ts.isCallExpression(p) && p.expression === n && p.arguments.length === 1 && !ts.isSpreadElement(p.arguments[0])) calls.push({ sf: other, call: p })
              else blocked = `used as a value in ${R(other.fileName)}:${lineCol(other, n)}`
            }
          }
          ts.forEachChild(n, visit)
        }
        visit(other)
      }
      // `import { fmt as f }`: the callers use another name, so they cannot be found by name.
      for (const other of allFiles) {
        if (blocked) break
        for (const st of other.statements) {
          if (!ts.isImportDeclaration(st) || !st.importClause?.namedBindings || !ts.isNamedImports(st.importClause.namedBindings)) continue
          for (const spec of st.importClause.namedBindings.elements) {
            if (spec.propertyName?.text !== w.name.text) continue
            const s = checker.getSymbolAtLocation(spec.name)
            if (s && s.flags & ts.SymbolFlags.Alias && checker.getAliasedSymbol(s) === sym) blocked = `imported under an alias in ${R(other.fileName)}`
          }
        }
      }
      if (blocked) { kept.push({ id, reason: blocked }); continue }
      const o = formatOverrides({ ...a.overrides, fallback: a.guard === 'none' ? undefined : a.fallback })
      for (const { sf: csf, call } of calls) {
        push(R(csf.fileName), { start: call.getStart(csf), end: call.getEnd(), text: `${HELPER}(${call.arguments[0].getText(csf)}, '${a.preset}'${o})` })
      }
      push(R(file), { ...lineRange(sf, w.statement, true), text: '' })
      for (const { sf: isf, spec } of importSpecs) {
        const decl = spec.parent.parent.parent
        const key = { sf: isf, decl }
        const k = [...gone.keys()].find((x) => x.decl === decl) ?? key
        ;(gone.get(k) ?? gone.set(k, new Set()).get(k)).add(spec)
      }
      wrappers.push({ id, file: R(file), name: w.name.text, exported: !!w.statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
        source: w.statement.getText(sf), paramType: a.paramType, guard: a.guard, preset: a.preset, overrides: a.overrides,
        fallback: a.guard === 'none' ? null : a.fallback, receiverKind: a.receiverKind, calls: calls.length })
    }
  }
  for (const [{ sf: isf, decl }, specs] of gone) push(R(isf.fileName), importDeclEdit(isf, decl, specs))
  return { wrappers, kept, edits, program }
}

/** Returns { [file]: newText } for every file with edits; adds the helper import where a file now calls it. */
export function applyPlan(plan, readText) {
  const out = {}
  for (const [file, list] of plan.edits) {
    const text = readText(file)
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    const all = [...list]
    const hasImport = /import\s*\{[^}]*\bformatPhtDateTime\b[^}]*\}\s*from/.test(text)
    if (!hasImport && list.some((e) => e.text.startsWith(HELPER))) {
      const imports = sf.statements.filter(ts.isImportDeclaration)
      const removed = new Set(list.filter((e) => e.removedDecl !== undefined).map((e) => e.removedDecl))
      const remaining = imports.filter((i) => !removed.has(i.getStart(sf)))
      if (remaining.length) { const end = remaining[remaining.length - 1].getEnd(); all.push({ start: end, end, text: `\n${HELPER_IMPORT}` }) }
      else if (imports.length) { const at = Math.min(...list.filter((e) => e.removedDecl !== undefined).map((e) => e.start)); all.push({ start: at, end: at, text: `${HELPER_IMPORT}\n` }) }
      else all.push(importEdit(file, sf))
    }
    let next = applyEdits(text, all)
    // drop the helper import if the file no longer calls it (its only use was the deleted wrapper)
    if ((next.match(/\bformatPhtDateTime\b/g) ?? []).length === 1) {
      next = next.replace(/^import \{ formatPhtDateTime \} from '[^']+'\n/m, '')
        .replace(/(import \{[^}]*?)\bformatPhtDateTime,\s*/, '$1')
        .replace(/(import \{[^}]*?),\s*formatPhtDateTime\b/, '$1')
    }
    out[file] = next.replace(/^\n+/, '')
  }
  return out
}

function loadProgram() {
  const cfg = ts.getParsedCommandLineOfConfigFile('tsconfig.json', {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, ' ')) } })
  return ts.createProgram({ rootNames: cfg.fileNames, options: { ...cfg.options, noEmit: true } })
}
function main(argv) {
  // Program file names are absolute; everything the codemod records is repo-relative.
  const cwd = process.cwd()
  const rel = (f) => relative(cwd, f)
  const files = scanSetFrom(execSync('git ls-files app components lib hooks', { encoding: 'utf8', maxBuffer: 1 << 26 })).map((f) => resolve(cwd, f))
  const program = loadProgram()
  const plan = planWrappers(program, files, { rel })
  if (argv[0] === '--manifest') {
    writeFileSync(MANIFEST_PATH, JSON.stringify({ base: execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim(), count: plan.wrappers.length, wrappers: plan.wrappers, kept: plan.kept }, null, 1) + '\n')
    console.log(`wrote ${MANIFEST_PATH}: ${plan.wrappers.length} pure wrapper(s) (${plan.wrappers.reduce((n, w) => n + w.calls, 0)} call(s)), ${plan.kept.length} kept`)
  } else if (argv[0] === '--apply') {
    const man = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
    const now = new Map(plan.wrappers.map((w) => [w.id, w.source]))
    const drift = man.wrappers.filter((w) => now.get(w.id) !== w.source)
    if (drift.length || plan.wrappers.length !== man.wrappers.length) { console.error(`✗ manifest drift: ${drift.map((w) => w.id).join(', ') || 'count changed'} — regenerate it`); process.exit(1) }
    const out = applyPlan(plan, (f) => readFileSync(f, 'utf8'))
    for (const [f, t] of Object.entries(out)) writeFileSync(f, t)
    console.log(`rewrote ${Object.keys(out).length} file(s); deleted ${plan.wrappers.length} wrapper(s)`)
  } else { console.error('usage: datetime-wrappers.mjs --manifest | --apply'); process.exit(2) }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
