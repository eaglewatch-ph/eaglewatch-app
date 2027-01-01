#!/usr/bin/env node
// Static guard: a login's client may name only the OPEN columns of `profiles`, `mcdo_stores`, `detachments` and `clients`.
//
// Contact columns are read by the server behind the screen's gate; a login's client gets permission denied (42501).
// Such a read typechecks, and where `.error` is not looked at it fails silently. A column grant counts for every place
// a column is named, so this guard reads select texts, `*`, an empty `.select()`, embeds in any other table's select,
// dotted filters on an embed, filters and ordering, and the `.select()` after a write.
//
// WHICH CLIENT. The service-role client is recognised when it is built in the same function or file
// (createAdminClient(), also through a cast or a small local helper). Where the client is a parameter or otherwise
// unknown, a read that names more than the open columns needs, on the line directly above it:
//   // pii-read: service-role — <which gate>
// If any branch can be a login's client the read is refused, marker or not. A marker on a read that needs none is
// refused too. A read on a client recognised as service-role is accepted whatever it names, runtime text included.
//
// WHAT CANNOT BE READ. A filter built at runtime, or a table name kept as data, is refused because the guard cannot see
// what it names. Where a person has checked that only open columns can be meant, a second marker says so, directly above:
//   // pii-read: open-columns — <why>
// It is refused when the guard does see a closed column (a login's client cannot read it; any other client takes the
// service-role marker), and when there is nothing unreadable to vouch for.
//
// ADDING A COLUMN. A column that is not in OPEN below is refused, new ones included, until someone decides: list it here
// only when the migration that adds it also grants it to logins.
//
// NOT SEEN: `.rpc()` and view bodies (they are not reads of these tables from app code); whether the callers of a marked
// function really pass the service-role client (look at every caller before writing a marker).
//
// TypeScript AST (`typescript` package), so it needs `npm ci`: checks.yml, never static-guards.yml.
// Usage: node scripts/check-private-column-reads.mjs

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const TABLES = {
  profiles: {
    open: [
      'id', 'full_name', 'first_name', 'middle_name', 'last_name', 'suffix', 'roles', 'status',
      'admin_classifications', 'manager_classifications', 'profile_form_submitted_at', 'last_accessibility_at',
    ],
    // Foreign-key column names that point here: PostgREST also embeds by them (`issuer:issued_by(…)`).
    fkColumns: [
      'accounting_informed_by', 'actor_id', 'applied_by', 'appraiser_id', 'approved_by', 'assigned_by', 'assigned_to',
      'audited_by_user_id', 'auto_pair_checked_by', 'awarded_by', 'called_by', 'confirmed_by', 'created_by', 'dated_by',
      'deleted_by', 'dismissed_by', 'edited_by', 'encoded_by', 'imported_by', 'interviewer_id', 'invited_by', 'issued_by',
      'marked_by', 'noted_by', 'operator_user_id', 'paired_by', 'prepared_by', 'proof_uploaded_by', 'recipient_id',
      'registry_edited_by', 'registry_entered_by', 'requested_by', 'resolved_by', 'reverted_by', 'reviewed_by',
      'saved_by', 'shared_by', 'skipped_by', 'supervised_by', 'triggered_by', 'updated_by',
    ],
  },
  mcdo_stores: {
    open: [
      'id', 'store_code', 'store_name', 'region', 'pc', 'om_name', 'oc_name', 'rgm_name', 'source_quarter',
      'last_imported_at', 'manually_edited', 'edited_by', 'edited_at', 'detachment_id', 'created_at', 'updated_at',
      'agency', 'closed_at',
    ],
    fkColumns: ['mcdo_store_id'],
  },
  detachments: {
    open: [
      'id', 'name', 'status', 'area', 'city', 'client_id', 'batch_id', 'ds_count', 'ns_count', 'out_count',
      'augment_count', 'reliever_ratio', 'auth_ds_mon', 'auth_ds_tue', 'auth_ds_wed', 'auth_ds_thu', 'auth_ds_fri',
      'auth_ds_sat', 'auth_ds_sun', 'auth_ns_mon', 'auth_ns_tue', 'auth_ns_wed', 'auth_ns_thu', 'auth_ns_fri',
      'auth_ns_sat', 'auth_ns_sun', 'red_ds_mon', 'red_ds_tue', 'red_ds_wed', 'red_ds_thu', 'red_ds_fri', 'red_ds_sat',
      'red_ds_sun', 'red_ns_mon', 'red_ns_tue', 'red_ns_wed', 'red_ns_thu', 'red_ns_fri', 'red_ns_sat', 'red_ns_sun',
      'height_req', 'education_req', 'uniform_type', 'iot_required', 'additional_req', 'ojt_days',
      'final_interview_done', 'remarks', 'created_at', 'detachment_id', 'address_1', 'address_2', 'photo_url',
      'shift_cutoff_time', 'start_date', 'end_date', 'map_embed_url', 'store_type', 'store_group', 'store_code',
      'has_parking', 'has_cctv', 'has_alarm', 'sa_name_raw', 'duty_time_ds', 'duty_time_ns', 'duty_hrs_override',
      'duty_ds_start', 'duty_ds_end', 'duty_ns_start', 'duty_ns_end', 'allows_consecutive_do', 'timekeeping_mode',
      'md_bdo_pattern', 'dar_submit_deadline_minutes', 'relief_travel_buffer_minutes', 'dc_day_off', 'adc_day_off',
      'supervisor_day_off', 'is_dar_enabled', 'dar_enabled_at', 'dar_enabled_by_user_id', 'is_arrival_soundoff_enabled',
      'arrival_grace_minutes', 'arrival_reminder_minutes', 'arrival_escalation_tier1_minutes',
      'arrival_escalation_tier2_minutes', 'latitude', 'longitude', 'geocode_precision', 'geocode_source', 'geocoded_at',
      'geocode_stale', 'geocode_query', 'drift_reconciled_at', 'drift_reconciled_by', 'ddo_shift_hours',
      'ddo_email_paused', 'ddo_auto_email_enabled', 'ddo_email_day', 'promotion_order_date', 'min_years_experience',
      'dtr_filing_start_date', 'dtr_filing_start_source', 'dar_owns_hours_from', 'parent_detachment_id',
      'is_main_office', 'ppe_exposed', 'ojt_allowance', 'lady_guard_required', 'lg_height_req', 'final_interview_by',
    ],
    fkColumns: [
      'admin_assigned_detachment_id', 'borrowed_to_detachment_id', 'detachment_a_id', 'detachment_b_id',
      'detachment_id', 'main_id', 'other_detachment_id', 'parent_detachment_id', 'prior_detachment_id',
      'related_detachment_id', 'source_detachment_id', 'store_id', 'sub_id',
    ],
  },
  clients: {
    open: [
      'id', 'name', 'created_at', 'is_dmc_enabled', 'signature_mode', 'logo_url', 'logo_public', 'partner_since',
      'sectors', 'ddo_email_paused', 'ddo_auto_email_enabled', 'ddo_email_day', 'gapless_store_groups', 'client_number',
      'client_group_id', 'uirs_required', 'uirs_required_since',
    ],
    fkColumns: [
      'client_id', 'mcdo_client_id',
    ],
  },
}

