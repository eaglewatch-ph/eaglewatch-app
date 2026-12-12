#!/usr/bin/env node
// scripts/codemods/datetime-presets.mjs — migrate every combined date+time Intl call to
// formatPhtDateTime (lib/datetime/pht-datetime.ts). Spec §2:
// docs/superpowers/specs/2026-10-05-webkit-datetime-join-design.md
//
//   node scripts/codemods/datetime-presets.mjs --manifest          record every site (before ANY edit)
//   node scripts/codemods/datetime-presets.mjs --apply lib/ app/x  rewrite the manifest's sites under the prefixes
//   node scripts/codemods/datetime-presets.mjs --status            applied vs pending per manifest file
//   node scripts/codemods/datetime-presets.mjs --merge-b           PR B §6.1: rename every retired preset literal (RENAME_B)
//   node scripts/codemods/datetime-presets.mjs --jsx-c-manifest    PR C/E: list every JSX child call of the chosen helpers (rewritten + kept) into a scratch file;
//                                                                   the tracked manifest is replaced only with --write
//   (--jsx-c-manifest, --jsx-c and --jsx-c-verify take --manifest=<path>; default is the PR C record, scripts/codemods/datetime-jsx.manifest.json)
//   (--jsx-c-manifest takes --callees=formatPhtDateTime,formatDatePHT,formatTimestampDatePHT,formatPhtTimeIso — which helpers the batch scans,
//    default formatPhtDateTime (the PR C / D shape). The record stores them as its top-level `callees`; --jsx-c and --jsx-c-verify read that
//    field back, and a record without it is a PR C / D record = ['formatPhtDateTime']. Each site carries { id, component, inputMode, valueText,
//    preset?, opts }; a site without component / inputMode is PhtDateTime / value.)
//   node scripts/codemods/datetime-presets.mjs --jsx-c             PR C/E: rewrite them to <PhtDateTime> / <PhtDate> / <PhtTime> (drift-checked against the manifest)
//   node scripts/codemods/datetime-presets.mjs --jsx-c-verify      PR C/E: every manifest site is now the recorded element with the same value/options
//
// Sites come from the guard's own scanner (scripts/lib/datetime-join-matchers.mjs): ONE
// definition of "a combined call". The manifest is the independent record the Node oracle
// (lib/datetime/__tests__/pht-datetime.manifest.test.ts) tests against. No guessing: an
// unmappable site fails the run, naming the site. On a merge conflict later: take main,
// regenerate the manifest, re-run --apply.
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { scanSource, scanSetFrom, findBinding, referencesOf, DATE_FIELDS, TIME_FIELDS, MAYBE, PREFILTER } from '../lib/datetime-join-matchers.mjs'
import { LEGACY_SHAPES, RENAME_B } from '../lib/pht-datetime-cases.mjs'

export const MANIFEST_PATH = 'scripts/codemods/datetime-presets.manifest.json'
const SHAPE_KEYS = new Set([...DATE_FIELDS, ...TIME_FIELDS, 'timeZoneName'])
const IMPORT_RE = /import\s*\{[^}]*\bformatPhtDateTime\b[^}]*\}\s*from/

const sameShape = (a, b) => {
  const ka = Object.keys(a)
  return ka.length === Object.keys(b).length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && b[k] === a[k])
}

export function mapSignature({ locale, options }) {
  if (locale !== 'en-PH') return { error: `locale ${JSON.stringify(locale)} (only 'en-PH' has presets)` }
  const shape = {}
  const overrides = {}
  for (const [k, v] of Object.entries(options)) {
    if (k === 'timeZone') {
      if (v === 'UTC') overrides.timeZone = 'UTC'
      else if (v !== 'Asia/Manila') return { error: `timeZone ${JSON.stringify(v)} (only Asia/Manila or UTC)` }
    } else if (k === 'hour12') {
      if (v === false) overrides.hour12 = false
      else if (v !== true) return { error: `hour12 ${JSON.stringify(v)}` }
    } else if (!SHAPE_KEYS.has(k)) {
      return { error: `unsupported option ${k}` }
    } else shape[k] = v
  }
  if (!('timeZone' in options)) return { error: 'no timeZone (the output would depend on the host zone)' }
  for (const [preset, shapes] of Object.entries(LEGACY_SHAPES)) {
    if (shapes.some((s) => sameShape(s, shape))) return { preset, overrides }
  }
  return { error: `no preset for shape ${JSON.stringify(shape)}` }
}

const quote = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
export function formatOverrides(o) {
  const parts = []
  if (o.hour12 === false) parts.push('hour12: false')
  if (o.timeZone === 'UTC') parts.push(`timeZone: 'UTC'`)
  if (typeof o.fallback === 'string' && o.fallback !== '—') parts.push(`fallback: ${quote(o.fallback)}`)
  return parts.length ? `, { ${parts.join(', ')} }` : ''
}

function signatureOf(site) {
  if (site.rule === 'R3') return { error: `unverifiable options (${site.why})` }
  if (site.rule === 'R4') return { error: 'option-less toLocaleString on a Date — no timeZone to keep; rewrite by hand' }
  if (site.form !== 'member' && site.form !== 'intl') return { error: `${site.form} call form — rewrite by hand` }
  const loc = site.localeNode
  if (!loc || !(ts.isStringLiteral(loc) || ts.isNoSubstitutionTemplateLiteral(loc))) return { error: 'locale is not a string literal' }
  const r = site.options
  if (r.kind !== 'alts' || r.alts.length !== 1) return { error: 'options are missing or conditional — rewrite by hand' }
  const options = {}
  for (const [k, v] of r.alts[0]) {
    if (v === MAYBE) return { error: `option ${k} is not a literal` }
    options[k] = v
  }
  return { locale: loc.text, options }
}

