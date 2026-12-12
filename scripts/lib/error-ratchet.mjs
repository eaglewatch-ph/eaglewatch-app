// Shared by scripts/check-raw-error-text.mjs (lint:raw-error-text) and scripts/check-raw-db-error.mjs
// (lint:raw-db-error): a per-file COUNT ratchet over TypeScript ASTs. The baseline is debt, not an allowlist — it can only shrink.
//
// Matching is done on the parsed tree (the TypeScript compiler API, as lib/datetime-join-matchers.mjs and
// __tests__/helpers/action-calls.ts already do), never on lines of text: a comment is not a node, so commented-out code
// cannot hide or fake a site, and an expression wrapped over five lines is one node however it is formatted.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

export const isTestPath = (f) => /(^|\/)(__tests__|__fixtures__|e2e|tests)\/|\.(test|spec)\.[tj]sx?$/.test(f)

/** .ts parses as TS (so `<T>x` casts and generic arrows stay legal); .tsx, .jsx and the .fixture files parse as TSX/JSX. */
export function scriptKindFor(file) {
  if (/\.[cm]?ts$/.test(file)) return ts.ScriptKind.TS
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX
  return ts.ScriptKind.TSX
}
export const parseSource = (src, file = 'file.tsx') =>
  ts.createSourceFile(file, src, ts.ScriptTarget.Latest, /* setParentNodes */ true, scriptKindFor(file))

/** The module's directive prologue (its leading string-literal statements; comments are trivia) names `directive`. */
export function hasDirective(sf, directive) {
  for (const st of sf.statements) {
    if (!(ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression))) return false
    if (st.expression.text === directive) return true
  }
  return false
}

/** The module has a bare side-effect import of `specifier` (`import 'server-only'`), which the bundler turns into a build error in a client bundle. */
export function hasBareImport(sf, specifier) {
  return sf.statements.some((st) => ts.isImportDeclaration(st) && !st.importClause && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text === specifier)
}

/** Strip parentheses, `as T`, `<T>x`, `satisfies T` and `!` — none of them change what a value is. */
export function unwrap(e) {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression
  return e
}

/** `<id> instanceof Error` → the identifier's text, else null. */
export function instanceofError(e) {
  const x = unwrap(e)
  return ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && ts.isIdentifier(x.left) && ts.isIdentifier(x.right) && x.right.text === 'Error' ? x.left.text : null
}
/** `a && b && c` → [a, b, c] (parentheses ignored). */
export function conjuncts(e) {
  const x = unwrap(e)
  return ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [...conjuncts(x.left), ...conjuncts(x.right)] : [x]
}

/**
 * Every comment in the file, taken from the PARSER's trivia ranges (leading + trailing comment ranges of every token),
 * never from raw line text — so a marker spelled inside a string literal or template is not a comment and excuses
 * nothing. Same technique as collectComments in scripts/lib/datetime-join-matchers.mjs. JSX text is skipped (a `//`
 * inside it is text). Each entry: { text, startLine, endLine (1-based), ownLine (nothing else on its line(s)) }.
 */
export function collectComments(sf) {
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
    const stop = sf.getLineAndCharacterOfPosition(end)
    const lineStart = sf.getPositionOfLineAndCharacter(start.line, 0)
    const nl = text.indexOf('\n', end)
    const after = text.slice(end, nl === -1 ? text.length : nl).trim()
    const before = text.slice(lineStart, pos).trim()
    // "own line": only whitespace before it (or a JSX `{` — `{/* raw-error-ok: … */}`) and nothing but `}` after it.
    out.push({ text: text.slice(pos, end), startLine: start.line + 1, endLine: stop.line + 1, ownLine: (before === '' || before === '{') && (after === '' || after === '}') })
  }
  return out
}

/**
 * `// <marker>: <reason>` (or a block comment of the same shape), as a REAL comment, that either sits on a line the node
 * spans, or is a comment-only line directly above the node's first line. The reason is mandatory: a bare
 * `// raw-error-ok:` does not excuse. A trailing marker on the PREVIOUS statement does not excuse this one, and a
 * marker inside a string literal is not a comment at all. `first` / `last` are 0-based line numbers of the node.
 */