const ROOT_DIRS = ['app', 'components', 'hooks', 'lib', 'types']
const ROOT_FILE = /^(middleware|instrumentation[\w-]*|sentry\.[\w.-]+\.config)\.(ts|tsx|js|mjs)$/
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs)$/
const NOT_APP_CODE = /\.(test|spec)\.\w+$|\.d\.ts$/
const SKIP_DIRS = new Set(['node_modules', '.next', '__tests__', 'dist', 'build'])

/** Stands for a part of a string that is only known at runtime. */
const HOLE = '\u0000'
const MARKER = /^\s*\/\/\s*pii-read:\s*(service-role|open-columns)\b(.*)$/

const COLUMN_FIRST = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'likeAllOf', 'likeAnyOf', 'ilikeAllOf', 'ilikeAnyOf',
  'regexMatch', 'regexIMatch', 'is', 'isDistinct', 'in', 'notIn', 'contains', 'containedBy', 'rangeGt', 'rangeGte', 'rangeLt',
  'rangeLte', 'rangeAdjacent', 'overlaps', 'textSearch', 'not', 'filter', 'order',
])
const LOGIC_OPERATORS = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'match', 'imatch', 'is', 'isdistinct', 'in', 'cs', 'cd', 'sl', 'sr',
  'nxl', 'nxr', 'adj', 'ov', 'fts', 'plfts', 'phfts', 'wfts', 'not',
])

const ALL_TABLES = Object.keys(TABLES).join(' / ')
const isTable = (name) => Object.hasOwn(TABLES, name)
const targetTable = (name) => (isTable(name) ? name : Object.keys(TABLES).find((t) => TABLES[t].fkColumns.includes(name)) ?? null)

// ---------------------------------------------------------------------------
// Select texts and filter texts
// ---------------------------------------------------------------------------

/** Split on commas that are outside parentheses and double quotes. */
function splitTopLevel(text) {
  const parts = []
  let depth = 0
  let quoted = false
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (c === '"') quoted = !quoted
    else if (quoted) continue
    else if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts.map((p) => p.trim()).filter(Boolean)
}

const EMBED = /^(?:\.\.\.)?\s*(?:([\w\u0000]+)\s*:\s*)?([\w\u0000]+)\s*(?:!\s*[\w\u0000]+\s*)*\(([\s\S]*)\)$/

/** @returns {Array<{column:string}|{alias:string|undefined,name:string,items:Array}>} a column that is not a plain name comes back as HOLE */
function parseSelect(text) {
  return splitTopLevel(text).map((part) => {
    const plain = part.replace(/(?:::\w+)?\.(?:sum|avg|count|max|min)\(\)(?:::\w+)?$/, '')
    const embed = EMBED.exec(plain)
    if (embed) return { alias: embed[1], name: embed[2], items: parseSelect(embed[3]) }
    const column = plain
      .replace(/::.*$/, '')
      .replace(/^[\w\u0000]+\s*:\s*/, '')
      .replace(/->.*$/, '')
      .trim()
    return { column: column === '*' || /^\w+$/.test(column) ? column : HOLE }
  })
}

/** Column paths named by an `.or()` text; `hole` = a clause whose column is only known at runtime. */
function logicColumns(text) {
  const columns = []
  let hole = false
  for (const item of splitTopLevel(text)) {
    const group = /^(?:not\.)?(?:and|or)\s*\(([\s\S]*)\)$/.exec(item)
    if (group) {
      const inner = logicColumns(group[1])
      columns.push(...inner.columns)
      hole ||= inner.hole
      continue
    }
    const segments = item.split('.')
    const at = segments.findIndex((s, i) => i > 0 && LOGIC_OPERATORS.has(s.trim().replace(/\(.*$/, '')))
    const column = at < 0 ? HOLE : segments.slice(0, at).join('.').trim()
    if (column.includes(HOLE)) hole = true
    else columns.push(column)
  }
  return { columns, hole }
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

function unwrap(node) {
  let n = node
  while (
    n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n) ||
      ts.isTypeAssertionExpression(n) || ts.isAwaitExpression(n))
  ) n = n.expression
  return n
}

const isWrapper = (n) =>
  ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n)
const isNothing = (n) => n.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(n) && n.text === 'undefined')
const ASSIGNS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken])
const EITHER = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken])

function returnsOf(fn) {
  if (!fn.body) return []
  if (!ts.isBlock(fn.body)) return [fn.body]
  const out = []
  const visit = (n) => {
    if (ts.isFunctionLike(n)) return
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression)
    ts.forEachChild(n, visit)
  }
  ts.forEachChild(fn.body, visit)
  return out
}

/** All string parts of a cartesian product; past 64 variants the text counts as unknown. */
const product = (lists) =>
  lists.reduce((acc, list) => (acc.length * list.length > 64 ? [HOLE] : acc.flatMap((a) => list.map((b) => a + b))), [''])

// ---------------------------------------------------------------------------
// The program: names, imports, strings, clients
// ---------------------------------------------------------------------------