function intlBinding(site) {
  let e = site.node
  while (e.parent && (ts.isParenthesizedExpression(e.parent) || ts.isAsExpression(e.parent))) e = e.parent
  const decl = e.parent
  if (!decl || !ts.isVariableDeclaration(decl) || decl.initializer !== e || !ts.isIdentifier(decl.name)) return null
  const b = findBinding(decl.name)
  return b.kind === 'const' && b.decl === decl && b.statement.declarationList.declarations.length === 1 && !b.statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? b : null
}
function namedElsewhere(b, sf) {
  const out = []
  const visit = (n) => {
    if (ts.isIdentifier(n) && n !== b.nameNode && n.text === b.nameNode.text) out.push(n)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}
function intlUses(b, sf) {
  const refs = referencesOf(b, sf)
  const ok = refs.length > 0 && namedElsewhere(b, sf).length === refs.length && refs.every((r) => {
    const pa = r.parent
    return ts.isPropertyAccessExpression(pa) && pa.expression === r && pa.name.text === 'format' &&
      ts.isCallExpression(pa.parent) && pa.parent.expression === pa && pa.parent.arguments.length === 1
  })
  return ok ? refs.map((r) => r.parent.parent) : null
}

export function manifestEntries(file, text) {
  if (!PREFILTER.test(text)) return { entries: [], errors: [] }
  const r = scanSource(file, text, { keepNodes: true })
  if (r.parseErrors.length) return { entries: [], errors: r.parseErrors }
  const entries = []
  const errors = []
  for (const s of r.sites) {
    if (!s.rule || s.optOut) continue
    const where = `${file}:${s.line}:${s.column} ${s.method}`
    const sig = signatureOf(s)
    if (sig.error) { errors.push(`${where}: ${sig.error}`); continue }
    const m = mapSignature(sig)
    if (m.error) { errors.push(`${where}: ${m.error}`); continue }
    const entry = {
      id: `${file}:${s.line}:${s.column}`, file, line: s.line, column: s.column, rule: s.rule, method: s.method, form: s.form,
      optional: s.optional, receiver: s.form === 'member' ? s.receiverNode.getText(r.sf) : null,
      locale: sig.locale, options: sig.options, preset: m.preset, overrides: m.overrides,
    }
    if (s.form === 'intl') {
      const b = intlBinding(s)
      const uses = b && intlUses(b, r.sf)
      if (!uses) { errors.push(`${where}: Intl formatter must be a non-exported \`const X = new Intl.DateTimeFormat(…)\` used only as X.format(d) — rewrite by hand`); continue }
      entry.intlUses = uses.length
    }
    entries.push(entry)
  }
  return { entries, errors }
}

function isSimpleReceiver(e) {
  let x = e
  while (ts.isParenthesizedExpression(x)) x = x.expression
  if (ts.isIdentifier(x) || x.kind === ts.SyntaxKind.ThisKeyword) return true
  return ts.isPropertyAccessExpression(x) && isSimpleReceiver(x.expression)
}
// Delete ONLY the statement's own lines (start of the line holding its first token through the
// newline ending the line holding its last). Every comment survives; if other code or a trailing
// comment shares either line the statement is kept — returns null.
function statementRemoval(stmt, sf, text) {
  const first = stmt.getStart(sf)
  const lineStart = text.lastIndexOf('\n', first - 1) + 1
  if (text.slice(lineStart, first).trim() !== '') return null
  const last = stmt.getEnd()
  const nl = text.indexOf('\n', last)
  const lineEnd = nl === -1 ? text.length : nl + 1
  if (text.slice(last, nl === -1 ? text.length : nl).trim() !== '') return null
  return { start: lineStart, end: lineEnd, text: '' }
}
export function importEdit(file, sf, removed = new Set()) {
  const spec = posix.dirname(file) === 'lib/datetime' ? './pht-datetime' : '@/lib/datetime/pht-datetime'
  const line = `import { formatPhtDateTime } from '${spec}'`
  const imports = sf.statements.filter(ts.isImportDeclaration)
  if (imports.length) { const end = imports[imports.length - 1].getEnd(); return { start: end, end, text: `\n${line}` } }
  let lastDirective = null
  for (const s of sf.statements) {
    if (ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression)) lastDirective = s
    else break
  }
  if (lastDirective) { const end = lastDirective.getEnd(); return { start: end, end, text: `\n\n${line}` } }
  const firstKept = sf.statements.find((st) => !removed.has(st))
  const at = firstKept ? firstKept.getStart(sf) : sf.text.length
  return { start: at, end: at, text: `${line}\n\n` }
}
export function applyEdits(text, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end)
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].end > sorted[i - 1].start) throw new Error(`overlapping edits at ${sorted[i].start}–${sorted[i].end} and ${sorted[i - 1].start}–${sorted[i - 1].end}`)
  }
  let out = text
  for (const e of sorted) out = out.slice(0, e.start) + e.text + out.slice(e.end)
  return out
}

/** PR B §6.1: rewrite the preset literal of every formatPhtDateTime(…, '<retired>') call. */
export function mergeBSource(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const edits = []
  const visit = (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'formatPhtDateTime') {
      const p = n.arguments[1]
      if (p && (ts.isStringLiteral(p) || ts.isNoSubstitutionTemplateLiteral(p)) && Object.prototype.hasOwnProperty.call(RENAME_B, p.text)) {
        edits.push({ start: p.getStart(sf), end: p.getEnd(), text: `'${RENAME_B[p.text]}'` })
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return { text: applyEdits(text, edits), changed: edits.length }
}

export function applyToSource(file, text, entries) {
  const r = scanSource(file, text, { keepNodes: true })
  if (r.parseErrors.length) throw new Error(r.parseErrors.join('\n'))
  const sf = r.sf
  const live = r.sites.filter((s) => s.rule && !s.optOut)
  if (live.length === 0 && IMPORT_RE.test(text)) return { text, changed: 0, already: true }
  if (live.length !== entries.length) {
    throw new Error(`${file}: manifest has ${entries.length} site(s), the file has ${live.length} — it changed since the manifest; regenerate it`)
  }
  const edits = []
  const removed = new Set()
  const rewrittenOpts = new Set(live.map((s) => s.optsNode).filter(Boolean))
  live.forEach((s, i) => {
    const e = entries[i]
    const sig = signatureOf(s)
    const recv = s.form === 'member' ? s.receiverNode.getText(sf) : null
    if (sig.error || s.method !== e.method || sig.locale !== e.locale || JSON.stringify(sig.options) !== JSON.stringify(e.options) || recv !== e.receiver) {
      throw new Error(`${file}:${s.line}: site does not match manifest entry ${e.id}`)
    }
    const call = (arg) => `formatPhtDateTime(${arg}, '${e.preset}'${formatOverrides(e.overrides)})`
    if (s.form === 'member') {
      let replacement = call(recv)
      if (s.optional) {
        let top = s.node
        while (top.parent && ts.isNonNullExpression(top.parent)) top = top.parent
        const p = top.parent
        if (p && ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || ts.isCallExpression(p)) && p.expression === top)) {
          throw new Error(`${file}:${s.line}: optional chain continues past the call — rewrite by hand`)
        }
        if (!isSimpleReceiver(s.receiverNode)) throw new Error(`${file}:${s.line}: optional call on a complex receiver — rewrite by hand`)
        replacement = `(${recv} == null ? undefined : ${replacement})`
      }
      edits.push({ start: s.node.getStart(sf), end: s.node.getEnd(), text: replacement })
      let id = s.optsNode
      while (id && (ts.isParenthesizedExpression(id) || ts.isAsExpression(id) || ts.isSatisfiesExpression(id))) id = id.expression
      if (id && ts.isIdentifier(id)) {
        const b = findBinding(id)
        if (b.kind === 'const' && b.statement && b.statement.declarationList.declarations.length === 1 && !removed.has(b.statement) &&
          !b.statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
          // EVERY other identifier of that name (value or type position, `typeof X`, `export { X }`)
          // must be one of the rewritten option arguments; anything else keeps the const.
          const allRewritten = namedElsewhere(b, sf).every((ref) => {
            let x = ref
            while (x.parent && (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isSatisfiesExpression(x.parent))) x = x.parent
            return rewrittenOpts.has(x)
          })
          const del = allRewritten ? statementRemoval(b.statement, sf, text) : null
          if (del) { removed.add(b.statement); edits.push(del) }
        }
      }
    } else {
      const b = intlBinding(s)
      const uses = b && intlUses(b, sf)
      if (!uses || uses.length !== e.intlUses) throw new Error(`${file}:${s.line}: Intl formatter uses changed since the manifest`)
      for (const c of uses) edits.push({ start: c.getStart(sf), end: c.getEnd(), text: call(c.arguments[0].getText(sf)) })
      const del = statementRemoval(b.statement, sf, text)
      if (!del) throw new Error(`${file}:${s.line}: Intl formatter shares its line with other code or a comment — rewrite by hand`)
      removed.add(b.statement)
      edits.push(del)
    }
  })
  if (!IMPORT_RE.test(text)) edits.push(importEdit(file, sf, removed))
  return { text: applyEdits(text, edits), changed: live.length, already: false }
}