export function optedOut(comments, first, last, marker) {
  const re = new RegExp(`^(?://|/\\*)\\s*${marker}:\\s*[^\\s*/]`)
  return comments.some((c) => re.test(c.text) && ((c.startLine - 1 <= last && c.endLine - 1 >= first) || (c.ownLine && c.endLine - 1 === first - 1)))
}

/**
 * Where an `<id> instanceof Error` test makes `<id>` an Error, and so makes `<id>.message` the exception's own text:
 * the `then` of `if (…)`, the `whenTrue` of `… ? … : …`, the right-hand side of `… && …`. Returns { ids, scope } or null.
 * (The else branch, code after the `if`, and `||` conditions are NOT narrowed.)
 */
function narrowing(node) {
  let cond = null
  let scope = null
  if (ts.isIfStatement(node)) { cond = node.expression; scope = node.thenStatement }
  else if (ts.isConditionalExpression(node)) { cond = node.condition; scope = node.whenTrue }
  else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) { cond = node.left; scope = node.right }
  if (!cond) return null
  const ids = conjuncts(cond).map(instanceofError).filter((id) => id !== null)
  return ids.length ? { ids, scope } : null
}

/**
 * Walk a parsed file. `match(node, catchNames)` returns a rule label or null; `catchNames` are the bindings of the
 * enclosing `catch (x)` clauses and `.catch((x) => …)` / `.then(_, (x) => …)` callbacks (innermost last, popped on exit)
 * and, with `opts.narrowInstanceofError`, the identifiers an enclosing `x instanceof Error` test has narrowed (rule R16).
 * Returns the hits that are not opted out: [{ line, rule, code }].
 */
export function collectHits(sf, src, marker, match, opts = {}) {
  let comments = null                      // parsed lazily: most files have no hit
  const hits = []
  const catchNames = []
  const bindingOf = (fn) => (fn.parameters[0] && ts.isIdentifier(fn.parameters[0].name) ? fn.parameters[0].name.text : null)
  const isRejectionCallback = (fn) => {
    const call = fn.parent
    if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return false
    const name = call.expression.name.text
    return (name === 'catch' && call.arguments[0] === fn) || (name === 'then' && call.arguments[1] === fn)
  }
  const visit = (node) => {
    let binding = null
    if (ts.isCatchClause(node) && node.variableDeclaration && ts.isIdentifier(node.variableDeclaration.name)) binding = node.variableDeclaration.name.text
    else if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && isRejectionCallback(node)) binding = bindingOf(node)
    if (binding) catchNames.push(binding)
    const rule = match(node, catchNames)
    if (rule) {
      const first = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line
      const last = sf.getLineAndCharacterOfPosition(node.getEnd()).line
      comments ??= collectComments(sf)
      if (!optedOut(comments, first, last, marker)) hits.push({ line: first + 1, rule, code: node.getText(sf).split('\n')[0].trim().slice(0, 140) })
    }
    const narrowed = opts.narrowInstanceofError ? narrowing(node) : null
    ts.forEachChild(node, (child) => {
      if (narrowed && child === narrowed.scope) {
        catchNames.push(...narrowed.ids)
        visit(child)
        catchNames.length -= narrowed.ids.length
      } else visit(child)
    })
    if (binding) catchNames.pop()
  }
  visit(sf)
  return hits
}

/**
 * { problems, warnings } for `counts` against `baseline`. Growth (a higher count, a file missing from the baseline) is always a problem.
 * A STALE baseline (a lower count, or an entry whose file has no sites any more) is a problem too, unless `opts.staleIsWarning` (a rule set's
 * `staleIsWarning: true`): then it is a warning, so a PR tested on top of a newer main that already fixed a site does not go red.
 */