/** A file is parsed, and its names bound, only when something looks at it. */
function sourceFile(rel, text) {
  const name = `/r/${rel}`
  let sf = null
  let checker = null
  const file = {
    rel,
    text,
    get sf() {
      const kind = /\.[jt]sx$/.test(rel) ? ts.ScriptKind.TSX : /\.(js|mjs)$/.test(rel) ? ts.ScriptKind.JS : ts.ScriptKind.TS
      return (sf ??= ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, kind))
    },
    // Names only (one file, no lib, no module resolution): imports are followed by hand below.
    get checker() {
      if (checker) return checker
      const host = {
        getSourceFile: (n) => (n === name ? file.sf : undefined),
        getDefaultLibFileName: () => 'lib.d.ts',
        writeFile: () => {},
        getCurrentDirectory: () => '/r',
        getCanonicalFileName: (f) => f,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => '\n',
        fileExists: (n) => n === name,
        readFile: () => undefined,
      }
      const options = { noLib: true, noResolve: true, allowJs: true, jsx: ts.JsxEmit.Preserve }
      return (checker = ts.createProgram([name], options, host).getTypeChecker())
    },
  }
  return file
}

function load(sources) {
  const files = new Map(Object.entries(sources).map(([rel, text]) => [`/r/${rel}`, sourceFile(rel, text)]))
  return { files, refs: new Map(), used: new Set() }
}

const fileOf = (ctx, node) => ctx.files.get(node.getSourceFile().fileName)

function symbolAt(ctx, id) {
  const { checker } = fileOf(ctx, id)
  const p = id.parent
  if (p && ts.isShorthandPropertyAssignment(p) && p.name === id) return checker.getShorthandAssignmentValueSymbol(p)
  return checker.getSymbolAtLocation(id)
}

