// scripts/lib/admin-tier-matchers.mjs
//
// Text rules for the admin-tier RLS ratchet (docs/rls/README.md). "Legacy" means the text checks the
// quoted literal 'admin' without the tier. The only tier-aware literal shape is an overlap (&&) with an
// array that holds all three tier roles; the target shape is (SELECT public.is_admin_tier()). Every
// `'admin' = ANY (…)` is legacy, including the OR'd triplet three prod policies use (owner 2026-10-09:
// one rule, no special shape; B4 rewrites them). A multi-element `@>` such as ARRAY['admin','supervisor']
// stays legacy, because it can never be rewritten mechanically. Shared by the repo lint
// (scripts/check-rls-admin-tier.mjs) and the catalog audit (scripts/audit-rls-admin-tier.mjs), so
// migration text and deparsed pg_policies text are judged by one rule.

export const TIER_ROLES = ['admin', 'super_admin', 'department_manager']
// Longest first, so is_admin_tier / is_admin_or_supervisor are never read as is_admin.
export const CALLER_HELPERS = ['is_admin_or_supervisor', 'is_admin_tier', 'is_admin']
export const LINT_BASELINE = '20261012200000'

// Single-quoted strings and double-quoted identifiers are copied through untouched (a doubled '' or ""
// closes and reopens, so escapes need no special case). Dollar-quoted bodies are NOT tracked on purpose:
// the scanners above this (DO bodies, function bodies) need comments stripped INSIDE them.
export function stripSqlComments(sql) {
  let out = ''
  let i = 0
  let quote = null
  while (i < sql.length) {
    const c = sql[i]
    if (quote) {
      out += c
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === "'" || c === '"') { quote = c; out += c; i++; continue }
    if (c === '-' && sql[i + 1] === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue }
    if (c === '/' && sql[i + 1] === '*') { const end = sql.indexOf('*/', i + 2); i = end === -1 ? sql.length : end + 2; continue }
    out += c
    i++
  }
  return out
}

// Splits `content` on commas that sit outside quotes and outside (), []. `quote` is the quote
// character that protects a comma: ' for ARRAY[…] elements, " for '{…}' literal elements.
function splitTopLevel(content, quote) {
  const parts = []
  let cur = ''
  let inQuote = false
  let depth = 0
  for (const c of content) {
    if (c === quote) inQuote = !inQuote
    else if (!inQuote && (c === '(' || c === '[')) depth++
    else if (!inQuote && (c === ')' || c === ']')) depth = Math.max(0, depth - 1)
    if (c === ',' && !inQuote && depth === 0) { parts.push(cur); cur = ''; continue }
    cur += c
  }
  parts.push(cur)
  return parts
}

// The role names an ARRAY[…] body holds, or null when any element is not a plain quoted literal (a
// column, a function call, a concatenation: membership cannot be established, so the caller treats the
// array as NOT tier-aware). Case-sensitive on purpose: stored roles are lower-case, so 'SUPER_ADMIN' is
// not the tier role. An optional trailing ::text / ::character varying / ::varchar cast is dropped. A
// doubled '' (the array sits inside an EXECUTE string) is read as a single quote; a genuinely empty or
// escaped element then fails the plain-literal test, which is the safe direction.
function arrayElements(body) {
  const norm = body.replace(/''/g, "'")
  const out = []
  for (const raw of splitTopLevel(norm, "'")) {
    const el = raw.trim().replace(/\s*::\s*(?:text|character\s+varying|varchar)\s*$/i, '')
    const m = /^'([^']*)'$/.exec(el)
    if (!m) return null
    out.push(m[1])
  }
  return out
}

// Same for a '{a,b,c}' array literal: elements may be double-quoted (a quoted comma is part of the name).
function literalElements(body) {
  const out = []
  for (const raw of splitTopLevel(body, '"')) {
    const el = raw.trim()
    const quoted = /^"([^"\\]*)"$/.exec(el)
    if (quoted) { out.push(quoted[1]); continue }
    if (el === '' || /["\\{}]/.test(el)) return null
    out.push(el)
  }
  return out
}