// ── PR C: formatPhtDateTime(…) as a JSX child → <PhtDateTime /> (spec: PR C plan, task C2) ──
const TEXT_ONLY = new Set(['option', 'title', 'textarea', 'style', 'script'])
// A class token lays its children out as boxes when its FINAL segment (after the last ':' variant, any leading/trailing '!'
// stripped) is a display value that is not plain inline flow. Matches `!flex`, `md:!grid`, `group-hover/x:flex`,
// `[@media(min-width:40rem)]:flex`, `[&>*]:grid`, `line-clamp-2` (display:-webkit-box) and `[display:flex]`.
// line-clamp-[N] is display:-webkit-box like line-clamp-N. flow-root / table-cell are NOT here on purpose:
// both are block containers whose children flow inline, so an inline <time> lays out exactly like the text it wraps.
const LAYOUT_TOKEN = /^(flex|inline-flex|grid|inline-grid|line-clamp-\d+|line-clamp-\[[^\]]+\]|contents|table|inline-table)$/
const LAYOUT_ARBITRARY = /^\[display:(flex|inline-flex|grid|inline-grid|contents|table|inline-table|-webkit-box)\]$/
const hasLayoutClass = (cls) => cls.split(/\s+/).some((tok) => {
  const last = tok.slice(tok.lastIndexOf(':') + 1).replace(/^!/, '').replace(/!$/, '')
  return LAYOUT_TOKEN.test(last) || LAYOUT_ARBITRARY.test(tok.replace(/^.*?(\[display:)/, '$1').replace(/^!|!$/g, ''))
})
const jsxQuote = (s) => `{${`'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`}}`
const jsxKind = (file) => (file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.JSX)

// A component parent is transparent when it renders its children as the ONLY content of one intrinsic element.
// Resolved by BINDING, never by name: an import specifier (module → exported name) or a function declared at the
// top level of a specific file. `cls` = the element's static classes; `classProp` = the caller prop merged into
// them; `pin` = a substring of the component source that must still be there (scripts/__tests__ pin test).
export const PASS_THROUGH = {
  imports: {
    '@/components/ui/table': {
      // pin = the WHOLE function (Codex B4): any change to its classes, cn() merge or props forwarding reds the pin test.
      TableCell: { tag: 'td', cls: 'px-3 py-2 align-top whitespace-normal [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]', classProp: 'className', source: 'components/ui/table.tsx',
        pin: 'function TableCell({ className, ...props }: React.ComponentProps<"td">) {\n  return (\n    <td\n      data-slot="table-cell"\n      className={cn(\n        "px-3 py-2 align-top whitespace-normal [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]",\n        className\n      )}\n      {...props}\n    />\n  )\n}' },
    },
    '@/components/cards/CardFields': {
      CardField: { tag: 'dd', cls: 'min-w-0 text-gray-700', classProp: 'valueClassName', source: 'components/cards/CardFields.tsx',
        // WHOLE function incl. the valueClassName default (Codex recheck): a 'flex gap-2' default would red this pin.
        pin: "export function CardField({\n  label,\n  children,\n  valueClassName = '',\n}: {\n  label: string\n  children: React.ReactNode\n  /** Extra classes for the value cell (e.g. `tabular-nums` for dates). */\n  valueClassName?: string\n}) {\n  return (\n    <>\n      <dt className=\"text-[11px] font-semibold uppercase tracking-wide text-gray-400 whitespace-nowrap\">\n        {label}\n      </dt>\n      <dd className={`min-w-0 text-gray-700 ${valueClassName}`}>{children}</dd>\n    </>\n  )\n}" },
    },
  },
  locals: {
    'app/dashboard/reports/securityassistant/uir/UirViewSheet.tsx': {
      FieldRow: { tag: 'div', cls: 'text-sm text-gray-800 break-words', classProp: null,
        pin: 'function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {\n  return (\n    <div className="grid grid-cols-[120px_1fr] gap-3 py-1.5 border-b border-gray-100 last:border-b-0">\n      <p className="text-[11px] uppercase tracking-wide text-gray-500 font-medium">{label}</p>\n      <div className="text-sm text-gray-800 break-words">{children}</div>\n    </div>\n  )\n}' },
    },
    'components/reports/IncidentViewSheet.tsx': {
      FieldRow: { tag: 'div', cls: 'text-sm text-gray-800 break-words whitespace-pre-wrap', classProp: null,
        pin: 'function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {\n  return (\n    <div className="grid grid-cols-[110px_1fr] gap-3 py-1.5 border-b border-gray-100 last:border-b-0">\n      <p className="text-[11px] uppercase tracking-wide text-gray-500 font-medium">{label}</p>\n      <div className="text-sm text-gray-800 break-words whitespace-pre-wrap">{children}</div>\n    </div>\n  )\n}' },
    },
  },
}

// `findBinding` (nearest LEXICAL binding) is imported at the top of this file — reused here, not re-imported.

// Resolve the JSX tag IDENTIFIER through its nearest lexical binding, then validate that declaration against the
// registry. A parameter, local const or nested function that shadows a registered name resolves to itself → null.
function passThroughFor(sf, file, tagName) {
  if (!ts.isIdentifier(tagName)) return null                     // <ui.TableCell>, <this.X> — never registered
  const b = findBinding(tagName)
  if (b.kind === 'import') {
    const named = b.decl.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) return null          // default / namespace import
    const el = named.elements.find((x) => x.name.text === tagName.text)
    if (!el || el.isTypeOnly || b.decl.importClause.isTypeOnly) return null
    return PASS_THROUGH.imports[b.decl.moduleSpecifier.text]?.[(el.propertyName ?? el.name).text] ?? null
  }
  if (b.kind === 'other' && ts.isFunctionDeclaration(b.decl) && b.decl.parent === sf) return PASS_THROUGH.locals[file]?.[tagName.text] ?? null
  return null
}