/** Every other use of the name declared at `decl`, in its file. */
function referencesTo(ctx, decl) {
  const sf = decl.getSourceFile()
  let byDecl = ctx.refs.get(sf.fileName)
  if (!byDecl) {
    byDecl = new Map()
    const visit = (n) => {
      if (ts.isIdentifier(n)) {
        const symbol = symbolAt(ctx, n)
        const d = symbol?.valueDeclaration ?? symbol?.declarations?.[0]
        if (d && d.name !== n) {
          if (!byDecl.has(d)) byDecl.set(d, [])
          byDecl.get(d).push(n)
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
    ctx.refs.set(sf.fileName, byDecl)
  }
  return byDecl.get(decl) ?? []
}

function modulePath(ctx, fromRel, specifier) {
  let base = null
  if (specifier.startsWith('@/')) base = specifier.slice(2)
  else if (specifier.startsWith('.')) base = path.posix.join(path.posix.dirname(fromRel), specifier)
  if (base === null) return null
  for (const c of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.tsx`]) {
    const file = ctx.files.get(`/r/${c}`)
    if (file) return file
  }
  return null
}

function exported(ctx, file, name, seen = new Set()) {
  if (seen.has(file.rel)) return null
  seen.add(file.rel)
  const follow = (specifier, inner) => {
    const target = modulePath(ctx, file.rel, specifier.text)
    return target ? exported(ctx, target, inner, seen) : null
  }
  for (const st of file.sf.statements) {
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name) return d
    } else if (ts.isFunctionDeclaration(st) && st.name?.text === name) return st
    else if (ts.isExportDeclaration(st)) {
      if (!st.exportClause) {
        const found = st.moduleSpecifier && follow(st.moduleSpecifier, name)
        if (found) return found
      } else if (ts.isNamedExports(st.exportClause)) {
        const spec = st.exportClause.elements.find((e) => e.name.text === name)
        if (!spec) continue
        const local = (spec.propertyName ?? spec.name).text
        return st.moduleSpecifier ? follow(st.moduleSpecifier, local) : exported(ctx, file, local, new Set())
      }
    }
  }
  return null
}

/** `const { x } = await import('…')` → the specifier. */
function dynamicImportOf(element) {
  const init = element.parent?.parent && ts.isVariableDeclaration(element.parent.parent) ? element.parent.parent.initializer : null
  const call = init && unwrap(init)
  return call && ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(call.arguments[0])
    ? call.arguments[0]
    : null
}

/** What a name stands for, through imports: `{ decl }`, plus `module` / `name` when it came from an import. */
function lookup(ctx, id) {
  const symbol = symbolAt(ctx, id)
  const decl = symbol?.valueDeclaration ?? symbol?.declarations?.[0]
  if (!decl) return { decl: null, name: id.text }
  let specifier = null
  let name = null
  if (ts.isImportSpecifier(decl)) {
    specifier = decl.parent.parent.parent.moduleSpecifier
    name = (decl.propertyName ?? decl.name).text
  } else if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
    specifier = dynamicImportOf(decl)
    name = (decl.propertyName ?? decl.name).getText()
  }
  if (!specifier) return { decl, name: id.text }
  const target = modulePath(ctx, fileOf(ctx, decl).rel, specifier.text)
  return { decl: target ? exported(ctx, target, name) : null, module: specifier.text, name }
}

/** The function a callee stands for: a declaration, or a `const f = () => …`. */
function functionNamed(ctx, callee) {
  const id = unwrap(callee)
  if (!ts.isIdentifier(id)) return null
  const { decl } = lookup(ctx, id)
  if (!decl) return null
  if (ts.isFunctionDeclaration(decl)) return decl
  const init = ts.isVariableDeclaration(decl) && decl.initializer && unwrap(decl.initializer)
  return init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : null
}

/** Everything assigned to a declared name: its initializer and later `=`. */
function assigned(ctx, decl) {
  const out = decl.initializer ? [decl.initializer] : []
  for (const ref of referencesTo(ctx, decl)) {
    const p = ref.parent
    if (ts.isBinaryExpression(p) && p.left === ref && ASSIGNS.has(p.operatorToken.kind)) out.push(p.right)
  }
  return out.filter((e) => !isNothing(unwrap(e)))
}

/** Filled or changed after it is declared: its literal no longer says what it holds. */
const changed = (ctx, decl) =>
  referencesTo(ctx, decl).some((ref) => {
    const p = ref.parent
    if (ts.isBinaryExpression(p)) return p.left === ref && p.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken
    if (!(ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) || p.expression !== ref) return false
    if (ts.isPropertyAccessExpression(p) && ts.isCallExpression(p.parent) && /^(push|unshift|splice)$/.test(p.name.text)) return true
    return ts.isBinaryExpression(p.parent) && p.parent.left === p && ASSIGNS.has(p.parent.operatorToken.kind)
  })

/** The object literal or array behind a constant name, if that is what it is. A name assigned again has no one literal behind it. */
function literalBehind(ctx, node) {
  let n = unwrap(node)
  if (ts.isIdentifier(n)) {
    const { decl } = lookup(ctx, n)
    if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer || changed(ctx, decl)) return null
    if (assigned(ctx, decl).length > 1) return null
    n = unwrap(decl.initializer)
    if (ts.isCallExpression(n) && n.expression.getText() === 'Object.freeze') n = unwrap(n.arguments[0])
  }
  return ts.isObjectLiteralExpression(n) || ts.isArrayLiteralExpression(n) ? n : null
}

/** The property an object literal ends up with under `name`: the last one written; null when a later spread or computed key can replace it. */
function propertyOf(object, name) {
  const text = (p) => (p.name && ts.isStringLiteralLike(p.name) ? p.name.text : p.name?.getText())
  for (const p of [...object.properties].reverse()) {
    if (ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name)) return null
    if (text(p) === name) return p
  }
  return null
}

/** Every text an array could hold, one variant list per element; null when unknown. */
function elements(ctx, node, env, seen) {
  const n = unwrap(node)
  if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
    const method = n.expression.name.text
    if (method === 'filter') return elements(ctx, n.expression.expression, env, seen)
    const fn = n.arguments[0]
    if (method !== 'map' || !fn || !ts.isArrowFunction(fn) || ts.isBlock(fn.body)) return null
    const source = elements(ctx, n.expression.expression, env, seen)
    const param = fn.parameters[0]
    return source?.map((texts) => values(ctx, fn.body, new Map([...env, [param, texts]]), seen)) ?? null
  }
  const array = literalBehind(ctx, n)
  if (!array || !ts.isArrayLiteralExpression(array)) return null
  const out = []
  for (const e of array.elements) {
    if (!ts.isSpreadElement(e)) out.push(values(ctx, e, env, seen))
    else {
      const spread = elements(ctx, e.expression, env, seen)
      if (!spread) return null
      out.push(...spread)
    }
  }
  return out
}

/** Every text an expression can evaluate to; runtime parts are HOLE. `env` maps a parameter to its texts. */
function values(ctx, node, env = new Map(), seen = new Set()) {
  const n = unwrap(node)
  if (ts.isStringLiteralLike(n)) {
    ctx.used?.add(n)
    return [n.text]
  }
  if (ts.isTemplateExpression(n)) {
    ctx.used?.add(n)
    return product([[n.head.text], ...n.templateSpans.flatMap((s) => [values(ctx, s.expression, env, seen), [s.literal.text]])])
  }
  if (ts.isBinaryExpression(n)) {
    if (n.operatorToken.kind === ts.SyntaxKind.PlusToken) return product([values(ctx, n.left, env, seen), values(ctx, n.right, env, seen)])
    if (EITHER.has(n.operatorToken.kind)) return [...values(ctx, n.left, env, seen), ...values(ctx, n.right, env, seen)]
    return [HOLE]
  }
  if (ts.isConditionalExpression(n)) return [...values(ctx, n.whenTrue, env, seen), ...values(ctx, n.whenFalse, env, seen)]
  if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'join') {
    const parts = elements(ctx, n.expression.expression, env, seen)
    if (!parts) return [HOLE]
    const sep = n.arguments[0] ? values(ctx, n.arguments[0], env, seen) : [',']
    return product(parts.flatMap((p, i) => (i ? [sep, p] : [p])))
  }
  if (ts.isPropertyAccessExpression(n)) {
    const object = literalBehind(ctx, n.expression)
    const prop = object && ts.isObjectLiteralExpression(object) && propertyOf(object, n.name.text)
    return prop && ts.isPropertyAssignment(prop) ? values(ctx, prop.initializer, env, seen) : [HOLE]
  }
  if (!ts.isIdentifier(n)) return [HOLE]
  const { decl } = lookup(ctx, n)
  if (!decl) return [HOLE]
  if (env.has(decl)) return env.get(decl)
  if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || seen.has(decl)) return [HOLE]
  const next = new Set([...seen, decl])
  const loop = decl.parent.parent
  if (ts.isForOfStatement(loop)) return elements(ctx, loop.expression, env, next)?.flat() ?? [HOLE]
  const all = assigned(ctx, decl).flatMap((e) => values(ctx, e, env, next))
  if (changed(ctx, decl)) all.push(HOLE)
  return all.length ? all : [HOLE]
}

// --- clients: 'service' | 'login' | 'unknown' --------------------------------

const combine = (list) => (list.includes('login') ? 'login' : list.length && list.every((c) => c === 'service') ? 'service' : 'unknown')

/** A client built by a helper of another file is not trusted as service-role: it takes the marker. */
const here = (result, from, decl) => (result === 'service' && from.getSourceFile() !== decl.getSourceFile() ? 'unknown' : result)

/** The client a key builds. Every branch the expression can take has to be a service-role key to count as one. */
function keyClient(ctx, node, depth = 0) {
  if (!node || depth > 8) return 'unknown'
  const n = unwrap(node)
  if (ts.isIdentifier(n)) {
    const { decl } = lookup(ctx, n)
    const held = decl && ts.isVariableDeclaration(decl) ? assigned(ctx, decl) : []
    if (held.length) return combine(held.map((e) => keyClient(ctx, e, depth + 1)))
  }
  const branches = ts.isConditionalExpression(n) ? [n.whenTrue, n.whenFalse]
    : ts.isBinaryExpression(n) && EITHER.has(n.operatorToken.kind) ? [n.left, n.right] : null
  if (branches) {
    // `?? ''` and `?? undefined` build no client.
    const usable = branches.map(unwrap).filter((e) => !isNothing(e) && !(ts.isStringLiteralLike(e) && !e.text))
    return combine(usable.map((e) => keyClient(ctx, e, depth + 1)))
  }
  // Only `process.env.NAME` / `process.env['NAME']` says by itself which key it is; anything else takes the marker.
  const env = /^process\.env(?:\.(\w+)|\[(['"])(\w+)\2\])$/.exec(n.getText())
  return /ANON|PUBLISHABLE/.test(n.getText()) ? 'login' : /SERVICE_ROLE/.test(env?.[1] ?? env?.[3] ?? '') ? 'service' : 'unknown'
}

function factory(ctx, call) {
  const callee = unwrap(call.expression)
  if (!ts.isIdentifier(callee)) return null
  const { module = '', name, decl } = lookup(ctx, callee)
  if (name === 'createAdminClient' || name === 'createAdminClientAs') {
    if (/supabase\/admin$/.test(module) || !decl || /supabase\/admin\.ts$/.test(fileOf(ctx, decl).rel)) return 'service'
  }
  if (name === 'createClient' && /supabase\/(server|client)$/.test(module)) return 'login'
  if (name === 'createServerClient' || name === 'createBrowserClient') return 'login'
  if (name === 'createClient' && module === '@supabase/supabase-js') return keyClient(ctx, call.arguments[1])
  return null
}

/** The client held by `node`, or by its property / tuple slot `prop`. */
function client(ctx, node, prop = null, depth = 0) {
  if (depth > 8) return 'unknown'
  const n = unwrap(node)
  const next = (expr, p = prop) => client(ctx, expr, p, depth + 1)
  // `ok ? createAdminClient() : null` holds the service-role client or nothing.
  const branches = (list) => combine(list.filter((e) => !isNothing(unwrap(e))).map((e) => next(e)))
  if (ts.isConditionalExpression(n)) return branches([n.whenTrue, n.whenFalse])
  if (ts.isBinaryExpression(n)) return EITHER.has(n.operatorToken.kind) ? branches([n.left, n.right]) : next(n.right)
  if (ts.isCallExpression(n)) {
    if (ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text
      if (method === 'schema') return next(n.expression.expression)
      // `Promise.all([…])` destructured by position.
      if (method === 'all' && typeof prop === 'number' && n.arguments[0] && ts.isArrayLiteralExpression(n.arguments[0])) {
        const item = n.arguments[0].elements[prop]
        return item ? next(item, null) : 'unknown'
      }
      return 'unknown'
    }
    const built = prop === null && factory(ctx, n)
    if (built) return built
    const fn = functionNamed(ctx, n.expression)
    if (!fn) return 'unknown'
    const results = returnsOf(fn)
      .filter((r) => !isNothing(unwrap(r)))
      .filter((r) => {
        const object = unwrap(r)
        return !(typeof prop === 'string' && ts.isObjectLiteralExpression(object) && !object.properties.some((p) => ts.isSpreadAssignment(p) || p.name?.getText() === prop))
      })
      .map((r) => next(r))
    return here(combine(results), n, fn)
  }
  if (ts.isObjectLiteralExpression(n)) {
    const found = typeof prop === 'string' && propertyOf(n, prop)
    if (found && ts.isPropertyAssignment(found)) return next(found.initializer, null)
    if (found && ts.isShorthandPropertyAssignment(found)) return next(found.name, null)
    return 'unknown'
  }
  if (ts.isArrayLiteralExpression(n)) return typeof prop === 'number' && n.elements[prop] ? next(n.elements[prop], null) : 'unknown'
  if (ts.isPropertyAccessExpression(n)) return prop === null ? next(n.expression, n.name.text) : 'unknown'
  if (!ts.isIdentifier(n)) return 'unknown'
  const { decl } = lookup(ctx, n)
  if (!decl) return 'unknown'
  if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) {
    return here(combine(assigned(ctx, decl).map((e) => next(e))), n, decl)
  }
  if (ts.isBindingElement(decl) && ts.isVariableDeclaration(decl.parent.parent) && decl.parent.parent.initializer && prop === null) {
    const slot = ts.isArrayBindingPattern(decl.parent) ? decl.parent.elements.indexOf(decl) : (decl.propertyName ?? decl.name).getText()
    return next(decl.parent.parent.initializer, slot)
  }
  return 'unknown'
}

// ---------------------------------------------------------------------------
// Builder chains
// ---------------------------------------------------------------------------

/** A literal, or a choice between literals: the only way of naming a table that cannot hold anything else at runtime. */
function spelledOut(node) {
  const n = unwrap(node)
  return ts.isConditionalExpression(n) ? spelledOut(n.whenTrue) && spelledOut(n.whenFalse) : ts.isStringLiteralLike(n)
}

/**
 * The tables `.order()` / `.or()` options can point at (`referencedTable` / `foreignTable`; null = the query's own table).
 * Answers null when that is not written out in the call itself.
 */
function referencedTables(ctx, options) {
  const object = options && unwrap(options)
  if (!object || isNothing(object)) return [null]
  if (!ts.isObjectLiteralExpression(object)) return null
  const named = []
  for (const p of object.properties) {
    if (!p.name || ts.isComputedPropertyName(p.name)) return null
    if (!/^(referencedTable|foreignTable)$/.test(ts.isStringLiteralLike(p.name) ? p.name.text : p.name.getText())) continue
    if (!ts.isPropertyAssignment(p) || !spelledOut(p.initializer)) return null
    named.push(...values(ctx, p.initializer))
  }
  return named.length ? named : [null]
}

/**
 * Collect every method called on the builder that starts at `node`, following it through variables, through functions it is
 * passed to and through functions that return it. `lost` = places where it goes out of sight.
 */
function follow(ctx, node, out, seen) {
  let cur = node
  const followName = (decl) => {
    if (!decl || seen.has(decl)) return
    seen.add(decl)
    for (const ref of referencesTo(ctx, decl)) {
      const p = ref.parent
      if (!(ts.isBinaryExpression(p) && p.left === ref)) follow(ctx, ref, out, seen)
    }
  }
  for (;;) {
    const p = cur.parent
    if (isWrapper(p)) cur = p
    else if (ts.isPropertyAccessExpression(p) && p.expression === cur) {
      const call = p.parent
      if (!ts.isCallExpression(call) || call.expression !== p || /^(then|catch|finally)$/.test(p.name.text)) return
      out.ops.push({ method: p.name.text, args: call.arguments })
      cur = call
    } else if (ts.isConditionalExpression(p) && p.condition !== cur) cur = p
    else if (ts.isBinaryExpression(p)) {
      const kind = p.operatorToken.kind
      if (ASSIGNS.has(kind) && p.right === cur && ts.isIdentifier(p.left)) return followName(lookup(ctx, p.left).decl)
      if (!EITHER.has(kind) && !(kind === ts.SyntaxKind.AmpersandAmpersandToken && p.right === cur)) return
      cur = p
    } else if (ts.isVariableDeclaration(p) && p.initializer === cur) {
      if (ts.isIdentifier(p.name)) followName(p)
      return
    } else if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === cur)) {
      return returned(ctx, ts.isArrowFunction(p) ? p : ts.findAncestor(p, ts.isFunctionLike), out, seen)
    } else if (ts.isCallExpression(p) && p.arguments.includes(cur)) {
      const callee = p.expression.getText()
      if (/^Promise\.(resolve|all|allSettled|race)$/.test(callee)) return
      const fn = functionNamed(ctx, p.expression)
      const param = fn?.parameters[p.arguments.indexOf(cur)]
      if (!param || !ts.isIdentifier(param.name)) {
        out.lost.push(`the query is passed to \`${callee.slice(0, 40)}()\`, which this guard cannot read`)
        return
      }
      followName(param)
      // A function that hands the query back keeps the chain going at the call.
      const handsBack = returnsOf(fn).some((r) => {
        let e = unwrap(r)
        while (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) e = unwrap(e.expression.expression)
        const branches = ts.isConditionalExpression(e) ? [unwrap(e.whenTrue), unwrap(e.whenFalse)] : [e]
        return !ts.isAwaitExpression(r) && branches.some((b) => ts.isIdentifier(b) && lookup(ctx, b).decl === param)
      })
      if (!handsBack) return
      cur = p
    } else if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
      out.lost.push('the query is stored in an object, where this guard cannot follow it')
      return
    } else return
  }
}