export function judgeAll(counts, baseline, opts = {}) {
  const problems = []
  const warnings = []
  const stale = opts.staleIsWarning ? warnings : problems
  for (const [file, n] of Object.entries(counts)) {
    const allowed = baseline[file]
    if (allowed === undefined) problems.push(`${file}: ${n} site(s), not in the baseline — a NEW file with the pattern`)
    else if (n > allowed) problems.push(`${file}: ${n} site(s), baseline allows ${allowed} — a NEW one was added`)
    else if (n < allowed) stale.push(`${file}: ${n} site(s) but the baseline says ${allowed} — baseline is stale, lower it (--write-baseline)`)
  }
  for (const file of Object.keys(baseline)) {
    if (!(file in counts)) stale.push(`stale baseline entry ${file}: no sites any more (fixed, renamed or deleted) — remove the entry (--write-baseline)`)
  }
  return { problems, warnings }
}

/** The fatal problems only (see judgeAll). */
export function judge(counts, baseline, opts = {}) {
  return judgeAll(counts, baseline, opts).problems
}

function selfTest(rs) {
  const failures = []
  const read = (f) => fs.readFileSync(path.join(rs.fixtureDir, `${f}.fixture`), 'utf8')
  const check = (label, got, want) => { if (got !== want) failures.push(`${label}: found ${got}, expected ${want}`) }
  const byRule = rs.scan(read('positive')).reduce((m, h) => ({ ...m, [h.rule]: (m[h.rule] ?? 0) + 1 }), {})
  for (const [rule, want] of Object.entries(rs.selfTest.positive)) check(`positive fixture, rule ${rule}`, byRule[rule] ?? 0, want)
  check('positive fixture, total (a rule that is not listed fired)', Object.values(byRule).reduce((a, b) => a + b, 0), Object.values(rs.selfTest.positive).reduce((a, b) => a + b, 0))
  check('negative fixture', rs.scan(read('negative')).length, 0)
  check('opt-out fixture (a reasoned marker excuses, a bare marker does not)', rs.scan(read('optout')).length, rs.selfTest.optout)
  if (rs.directive) check('directive gate (the same text under the other directive)', rs.scan(read('wrong-directive')).length, 0)
  return failures
}

/** Tracked, non-test .ts/.tsx under app/components/hooks/lib — in the working tree, or at `ref` (read-only, for measuring main). */
export function listSources(ref) {
  const out = ref
    ? execFileSync('git', ['ls-tree', '-r', '--name-only', ref, '--', 'app', 'components', 'hooks', 'lib'], { encoding: 'utf8', maxBuffer: 1 << 28 })
    : execFileSync('git', ['ls-files', '--', 'app', 'components', 'hooks', 'lib'], { encoding: 'utf8', maxBuffer: 1 << 28 })
  return out.split('\n').filter((f) => /\.tsx?$/.test(f) && !isTestPath(f))
}

/** { counts, scanned, byPopulation, total } over `files`; `read(file)` returns the source, or null for a listed-but-missing file.
 *  `byPopulation` counts the scanned files per `rs.populations` entry (a file may count in more than one); {} when the rule set has none. */
export function measure(rs, files, read) {
  const counts = {}
  let scanned = 0
  const byPopulation = Object.fromEntries((rs.populations ?? []).map((p) => [p.label, 0]))
  for (const f of files) {
    const src = read(f)
    if (src == null) continue
    // `countListed`: the floor counts every readable listed file, not only those with a hint, so cleaning drift away cannot starve it.
    if (rs.countListed) scanned += 1
    if (!(rs.hints ?? [rs.directive]).some((h) => src.includes(h))) continue
    const sf = parseSource(src, f)
    if (!(rs.inScope ? rs.inScope(sf) : hasDirective(sf, rs.directive))) continue
    if (!rs.countListed) scanned += 1
    for (const p of rs.populations ?? []) if (p.test(sf)) byPopulation[p.label] += 1
    if (!src.includes(rs.needle ?? 'message')) continue      // every rule set needs its text (a `.message`, a `refresh`) to match anything
    const n = rs.scanParsed(sf, src).length
    if (n) counts[f] = n
  }
  return { counts, scanned, byPopulation, total: Object.values(counts).reduce((a, b) => a + b, 0) }
}