// Every role check that names 'admin' is judged ON ITS OWN (one tier-aware atom never exempts another):
//   array:          roles && ARRAY['admin','super_admin','department_manager']   tier-aware only with && and all three
//                   as EXACT, case-sensitive, plain-literal elements (an expression element => not tier-aware)
//   array-literal:  roles && '{admin,super_admin,department_manager}'::text[]     same rule
//   any:            'admin' = ANY (roles): always legacy, whatever else the predicate ORs in
//   scalar:         any other 'admin' literal (role = 'admin', …): always legacy
// @> with all three roles is legacy: it requires EVERY role, not membership. Doubled quotes (''admin'')
// inside EXECUTE strings are read the same way.
export function adminAtoms(text) {
  const t = text ?? ''
  const atoms = []
  const covered = []
  const opsAround = (start, end) => {
    const before = t.slice(0, start).replace(/[\s(]+$/, '')
    const after = t.slice(end).replace(/^(?:\s*::\s*text\s*\[\s*\]|\s*\))*/i, '').trimStart()
    return [before.slice(-2), after.slice(0, 2)]
  }
  // `names` is the parsed element list (null = some element is not a plain literal). The 'admin' gate is
  // a loose, case-insensitive word test on the raw text, so anything that even looks like it names the
  // role is judged; tier-awareness itself needs the EXACT elements.
  const judgeSet = (raw, names, start, end, kind) => {
    if (!/(^|[^a-z_])admin([^a-z_]|$)/i.test(raw.replace(/['"]/g, ' '))) return
    const all = names !== null && TIER_ROLES.every((role) => names.includes(role))
    atoms.push({ kind, tierAware: all && opsAround(start, end).includes('&&'), snippet: t.slice(start, end) })
    covered.push([start, end])
  }
  for (const m of t.matchAll(/ARRAY\s*\[([^\]]*)\]/gi)) judgeSet(m[1], arrayElements(m[1]), m.index, m.index + m[0].length, 'array')
  for (const m of t.matchAll(/''?\{([^}']*)\}''?/g)) judgeSet(m[1].replace(/,/g, ' '), literalElements(m[1]), m.index, m.index + m[0].length, 'array-literal')
  for (const m of t.matchAll(/''?admin''?(?:\s*::\s*text)?\s*=\s*ANY\b/gi)) {
    atoms.push({ kind: 'any', tierAware: false, snippet: m[0] })
    covered.push([m.index, m.index + m[0].length])
  }
  for (const m of t.matchAll(/'admin'/g)) {
    if (!covered.some(([a, b]) => m.index >= a && m.index < b)) {
      atoms.push({ kind: 'scalar', tierAware: false, snippet: t.slice(Math.max(0, m.index - 24), m.index + 7) })
    }
  }
  return atoms
}
export const adminLiteralIsLegacy = (text) => adminAtoms(text).some((a) => !a.tierAware)

const CALL = /(?:\b([a-z_][a-z0-9_]*)\s*\.\s*)?\b([a-z_][a-z0-9_]*)\s*\(/gi

export function calledFunctionNames(text) {
  const names = new Set()
  for (const m of (text ?? '').matchAll(CALL)) names.add(m[2].toLowerCase())
  return names
}

export function legacyFunctionNames(bodies) {
  const legacy = new Set()
  for (const [name, body] of bodies) if (adminLiteralIsLegacy(stripSqlComments(body))) legacy.add(name)
  let grew = true
  while (grew) {
    grew = false
    for (const [name, body] of bodies) {
      if (legacy.has(name)) continue
      for (const called of calledFunctionNames(stripSqlComments(body))) {
        if (called !== name && legacy.has(called)) { legacy.add(name); grew = true; break }
      }
    }
  }
  return legacy
}

export function unwrappedHelperCalls(text) {
  const out = []
  const re = new RegExp(`\\b(?:public\\s*\\.\\s*)?(${CALLER_HELPERS.join('|')})\\s*\\(\\s*\\)`, 'gi')
  for (const m of (text ?? '').matchAll(re)) {
    const before = text.slice(0, m.index)
    // Wrapped = the call sits in the select-list of a (SELECT …) initplan, directly or as the first argument of
    // wrapper calls: (SELECT is_admin_tier()), (SELECT coalesce(public.is_admin_tier(), false)). A WHERE or a later
    // argument is not the initplan's value, so it still reports.
    if (!/\(\s*SELECT\s+(?:(?:[a-z_][a-z0-9_]*\s*\.\s*)?[a-z_][a-z0-9_]*\s*\(\s*)*$/i.test(before)) out.push(m[1].toLowerCase())
  }
  return out
}

// Legacy reasons for ONE predicate (USING or WITH CHECK). Wrapping is reported separately
// (unwrappedHelperCalls), so a baseline exemption for a legacy identity can never hide a bare call.
export function classifyPredicate(text, legacyFns) {
  const t = stripSqlComments(text ?? '')
  const reasons = []
  for (const a of adminAtoms(t)) {
    if (!a.tierAware) reasons.push(`checks 'admin' without the tier (${a.kind}: ${a.snippet.trim()}); use (SELECT public.is_admin_tier())`)
  }
  for (const fn of calledFunctionNames(t)) {
    if (legacyFns.has(fn)) reasons.push(`calls ${fn}(), whose body checks 'admin' without the tier`)
  }
  return reasons
}

export function extractPolicyStatements(sql) {
  const s = stripSqlComments(sql)
  const out = []
  const re = /\b(?:CREATE|ALTER)\s+POLICY\s+("(?:[^"]|"")+"|\S+)\s+ON\s+(\S+)([\s\S]*?)(?:;|$)/gi
  for (const m of s.matchAll(re)) {
    const cut = m[0].search(/\bWITH\s+CHECK\b/i)
    out.push({
      name: m[1].replace(/^"|"$/g, '').replace(/""/g, '"'),
      table: m[2],
      text: m[0],
      using: cut === -1 ? m[0] : m[0].slice(0, cut),
      check: cut === -1 ? '' : m[0].slice(cut),
    })
  }
  return out
}

export function extractFunctionDefinitions(sql) {
  const s = stripSqlComments(sql)
  const out = []
  const re = /\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:("?[a-z_][a-z0-9_]*"?)\s*\.\s*)?("?[a-z_][a-z0-9_]*"?)\s*\(([^;]*?)(?:\bAS\s+(?:(\$(?:[a-z_][a-z0-9_]*)?\$)([\s\S]*?)\4|'((?:[^']|'')*)')|\bBEGIN\s+ATOMIC\b([\s\S]*?);\s*END\b)/gi
  for (const m of s.matchAll(re)) {
    out.push({
      schema: (m[1] ?? 'public').replace(/"/g, '').toLowerCase(),
      name: m[2].replace(/"/g, '').toLowerCase(),
      body: m[5] ?? m[7] ?? (m[6] ?? '').replace(/''/g, "'"),
    })
  }
  return out
}

export function parseOptOuts(sql) {
  const objects = new Set()
  const problems = []
  for (const m of sql.matchAll(/--\s*admin-tier-ok:\s*(.*)$/gm)) {
    const [obj, ...why] = m[1].split(' — ')
    const reason = why.join(' — ').trim()
    const name = obj.trim().replace(/^"|"$/g, '')
    if (!name || !reason) problems.push(`opt-out "${m[0].trim()}" needs "<object> — <reason>": a reason is mandatory`)
    else objects.add(name)
  }
  return { objects, problems }
}