/** The builder leaves `fn` by return: a named function's callers go on with it; a callback's caller may order by a tiebreak. */
function returned(ctx, fn, out, seen) {
  if (!fn || fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return // an async return is awaited: a result
  const holder = fn.parent
  if (ts.isCallExpression(holder) && holder.arguments.includes(fn)) {
    for (const arg of holder.arguments) {
      const object = ts.isObjectLiteralExpression(arg) && arg.properties.find((p) => p.name?.getText() === 'tiebreak')
      if (object && ts.isPropertyAssignment(object)) out.ops.push({ method: 'order', args: [object.initializer] })
    }
    return
  }
  const decl = ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(holder) ? holder : null
  if (!decl || seen.has(decl)) return
  seen.add(decl)
  const flags = ts.getCombinedModifierFlags(decl)
  if (flags & ts.ModifierFlags.Export) out.lost.push('an exported function returns the query, so its callers can add filters unseen')
  for (const ref of referencesTo(ctx, decl)) {
    if (ts.isCallExpression(ref.parent) && ref.parent.expression === ref) follow(ctx, ref.parent, out, seen)
  }
}

// ---------------------------------------------------------------------------
// One read
// ---------------------------------------------------------------------------

/**
 * @param root table of the `.from()` when it is one of ours, else null
 * @returns {{touches:boolean, bad:Map<string,Set<string>>, unclear:Set<string>, text:string}}
 */
function judge(ctx, root, ops, env) {
  const bad = new Map()
  const unclear = new Set()
  const paths = new Map()
  const embeds = new Set()
  let touches = root !== null
  let text = ''
  const name = (table, column) => {
    if (TABLES[table].open.includes(column) || column === 'count') return
    if (!bad.has(table)) bad.set(table, new Set())
    bad.get(table).add(column)
  }

  const items = (table, list, prefix) => {
    for (const item of list) {
      if ('column' in item) {
        if (!table) continue
        if (item.column === HOLE) unclear.add(`part of the select on ${table} is only known at runtime`)
        else name(table, item.column)
        continue
      }
      const target = targetTable(item.name)
      if (table && item.name.includes(HOLE)) unclear.add(`part of the select on ${table} is only known at runtime`)
      const key = prefix + (item.alias ?? item.name)
      embeds.add(key).add(prefix + item.name)
      if (target) {
        touches = true
        paths.set(key, target)
        paths.set(prefix + item.name, target)
      }
      items(target, item.items, `${key}.`)
    }
  }
  for (const { method, args } of ops) {
    if (method !== 'select') continue
    for (const variant of args[0] ? values(ctx, args[0], env) : ['*']) {
      text += variant
      items(root, parseSelect(variant), '')
    }
  }

  // A column path in a filter or ordering: `col`, `embed.col`, `embed(col)`.
  const filtered = (raw, referenced) => {
    const spelled = raw.replace(/^([\w.]+)\((\w+)\)$/, '$1.$2').replace(/->.*$/, '').replace(/::.*$/, '').trim()
    const full = referenced ? `${referenced}.${spelled}` : spelled
    if (embeds.has(full)) return
    const segments = full.split('.')
    const column = segments.pop()
    const prefix = segments.join('.')
    const table = prefix === '' || prefix === root ? root : paths.get(prefix) ?? targetTable(segments.at(-1))
    if (!table) return
    touches = true
    if (column.includes(HOLE) || !/^\w+$/.test(column)) unclear.add(`a filter or ordering on ${table} names its column at runtime`)
    else name(table, column)
  }

  const pointedAt = (method, options) => {
    const tables = referencedTables(ctx, options)
    if (!tables) unclear.add(`the options of an .${method}() are not written out in the call, so they can point it at another table`)
    return tables ?? [null]
  }

  for (const { method, args } of ops) {
    if (method === 'or' || method === 'and') {
      for (const referenced of pointedAt(method, args[1])) {
        for (const variant of args[0] ? values(ctx, args[0], env) : []) {
          const { columns, hole } = logicColumns(variant)
          for (const c of columns) filtered(c, referenced)
          const table = referenced ? paths.get(referenced) ?? targetTable(referenced) : root
          if (hole && table) unclear.add(`an .${method}() on ${table} builds its column list at runtime`)
        }
      }
    } else if (method === 'match') {
      const object = args[0] && literalBehind(ctx, args[0])
      if (object && ts.isObjectLiteralExpression(object) && !object.properties.some(ts.isSpreadAssignment)) {
        for (const p of object.properties) {
          const key = p.name
          if (ts.isComputedPropertyName(key)) for (const v of values(ctx, key.expression, env)) filtered(v)
          else filtered(ts.isStringLiteralLike(key) ? key.text : key.getText())
        }
      } else if (root) unclear.add(`a .match() on ${root} builds its columns at runtime`)
    } else if (COLUMN_FIRST.has(method) && args[0]) {
      for (const referenced of method === 'order' ? pointedAt(method, args[1]) : [null]) {
        for (const variant of values(ctx, args[0], env)) {
          for (const c of method === 'order' ? splitTopLevel(variant) : [variant]) filtered(c, referenced)
        }
      }
    }
  }
  return { touches, bad, unclear, text }
}

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

const lineAt = (sf, pos) => sf.getLineAndCharacterOfPosition(pos).line

/** Marker-shaped text inside a string or template is not a comment. */
function inString(file, at) {
  let hit = false
  const visit = (n) => {
    if (hit || at < n.pos || at >= n.end) return
    if ((ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) && n.getStart(file.sf) < at) hit = true
    else ts.forEachChild(n, visit)
  }
  ts.forEachChild(file.sf, visit)
  return hit
}

const isFromCall = (n) =>
  ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'from' && n.arguments.length === 1 &&
  !/(^|\.)(Array|Buffer|storage|\w*Array)$/.test(n.expression.expression.getText())

/**
 * @param {Record<string,string>} sources repo-relative path → source text
 * @returns {{violations: Array<{file:string,line:number,table:string,columns:string[],reason:string,why:string}>, reads:number}}
 */
export function scanSources(sources) {
  const ctx = load(sources)
  // Only these files can hold a read, a table name or a select text with an embed.
  const fks = Object.values(TABLES).flatMap((t) => t.fkColumns).join('|')
  const relevant = new RegExp(`\\bfrom\\s*[(<]|${Object.keys(TABLES).join('|')}|(?:${fks})\\s*(?:!\\w+\\s*)*\\(`)
  const scanned = [...ctx.files.values()].filter((f) => relevant.test(f.text))
  const violations = []
  let reads = 0

  const marked = (file, lines) =>
    lines.map((line) => {
      if (line < 1) return null
      const start = file.sf.getLineStarts()[line - 1]
      const text = file.text.slice(start, file.sf.getLineStarts()[line])
      const m = MARKER.exec(text.replace(/\r?\n$/, ''))
      if (!m) return null
      if (inString(file, start + text.indexOf('//'))) return null
      return { kind: m[1], gate: m[2].replace(/^[\s—:-]+/, '') }
    }).find(Boolean)

  const report = (file, line, table, columns, reason, why) => violations.push({ file: file.rel, line: line + 1, table, columns, reason, why })

  const verdict = (file, anchor, root, receiver, result, env) => {
    const { touches, bad, unclear, text } = result
    if (!touches) return
    reads++
    const line = lineAt(file.sf, ts.isPropertyAccessExpression(anchor) ? anchor.name.getStart() : anchor.getStart())
    const found = marked(file, [line, lineAt(file.sf, anchor.getStart())])
    // `open-columns` vouches only for what cannot be read; `service-role` is the marker about the client.
    const vouch = found?.kind === 'open-columns' ? found : null
    const marker = vouch ? null : found
    const needs = bad.size > 0 || unclear.size > 0
    const who = needs || found ? client(ctx, receiver) : null
    const tables = bad.size ? [...bad.keys()] : [root ?? ALL_TABLES]
    const columnsOf = (t) => [...(bad.get(t) ?? [])]
    if (vouch && (!needs || who === 'service') && !env) {
      report(file, line, root ?? ALL_TABLES, [], 'needless-marker', needs ? 'the client is built here as service-role' : 'nothing here is unreadable to the guard')
    } else if (vouch && needs && !bad.size) {
      if (!vouch.gate) for (const t of tables) report(file, line, t, [], 'no-gate', 'the marker gives no reason')
    } else if (needs && who === 'login') {
      for (const t of tables) report(file, line, t, columnsOf(t), 'login-client', [...unclear].join('; ') || "a login's client may not name these: permission denied (42501)")
    } else if (needs && who === 'unknown' && !marker) {
      for (const t of tables) report(file, line, t, columnsOf(t), 'no-marker', [...unclear].join('; ') || 'the client is not built here, so it may be a login\'s')
    } else if (needs && who === 'unknown' && !marker.gate) {
      for (const t of tables) report(file, line, t, columnsOf(t), 'no-gate', 'the marker names no gate')
    } else if (marker && root && (!needs || who === 'service') && !/\bemployees\b/.test(text) && !env) {
      // (An `employees` embed may need the same marker for lint:employee-columns.)
      report(file, line, root, [], 'needless-marker', needs ? 'the client is built here as service-role' : 'this read names only open columns')
    }
  }

  const unclearTable = (file, literal) => {
    reads++
    const line = lineAt(file.sf, literal.getStart())
    const marker = marked(file, [line])
    if (marker?.kind !== 'open-columns') {
      report(file, line, literal.text, [], 'unclear-table', 'the table name is passed as data to a `.from()` this guard cannot resolve')
    } else if (!marker.gate) report(file, line, literal.text, [], 'no-gate', 'the marker gives no reason')
  }

  /** One `.from()` chain (`anchor` is where it is reported). */
  const read = (call, tables, env = null, anchor = null, receiver = null) => {
    const out = { ops: [], lost: [] }
    follow(ctx, call, out, new Set())
    for (const table of tables) {
      const root = isTable(table) ? table : null
      const result = judge(ctx, root, out.ops, env ?? new Map())
      if (root) for (const lost of out.lost) result.unclear.add(lost)
      const at = anchor ?? call.expression
      verdict(fileOf(ctx, at), at, root, receiver ?? call.expression.expression, result, env)
    }
  }

  for (const file of scanned) {
    const literals = []
    const dynamic = []
    const visit = (n) => {
      if (isFromCall(n)) {
        const tables = [...new Set(values(ctx, n.arguments[0]))]
        const known = tables.filter((t) => !t.includes(HOLE))
        // Every chain is judged: another table's select can embed ours.
        read(n, known.length ? known : ['?'])
        if (!known.length) dynamic.push(n)
      }
      if (ts.isStringLiteralLike(n) && isTable(n.text) && !ts.isLiteralTypeNode(n.parent)) literals.push(n)
      ts.forEachChild(n, visit)
    }
    visit(file.sf)

    // A table name handed to a helper (`readByIds(client, 'profiles', cols)`), or kept as data.
    for (const literal of literals) {
      const p = literal.parent
      if (ts.isCallExpression(p) && p.arguments.includes(literal)) {
        if (isFromCall(p)) continue
        const fn = functionNamed(ctx, p.expression)
        const param = fn?.parameters[p.arguments.indexOf(literal)]
        if (!param) {
          if (dynamic.length) unclearTable(file, literal)
          continue
        }
        const env = new Map()
        fn.parameters.forEach((parameter, i) => {
          if (p.arguments[i]) env.set(parameter, values(ctx, p.arguments[i]))
        })
        for (const ref of referencesTo(ctx, param)) {
          const from = ref.parent
          if (isFromCall(from) && from.arguments[0] === ref) {
            // The client the helper reads with: its own, or the argument passed for it.
            const receiver = unwrap(from.expression.expression)
            const passed = ts.isIdentifier(receiver) ? p.arguments[fn.parameters.indexOf(lookup(ctx, receiver).decl)] : null
            read(from, [literal.text], env, p, passed ?? from.expression.expression)
          }
        }
        continue
      }
      const asData = ts.isPropertyAssignment(p) && /^(table|tableName|relation|from)$/i.test(p.name.getText()) &&
        !p.parent.properties.some((q) => /^(schema|event)$/.test(q.name?.getText() ?? ''))
      const held = !ctx.used.has(literal) && (ts.isArrayLiteralExpression(p) || ts.isPropertyAssignment(p) || ts.isVariableDeclaration(p))
      if (asData || (held && dynamic.length && !/^resourceType$/.test(p.name?.getText() ?? ''))) unclearTable(file, literal)
    }
  }

  // An embed written in a string that no chain above was seen to use (a select constant handed to a helper).
  for (const file of scanned) {
    const visit = (n) => {
      if ((ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) && !ctx.used.has(n) && /\w\s*(?:!\w+\s*)*\(/.test(n.getText())) {
        const texts = values(ctx, n)
        const spelled = texts.every((t) => splitTopLevel(t).every((part) => /^[\w\u0000.:!>\s*-]+(\([\s\S]*\))?$/.test(part) && !/^\w+\s+\w/.test(part)))
        if (spelled) {
          const result = judge(ctx, null, [{ method: 'select', args: [n] }], new Map())
          if (result.touches) {
            reads++
            const line = lineAt(file.sf, n.getStart())
            if (result.bad.size && marked(file, [line])?.kind !== 'service-role') {
              for (const [table, columns] of result.bad) report(file, line, table, [...columns], 'loose-embed', 'this embed is not tied to a query the guard can see, so its client is unknown')
            }
          }
        }
        return
      }
      ts.forEachChild(n, visit)
    }
    visit(file.sf)
  }

  const unique = new Map(violations.map((v) => [`${v.file}|${v.line}|${v.table}|${v.reason}|${v.columns}`, v]))
  return { violations: [...unique.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line), reads }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function appSources(root) {
  const out = {}
  const add = (rel) => {
    if (SOURCE_EXT.test(rel) && !NOT_APP_CODE.test(rel)) out[rel] = fs.readFileSync(path.join(root, rel), 'utf8')
  }
  const walk = (dir) => {
    if (!fs.existsSync(path.join(root, dir))) return
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`
      if (!entry.isDirectory()) add(rel)
      else if (!SKIP_DIRS.has(entry.name)) walk(rel)
    }
  }
  ROOT_DIRS.forEach(walk)
  for (const name of fs.readdirSync(root)) if (ROOT_FILE.test(name)) add(name)
  return out
}

const HOW_TO_FIX = `
How to clear these:
  login-client     Select only open columns, or move the whole query (filters and ordering too) to createAdminClient(),
                   built after the screen's own gate.
  no-marker        Check EVERY caller passes the service-role client, then write on the line directly above the read:
                   // pii-read: service-role — <which gate>
  needless-marker  Remove the marker.
  runtime text     Where only open columns can be meant, write on the line directly above the read:
                   // pii-read: open-columns — <why>
  loose-embed      Put the select text in the query that uses it, or mark it as above.
  unclear-table    Name the table in the .from() call.
  A column that logins should read is added to TABLES in scripts/check-private-column-reads.mjs, in the same PR as its grant.
`

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const sources = appSources(root)
  const { violations, reads } = scanSources(sources)
  const summary = `private column reads guard: ${violations.length} violation(s); ${reads} read(s) of ${Object.keys(TABLES).join(' / ')} looked at in ${Object.keys(sources).length} files`
  if (!violations.length) {
    console.log(summary)
    return
  }
  console.error(`${summary}\n`)
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}  ${v.table} [${v.columns.join(', ')}]  ${v.reason}: ${v.why}`)
  }
  console.error(HOW_TO_FIX)
  process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