/** Why a scan that saw `scanned` files (`byPopulation` per rs.populations entry) is blind, or null. A rule set that scans two
 *  populations under one `inScope` gives each its own floor: one population alone can clear the combined floor while the other
 *  goes blind (server-only modules alone outnumber the old 'use server' floor). */
export function blindScan(rs, scanned, byPopulation = {}) {
  if (scanned < rs.minFiles) return `only ${scanned} ${rs.scopeLabel ?? `'${rs.directive}'`} file(s) scanned (floor ${rs.minFiles})`
  for (const p of rs.populations ?? []) {
    if ((byPopulation[p.label] ?? 0) < p.minFiles) return `only ${byPopulation[p.label] ?? 0} ${p.label} file(s) scanned (floor ${p.minFiles})`
  }
  return null
}

export function runRatchet(rs) {
  const argv = process.argv.slice(2)
  const baselineArg = argv.find((a) => a.startsWith('--baseline='))
  const baselinePath = baselineArg ? baselineArg.slice('--baseline='.length) : rs.baselinePath   // the override exists for the tests
  const failures = selfTest(rs)
  if (failures.length) {
    console.error(`${rs.script}: SELF-TEST FAILED — the matcher is blind or over-eager, so a clean run would prove nothing.\n`)
    for (const f of failures) console.error(`  • ${f}`)
    process.exit(2)
  }

  const { counts, scanned, byPopulation, total } = measure(rs, listSources(), (f) => { try { return fs.readFileSync(f, 'utf8') } catch { return null } })
  const blind = blindScan(rs, scanned, byPopulation)
  if (blind) {
    console.error(`${rs.script}: ${blind} — the scan is blind. Fix the scan; do not lower the floor to make this pass.`)
    process.exit(2)
  }

  const baseline = fs.existsSync(baselinePath) ? JSON.parse(fs.readFileSync(baselinePath, 'utf8')) : null

  if (argv.includes('--write-baseline')) {
    if (baseline) {
      const grew = Object.entries(counts).filter(([f, n]) => n > (baseline[f] ?? 0))
      if (grew.length) {
        console.error(`${rs.script}: --write-baseline refuses — the baseline only shrinks. These grew or are new:\n${grew.map(([f, n]) => `  ${f}: ${n} (baseline ${baseline[f] ?? 'none'})`).join('\n')}`)
        process.exit(1)
      }
    }
    const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)))
    fs.writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`)
    console.log(`${rs.script}: wrote ${baselinePath} — ${total} site(s) in ${Object.keys(sorted).length} file(s) (${scanned} ${rs.scopeLabel ?? `'${rs.directive}'`} files scanned)`)
    process.exit(0)
  }

  if (!baseline) {
    console.error(`${rs.script}: ${baselinePath} is missing. Create it once with:  node ${rs.script} --write-baseline`)
    process.exit(2)
  }
  const { problems, warnings } = judgeAll(counts, baseline, { staleIsWarning: rs.staleIsWarning === true })
  if (warnings.length) {
    console.warn(`\n⚠ ${rs.name}: ${warnings.length} stale baseline entr${warnings.length === 1 ? 'y' : 'ies'} (warning only — nothing grew)\n`)
    for (const w of warnings) console.warn(`  ${w}`)
    console.warn(`\n  Another PR may have fixed these on a newer main. Lower the baseline when convenient:  node ${rs.script} --write-baseline\n`)
  }
  if (problems.length === 0) {
    const exact = warnings.length === 0 ? 'match the baseline exactly' : 'are within the baseline (stale entries warned above)'
    console.log(`✓ ${rs.name}: ${total} legacy site(s) in ${Object.keys(counts).length} file(s) ${exact} (${scanned} ${rs.scopeLabel ?? `'${rs.directive}'`} files scanned)`)
    process.exit(0)
  }
  console.error(`\n✗ ${rs.name}: ${problems.length} problem(s)\n`)
  for (const p of problems) console.error(`  ${p}`)
  console.error(`\n${rs.fixHint}\n`)
  process.exit(1)
}