// An INTRINSIC element is a bare lowercase identifier (<td>, <div>). A member tag (<ui.TableCell>, <motion.td>,
// <ui.Foo.Bar>) is never one — its first character is lowercase but it is a component reference, so it must stay
// kept ("resolve by binding, never by name"). `name` overrides the text for a pass-through's resolved tag string.
const isIntrinsicTag = (tagName, name = tagName.text) => ts.isIdentifier(tagName) && /^[a-z]/.test(name)

// Climb from a fragment through the expression shapes that keep it in the same JSX parent's child list.
function enclosingJsx(node) {
  // A fragment written directly as a child: <div><>…</></div> or <><>…</></> (Codex S1).
  if (node.parent && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) return { holder: node, parent: node.parent }
  let up = node.parent
  while (up && (ts.isParenthesizedExpression(up) || ts.isConditionalExpression(up) ||
    (ts.isBinaryExpression(up) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(up.operatorToken.kind)))) up = up.parent
  if (up && ts.isJsxExpression(up) && up.parent && (ts.isJsxElement(up.parent) || ts.isJsxFragment(up.parent))) return { holder: up, parent: up.parent }
  return null
}
const nonTrivia = (children, except) => children.filter((c) => c !== except && !(ts.isJsxText(c) && c.containsOnlyTriviaWhiteSpaces))

/** PR E: every helper whose JSX-child call the codemod turns into a <time> element. `inputMode` = which prop carries the
 *  value (PhtDateTime takes `value` + a preset; the table leaves it out and the site reports 'value'). `helperModule` = the
 *  module the callee identifier must be a NAMED import from (`./pht` / `./pht-datetime` inside lib/datetime/). */
export const CALLEES = {
  formatPhtDateTime: { component: 'PhtDateTime', module: '@/components/datetime/PhtDateTime', helperModule: '@/lib/datetime/pht-datetime' },
  formatDatePHT: { component: 'PhtDate', inputMode: 'ymd', module: '@/components/datetime/PhtDate', helperModule: '@/lib/datetime/pht' },
  formatTimestampDatePHT: { component: 'PhtDate', inputMode: 'instant', module: '@/components/datetime/PhtDate', helperModule: '@/lib/datetime/pht' },
  formatPhtTimeIso: { component: 'PhtTime', inputMode: 'value', module: '@/components/datetime/PhtTime', helperModule: '@/lib/datetime/pht' },
}
const RELATIVE_HELPER = { '@/lib/datetime/pht': './pht', '@/lib/datetime/pht-datetime': './pht-datetime' }

/** The callee identifier must resolve (nearest lexical binding) to a NAMED, non-type import of the helper itself from its
 *  helperModule. A local function, a parameter, a global, a default/namespace import, an alias of another export or the
 *  same name from another module is not the PHT helper. */
function isPhtHelper(file, callee, name) {
  const b = findBinding(callee)
  if (b.kind !== 'import') return false
  const clause = b.decl.importClause
  const named = clause?.namedBindings
  if (!named || !ts.isNamedImports(named) || clause.isTypeOnly) return false
  const el = named.elements.find((x) => x.name.text === name)
  if (!el || el.isTypeOnly || (el.propertyName ?? el.name).text !== name) return false
  const spec = b.decl.moduleSpecifier.text
  const { helperModule } = CALLEES[name]
  return spec === helperModule || (posix.dirname(file) === 'lib/datetime' && spec === RELATIVE_HELPER[helperModule])
}

/** Read one call's arguments per callee. Returns { valueText, preset?, opts } or { keep: reason }. */
function readCall(sf, name, e) {
  const args = e.arguments
  const spread = args.some((a) => ts.isSpreadElement(a))
  const [v, p, o] = args
  if (name === 'formatPhtDateTime') {
    if (!p || !(ts.isStringLiteral(p) || ts.isNoSubstitutionTemplateLiteral(p)) || args.length > 3) return { keep: 'preset is not a literal' }
    const opts = {}
    if (o) {
      if (!ts.isObjectLiteralExpression(o)) return { keep: 'options are not a literal' }
      for (const prop of o.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return { keep: 'options are not a literal' }
        const x = prop.initializer
        if (prop.name.text === 'hour12' && (x.kind === ts.SyntaxKind.FalseKeyword || x.kind === ts.SyntaxKind.TrueKeyword)) opts.hour12 = x.kind === ts.SyntaxKind.TrueKeyword
        else if (prop.name.text === 'timeZone' && ts.isStringLiteral(x)) opts.timeZone = x.text
        else if (prop.name.text === 'fallback' && ts.isStringLiteral(x)) opts.fallback = x.text
        else return { keep: `option ${prop.name.text} is not a literal` }
      }
    }
    return spread ? { keep: 'arguments are not plain' } : { valueText: v.getText(sf), preset: p.text, opts }
  }
  if (spread) return { keep: 'arguments are not plain' }
  if (name === 'formatDatePHT') {
    return args.length === 1 ? { valueText: v.getText(sf), opts: {} } : { keep: 'unexpected argument count' }
  }
  if (name === 'formatTimestampDatePHT') {
    if (args.length < 1 || args.length > 2) return { keep: 'unexpected argument count' }
    const opts = {}
    if (p) {
      if (!ts.isObjectLiteralExpression(p)) return { keep: 'options are not a literal' }
      for (const prop of p.properties) {
        const x = ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'month' ? prop.initializer : null
        if (!x || !ts.isStringLiteral(x) || (x.text !== 'short' && x.text !== 'long')) return { keep: 'options are not a literal' }
        opts.month = x.text
      }
    }
    return { valueText: v.getText(sf), opts }
  }
  // formatPhtTimeIso
  if (args.length < 1 || args.length > 2) return { keep: 'unexpected argument count' }
  const opts = {}
  if (p) {
    if (p.kind !== ts.SyntaxKind.TrueKeyword && p.kind !== ts.SyntaxKind.FalseKeyword) return { keep: 'hour12 is not a literal' }
    opts.hour12 = p.kind === ts.SyntaxKind.TrueKeyword
  }
  return { valueText: v.getText(sf), opts }
}

/** `callees` (default = all four) limits which helper names are scanned. Each site:
 *  { id, callee, component, inputMode, valueText, preset?, opts, start, end }. */
export function jsxSites(file, text, { callees = Object.keys(CALLEES) } = {}) {
  const sites = []
  const kept = []
  for (const c of callees) if (!Object.prototype.hasOwnProperty.call(CALLEES, c)) throw new Error(`unknown callee "${c}" — one of ${Object.keys(CALLEES).join(', ')}`)
  const names = new Set(callees)
  if (!/\.[jt]sx$/.test(file) || ![...names].some((c) => text.includes(`${c}(`))) return { sites, kept }
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, jsxKind(file))
  const isPdf = sf.statements.some((s) => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === '@react-pdf/renderer')
  const at = (n) => { const p = sf.getLineAndCharacterOfPosition(n.getStart(sf)); return `${file}:${p.line + 1}:${p.character + 1}` }
  const visit = (n) => {
    if (ts.isJsxExpression(n) && n.expression && (ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent))) {
      let e = n.expression
      while (ts.isParenthesizedExpression(e)) e = e.expression
      // Name-based scan on purpose: an ALIASED helper import (`import { formatDatePHT as fmt }` → `{fmt(x)}`) is skipped here,
      // so it is neither converted nor seen by lint:datetime-join R7. Rare; the alias is the author's explicit opt-out.
      if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && names.has(e.expression.text)) {
        const id = at(n)
        const keep = (reason) => kept.push({ id, reason })
        const parent = n.parent
        const name = e.expression.text
        const call = readCall(sf, name, e)
        let others = nonTrivia(parent.children, n).length > 0
        let cur = parent
        let fragmentOrphan = false
        while (ts.isJsxFragment(cur)) {
          const up = enclosingJsx(cur)
          if (!up) { fragmentOrphan = true; break }
          others = others || nonTrivia(up.parent.children, up.holder).length > 0
          cur = up.parent
        }
        let tag = ''
        let clsText = ''
        let hasStyle = false
        let hasSpread = false
        let wrapper = null
        if (!fragmentOrphan && ts.isJsxElement(cur)) {
          tag = cur.openingElement.tagName.getText(sf)
          const attrs = cur.openingElement.attributes.properties
          wrapper = isIntrinsicTag(cur.openingElement.tagName) ? null : passThroughFor(sf, file, cur.openingElement.tagName)
          const classAttr = wrapper ? wrapper.classProp : 'className'
          const cls = classAttr ? attrs.find((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === classAttr) : undefined
          const own = cls && cls.initializer && ts.isStringLiteral(cls.initializer) ? cls.initializer.text : cls ? null : ''
          clsText = own === null ? null : [wrapper?.cls ?? '', own].join(' ').trim()
          hasStyle = attrs.some((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'style')
          hasSpread = attrs.some((a) => ts.isJsxSpreadAttribute(a))
        }
        const effTag = wrapper ? wrapper.tag : tag
        const effIntrinsic = fragmentOrphan || !ts.isJsxElement(cur) ? false : wrapper ? isIntrinsicTag(cur.openingElement.tagName, wrapper.tag) : isIntrinsicTag(cur.openingElement.tagName)
        if (!isPhtHelper(file, e.expression, name)) keep('callee is not the PHT helper')
        else if (isPdf) keep('React-PDF file')
        else if (fragmentOrphan) keep('fragment is not inside a JSX element')
        else if (!effIntrinsic) keep(`parent <${tag}> is a component`)
        else if (TEXT_ONLY.has(effTag)) keep(`text-only parent <${tag}>`)
        else if (effTag === 'time') keep('parent is already a <time> (no nested <time>)')
        else if (call.keep) keep(call.keep)
        else if (others && clsText === null) keep('dynamic className with sibling content')
        else if (others && hasSpread) keep('spread attributes with sibling content')
        else if (others && hasStyle) keep('inline style with sibling content')
        else if (others && hasLayoutClass(clsText)) keep('flex/grid parent with sibling content')
        else {
          const def = CALLEES[name]
          sites.push({ id, callee: name, component: def.component, inputMode: def.inputMode ?? 'value', valueText: call.valueText, ...(call.preset !== undefined ? { preset: call.preset } : {}), opts: call.opts, start: n.getStart(sf), end: n.getEnd() })
        }
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return { sites, kept }
}

/** Import hygiene after the call sites of ONE callee moved: its component imported exactly once; the callee dropped
 *  from its helper import (statement or just the specifier) once nothing else references it. */
function fixJsxImports(file, out, callee) {
  const { component } = CALLEES[callee]
  const sf = ts.createSourceFile(file, out, ts.ScriptTarget.Latest, true, jsxKind(file))
  const named = (d) => (d.importClause && d.importClause.namedBindings && ts.isNamedImports(d.importClause.namedBindings) ? d.importClause.namedBindings.elements : [])
  const imports = sf.statements.filter(ts.isImportDeclaration)
  const hasComponent = imports.some((d) => named(d).some((el) => el.name.text === component && !el.propertyName))
  const helperDecl = imports.find((d) => named(d).some((el) => el.name.text === callee && !el.propertyName))
  let refs = 0
  const count = (n) => {
    if (ts.isImportDeclaration(n)) return
    if (ts.isIdentifier(n) && n.text === callee) refs++
    ts.forEachChild(n, count)
  }
  count(sf)
  const edits = []
  let needLine = !hasComponent
  const componentLine = `import { ${component} } from '${CALLEES[callee].module}'`
  const line = helperDecl && helperDecl.getText(sf).endsWith(';') ? componentLine + ';' : componentLine // keep the file's semicolon style
  if (helperDecl && refs === 0) {
    const els = named(helperDecl)
    const only = els.length === 1 && !helperDecl.importClause.name
    if (only) {
      if (needLine) { edits.push({ start: helperDecl.getStart(sf), end: helperDecl.getEnd(), text: line }); needLine = false }
      else { const r = statementRemoval(helperDecl, sf, out); edits.push(r ?? { start: helperDecl.getStart(sf), end: helperDecl.getEnd(), text: '' }) }
    } else {
      const i = els.findIndex((el) => el.name.text === callee && !el.propertyName)
      if (i < els.length - 1) edits.push({ start: els[i].getStart(sf), end: els[i + 1].getStart(sf), text: '' })
      else edits.push({ start: els[i - 1].getEnd(), end: els[i].getEnd(), text: '' })
    }
  }
  // helperDecl always exists here: isPhtHelper only lets a site through when its callee is a NAMED import of the helper itself.
  if (needLine) edits.push({ start: helperDecl.getEnd(), end: helperDecl.getEnd(), text: `\n${line}` })
  return edits.length ? applyEdits(out, edits) : out
}

/** The element a site becomes. Props appear only when the source call carried them. */
export function elementFor(s) {
  if (s.callee === 'formatPhtDateTime') {
    const props = [`value={${s.valueText}}`, `preset="${s.preset}"`]
    if (s.opts.hour12 !== undefined) props.push(`hour12={${s.opts.hour12}}`)
    if (s.opts.timeZone !== undefined) props.push(`timeZone="${s.opts.timeZone}"`)
    if (s.opts.fallback !== undefined) props.push(`fallback=${jsxQuote(s.opts.fallback)}`)
    return `<PhtDateTime ${props.join(' ')} />`
  }
  const props = [`${s.inputMode}={${s.valueText}}`]
  if (s.opts.month !== undefined) props.push(`month="${s.opts.month}"`)
  if (s.opts.hour12 !== undefined) props.push(`hour12={${s.opts.hour12}}`)
  return `<${s.component} ${props.join(' ')} />`
}

export function rewriteJsx(file, text, sites) {
  if (!sites.length) return text
  let out = applyEdits(text, sites.map((s) => ({ start: s.start, end: s.end, text: elementFor(s) })))
  // reversed: each import line lands right after its helper import, so the table order reads top-down in the file
  for (const callee of Object.keys(CALLEES).reverse()) if (sites.some((s) => s.callee === callee)) out = fixJsxImports(file, out, callee)
  return out
}

// The --jsx-c* records default to PhtDateTime-only: a record without a top-level `callees` is the PR C / D shape.
const LEGACY_CALLEES = ['formatPhtDateTime']
export const JSX_MANIFEST_PATH = 'scripts/codemods/datetime-jsx.manifest.json'

// ── value identity ─────────────────────────────────────────────────────────────
// Two value expressions are "the same" when they parse to the same TREE — not when their text is equal after collapsing
// whitespace: that also collapses the inside of string / template / regex literals ('r["filed  at"]' vs 'r["filed at"]')
// and an ASI-sensitive newline. canon() parses '(' + text + ')', and prints a POSITION-STRIPPED copy of the inner
// expression with comments removed. (With positions kept, the printer keeps the source's line breaks between operands, so
// a reflowed 'a ?? b' would print differently.) The printer works from the AST, so literal / template / regex text is
// kept verbatim, and an ASI newline prints as a different tree. Text that does not parse as exactly one parenthesised
// expression comes back as itself (EXACT, conservative): it can only ever match an identical string.
const CANON_PRINTER = ts.createPrinter({ removeComments: true })
const CANON_FILE = ts.createSourceFile('canon.tsx', '', ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX)
const canonCache = new Map()
export function canon(valueText) {
  const hit = canonCache.get(valueText)
  if (hit !== undefined) return hit
  const sf = ts.createSourceFile('canon.tsx', `(${valueText})`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const stmt = sf.statements[0]
  let out = 'EXACT:' + valueText
  if (!sf.parseDiagnostics.length && sf.statements.length === 1 && ts.isExpressionStatement(stmt) && ts.isParenthesizedExpression(stmt.expression)) {
    const strip = (ctx) => function visit(n) {
      const c = ts.visitEachChild(n, visit, ctx)
      return ts.setTextRange(c === n ? ts.factory.cloneNode(n) : c, { pos: -1, end: -1 })
    }
    const inner = ts.transform(stmt.expression.expression, [strip]).transformed[0]
    out = CANON_PRINTER.printNode(ts.EmitHint.Expression, inner, CANON_FILE)
  }
  canonCache.set(valueText, out)
  return out
}

// Canonical identity of one <PhtDateTime> / <PhtDate> / <PhtTime> usage: component, input prop, value expression (canon),
// preset and EVERY option (absent = null). A record site without component / inputMode is a PR C / D record = PhtDateTime / value.
// `title` is part of it: the codemod never writes one, so a manifest site's title is always null.
const phtKey = ({ component = 'PhtDateTime', inputMode = 'value', valueText, preset, opts, title }) =>
  JSON.stringify([component, inputMode, canon(valueText), preset ?? null, opts?.hour12 ?? null, opts?.timeZone ?? null, opts?.fallback ?? null, opts?.month ?? null, title ?? null])

/** The three elements the codemod writes: the module each must be a NAMED import from, the props they take and which of
 *  those carries the value. */
const ELEMENTS = {
  PhtDateTime: { module: '@/components/datetime/PhtDateTime', inputs: ['value'], props: ['value', 'preset', 'hour12', 'timeZone', 'fallback', 'title', 'className'] },
  PhtDate: { module: '@/components/datetime/PhtDate', inputs: ['ymd', 'instant'], props: ['ymd', 'instant', 'month', 'title', 'className'] },
  PhtTime: { module: '@/components/datetime/PhtTime', inputs: ['value'], props: ['value', 'hour12', 'title', 'className'] },
}
/** The JSX tag IDENTIFIER → its component, by the nearest lexical binding: a NAMED, non-type import of that component from
 *  its module (an alias of it counts under its real name). A local PhtDate, a parameter or another module's is not one. */
function elementComponent(tagName) {
  if (!ts.isIdentifier(tagName)) return null
  const b = findBinding(tagName)
  if (b.kind !== 'import') return null
  const clause = b.decl.importClause
  const named = clause?.namedBindings
  if (!named || !ts.isNamedImports(named) || clause.isTypeOnly) return null
  const el = named.elements.find((x) => x.name.text === tagName.text)
  if (!el || el.isTypeOnly) return null
  const comp = (el.propertyName ?? el.name).text
  return Object.prototype.hasOwnProperty.call(ELEMENTS, comp) && b.decl.moduleSpecifier.text === ELEMENTS[comp].module ? comp : null
}

/** Every <PhtDateTime> / <PhtDate> / <PhtTime> element in a file, with its props read back off the syntax tree:
 *  { component, inputMode, valueText, preset, opts: { hour12, timeZone, fallback, month }, title, className, at, unsupported }.
 *  `title` = null (absent) | true (bare `title` or {true}) | the string literal. A prop that is not a plain literal /
 *  expression of the shape the codemod writes becomes `unsupported`, so the element can never match a site. */
export function phtElements(file, text) {
  const out = []
  if (!/\bPht(?:DateTime|Date|Time)\b/.test(text)) return out
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, jsxKind(file))
  // null = not a plain string literal (`"x"`, `{'x'}` or `{\`x\`}`)
  const lit = (init) => {
    if (init && ts.isStringLiteral(init)) return init.text
    if (init && ts.isJsxExpression(init) && init.expression && (ts.isStringLiteral(init.expression) || ts.isNoSubstitutionTemplateLiteral(init.expression))) return init.expression.text
    return null
  }
  const visit = (n) => {
    const component = (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) ? elementComponent(n.tagName) : null
    if (component) {
      const def = ELEMENTS[component]
      // `unsupported` is STICKY: the first reason is kept and no later attribute can clear it. An element that carries
      // a spread, an unknown or duplicated prop, or a non-literal preset/option can render something the manifest
      // never described, so it never claims a site.
      const el = { component, inputMode: def.inputs.length === 1 ? def.inputs[0] : null, valueText: '<missing>', preset: component === 'PhtDateTime' ? '<missing>' : undefined, opts: {}, title: null, className: null, at: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, unsupported: null }
      const bad = (why) => { if (!el.unsupported) el.unsupported = why }
      const seen = new Set()
      let inputs = 0
      for (const a of n.attributes.properties) {
        if (!ts.isJsxAttribute(a)) { bad('spread attribute'); continue }
        const name = a.name.getText(sf)
        const init = a.initializer
        if (seen.has(name)) bad(`duplicate ${name}`)
        seen.add(name)
        if (!def.props.includes(name)) { bad(`unknown prop ${name}`); continue }
        if (def.inputs.includes(name)) {
          if (++inputs > 1) bad('two input props')
          el.inputMode = name
          if (init && ts.isJsxExpression(init) && init.expression) el.valueText = init.expression.getText(sf)
          else bad(`${name} is not an expression`)
        } else if (name === 'preset') {
          const p = lit(init)
          if (p === null) bad('non-literal preset')
          else el.preset = p
        } else if (name === 'hour12') {
          const x = init && ts.isJsxExpression(init) ? init.expression : null
          if (x && (x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword)) el.opts.hour12 = x.kind === ts.SyntaxKind.TrueKeyword
          else bad('non-literal hour12')
        } else if (name === 'timeZone' || name === 'fallback') {
          const v = lit(init)
          if (v === null) bad(`non-literal ${name}`)
          else el.opts[name] = v
        } else if (name === 'month') {
          const v = lit(init)
          if (v === 'short' || v === 'long') el.opts.month = v
          else bad('non-literal month')
        } else if (name === 'title') {
          const x = init && ts.isJsxExpression(init) ? init.expression : null
          const v = lit(init)
          if (!init || (x && x.kind === ts.SyntaxKind.TrueKeyword)) el.title = true
          else if (v !== null) el.title = v
          else bad('non-literal title')
        } else if (name === 'className') {
          el.className = lit(init) ?? (init && ts.isJsxExpression(init) && init.expression ? init.expression.getText(sf) : null)
        }
      }
      if (!inputs) bad(`missing ${def.inputs.join(' / ')}`)
      out.push(el)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

/** Match a file's manifest sites ONE-TO-ONE against its Pht* elements, as a multiset on phtKey (component, input, value,
 *  preset, hour12, timeZone, fallback, month, title). `missing` = manifest site ids with no element left to claim;
 *  `unmatched` = elements no site claimed (reported by the CLI only when something is missing). */
export function matchJsxSites(sites, elements) {
  const pool = new Map()
  for (const e of elements) { if (e.unsupported) continue; const k = phtKey(e); (pool.get(k) ?? pool.set(k, []).get(k)).push(e) }
  const missing = []
  for (const s of sites) {
    const bucket = pool.get(phtKey(s))
    if (bucket && bucket.length) bucket.pop()
    else missing.push(s.id)
  }
  const unmatched = [...elements.filter((e) => e.unsupported), ...[...pool.values()].flat()]
  return { missing, unmatched }
}
/** One-line human form of an element (for the --jsx-c-verify "matches no manifest site" lines). */
const describeElement = (e) => {
  const props = [e.inputMode ? `${e.inputMode}={${canon(e.valueText)}}` : null, e.preset !== undefined ? `preset="${e.preset}"` : null, Object.keys(e.opts).length ? JSON.stringify(e.opts) : null, e.title !== null ? `title=${JSON.stringify(e.title)}` : null].filter(Boolean)
  return `<${e.component} ${props.join(' ')}>`.replace(/\s+/g, ' ')
}
const jsxFileOf = (id) => id.slice(0, id.lastIndexOf(':', id.lastIndexOf(':') - 1))
function jsxTracked() {
  return execSync('git ls-files app components lib hooks', { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n').filter((f) => /\.[jt]sx$/.test(f))
}
function readJsxManifest(manifestPath = JSX_MANIFEST_PATH) {
  return JSON.parse(readFileSync(manifestPath, 'utf8'))
}
/** --manifest=<path> picks which frozen record a JSX batch reads/writes; no flag = the PR C record. */
export function parseManifestFlag(argv) {
  const a = argv.find((x) => x.startsWith('--manifest='))
  if (!a) return JSX_MANIFEST_PATH
  const p = a.slice('--manifest='.length)
  if (!p) throw new Error('--manifest= is empty')
  return p
}
/** The --jsx-c-verify check as a function: every site of a frozen manifest must still be a <PhtDateTime> in its file
 *  (value, preset and every option, one-to-one). `found` = human lines for elements that claim no site, only for files
 *  that have something missing. Used by the CLI and by scripts/__tests__/datetime-jsx-manifests.test.ts. */
export function verifyJsxManifest(manifest, readText) {
  const byFile = new Map()
  for (const s of manifest.sites) (byFile.get(jsxFileOf(s.id)) ?? byFile.set(jsxFileOf(s.id), []).get(jsxFileOf(s.id))).push(s)
  const missing = []
  const found = []
  for (const [file, entries] of byFile) {
    const r = matchJsxSites(entries, phtElements(file, readText(file)))
    missing.push(...r.missing)
    if (r.missing.length) for (const e of r.unmatched) found.push(`  ${file}:${e.at} has ${describeElement(e)}${e.unsupported ? ` (unsupported: ${e.unsupported})` : ''} that matches no manifest site`)
  }
  return { total: manifest.sites.length, missing, found }
}
/** Collect every formatPhtDateTime(…) JSX child. Writes the TRACKED manifest only when write is true; otherwise a scratch
 *  copy under scratchDir, so a re-run after the migration cannot replace the frozen record with 0 sites. */
export function writeJsxManifest({ files, readText, base, write = false, trackedPath = JSX_MANIFEST_PATH, scratchDir = tmpdir(), callees = LEGACY_CALLEES }) {
  const sites = []
  const kept = []
  for (const f of files) {
    const r = jsxSites(f, readText(f), { callees })
    for (const s of r.sites) sites.push({ id: s.id, component: s.component, inputMode: s.inputMode, valueText: s.valueText, preset: s.preset, opts: s.opts })
    kept.push(...r.kept)
  }
  const path = write ? trackedPath : join(scratchDir, 'datetime-jsx.manifest.scratch.json')
  writeFileSync(path, JSON.stringify({ base, count: sites.length, callees, sites, kept }, null, 1) + '\n')
  const byReason = {}
  for (const k of kept) byReason[k.reason] = (byReason[k.reason] ?? 0) + 1
  return { path, tracked: write, sites, kept, byReason }
}
/** --callees=a,b picks which helpers a NEW record scans; no flag = the PR C shape (formatPhtDateTime only). */
export function parseCalleesFlag(argv) {
  const a = argv.find((x) => x.startsWith('--callees='))
  if (!a) return LEGACY_CALLEES
  const names = a.slice('--callees='.length).split(',').map((s) => s.trim())
  if (names.length === 1 && names[0] === '') throw new Error('--callees= is empty')
  for (const n of names) if (!Object.prototype.hasOwnProperty.call(CALLEES, n)) throw new Error(`unknown callee "${n}" — one of ${Object.keys(CALLEES).join(', ')}`)
  return [...new Set(names)]
}
/** The --jsx-c pre-write drift compare: the manifest against a fresh scan of the same unmodified file, so the value text is
 *  compared EXACTLY (nothing to normalise; exact is strictly safer than canon). A PR C / D record site has no component /
 *  inputMode = PhtDateTime / value. */
const siteIdentity = (s) => JSON.stringify([s.id, s.component ?? 'PhtDateTime', s.inputMode ?? 'value', s.valueText, s.preset ?? null, s.opts])
export const sameJson = (a, b) => siteIdentity(a) === siteIdentity(b)

// ── CLI ──────────────────────────────────────────────────────────────────────
function tracked() {
  return scanSetFrom(execSync('git ls-files app components lib hooks', { encoding: 'utf8', maxBuffer: 1 << 26 }))
}
function readManifest() {
  return JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
}
function main(argv) {
  const mode = argv[0]
  if (mode === '--manifest') {
    const entries = []
    const errors = []
    for (const f of tracked()) {
      const r = manifestEntries(f, readFileSync(f, 'utf8'))
      entries.push(...r.entries)
      errors.push(...r.errors)
    }
    if (errors.length) {
      console.error(`✗ ${errors.length} site(s) cannot be mapped — fix or opt out each, then re-run:`)
      for (const e of errors) console.error(`  ${e}`)
      process.exit(1)
    }
    const base = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim()
    writeFileSync(MANIFEST_PATH, JSON.stringify({ base, count: entries.length, entries }, null, 1) + '\n')
    const byPreset = {}
    for (const e of entries) byPreset[e.preset] = (byPreset[e.preset] ?? 0) + 1
    console.log(`wrote ${MANIFEST_PATH}: ${entries.length} site(s) in ${new Set(entries.map((e) => e.file)).size} file(s)`, byPreset)
  } else if (mode === '--apply' || mode === '--status') {
    const prefixes = argv.slice(1)
    if (mode === '--apply' && !prefixes.length) { console.error('--apply needs at least one path prefix (e.g. lib/)'); process.exit(2) }
    const byFile = new Map()
    for (const e of readManifest().entries) (byFile.get(e.file) ?? byFile.set(e.file, []).get(e.file)).push(e)
    let files = 0, sites = 0, pending = 0
    for (const [file, entries] of byFile) {
      if (prefixes.length && !prefixes.some((p) => file.startsWith(p))) continue
      const text = readFileSync(file, 'utf8')
      if (mode === '--status') {
        const live = scanSource(file, text).findings.length
        if (live) { pending += live; console.log(`pending ${live}/${entries.length}  ${file}`) }
        continue
      }
      const r = applyToSource(file, text, entries)
      if (!r.already) { writeFileSync(file, r.text); files++; sites += r.changed }
    }
    console.log(mode === '--apply' ? `rewrote ${sites} site(s) in ${files} file(s)` : `${pending} manifest site(s) still pending`)
  } else if (mode === '--merge-b') {
    let n = 0
    for (const f of tracked()) {
      const t = readFileSync(f, 'utf8')
      if (!t.includes('formatPhtDateTime')) continue
      const r = mergeBSource(f, t)
      if (!r.changed) continue
      writeFileSync(f, r.text)
      n += r.changed
    }
    console.log(`renamed ${n} preset literal(s)`)
  } else if (mode === '--jsx-c-manifest') {
    const manifestPath = parseManifestFlag(argv)
    let callees
    try { callees = parseCalleesFlag(argv) } catch (e) { console.error(e.message); process.exit(2) }
    const r = writeJsxManifest({ files: jsxTracked(), readText: (f) => readFileSync(f, 'utf8'), base: execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim(), write: argv.includes('--write'), trackedPath: manifestPath, callees })
    console.log(`wrote ${r.path}: ${r.sites.length} site(s) to rewrite in ${new Set(r.sites.map((s) => jsxFileOf(s.id))).size} file(s); ${r.kept.length} kept (${r.sites.length + r.kept.length} candidates)`, r.byReason)
    if (!r.tracked) console.log(`(scratch copy — the tracked ${manifestPath} was NOT touched; pass --write to replace it)`)
  } else if (mode === '--jsx-c' || mode === '--jsx-c-verify') {
    const m = readJsxManifest(parseManifestFlag(argv))
    const keptIds = new Set(m.kept.map((k) => k.id))
    const callees = m.callees ?? LEGACY_CALLEES // a record scans only what it lists, so re-running the PR C / D batch never sees PhtDate sites as drift
    const byFile = new Map()
    for (const s of m.sites) (byFile.get(jsxFileOf(s.id)) ?? byFile.set(jsxFileOf(s.id), []).get(jsxFileOf(s.id))).push(s)
    if (mode === '--jsx-c-verify') {
      const { missing, found } = verifyJsxManifest(m, (f) => readFileSync(f, 'utf8'))
      console.log(`${m.sites.length - missing.length}/${m.sites.length} manifest site(s) present as <PhtDateTime>/<PhtDate>/<PhtTime> (component, value, preset and every option, one-to-one); ${missing.length} missing`)
      for (const id of missing) console.error(`  missing ${id}`)
      for (const l of found) console.error(l)
      if (missing.length) process.exit(1)
    } else {
      let files = 0, changed = 0
      for (const [file, entries] of byFile) {
        const text = readFileSync(file, 'utf8')
        const live = jsxSites(file, text, { callees }).sites.filter((s) => !keptIds.has(s.id))
        if (live.length === 0) {
          if (!matchJsxSites(entries, phtElements(file, text)).missing.length) continue
          console.error(`${file}: drift — no live sites and the manifest's sites are not all present; regenerate`); process.exit(1)
        }
        if (live.length !== entries.length || !live.every((s, i) => sameJson(s, entries[i]))) {
          console.error(`${file}: drift — the file's sites no longer match the manifest; regenerate`); process.exit(1)
        }
        writeFileSync(file, rewriteJsx(file, text, live)); files++; changed += live.length
      }
      console.log(`rewrote ${changed} site(s) in ${files} file(s)`)
    }
  } else {
    console.error('usage: datetime-presets.mjs --manifest | --apply <prefix...> | --status [prefix...] | --merge-b | --jsx-c-manifest [--manifest=<path>] [--callees=a,b] [--write] | --jsx-c [--manifest=<path>] | --jsx-c-verify [--manifest=<path>]')
    process.exit(2)
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
