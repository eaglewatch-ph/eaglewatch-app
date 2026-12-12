// scripts/lib/rls-active-gate-matchers.mjs
//
// Text rules for the active-account ratchet (docs/rls/README.md, "Active-account gate lint"). Since #2116 every database ROLE GATE must
// also require an ACTIVE account (profiles.status = 'active'): a deactivated or pending account that still holds a role passes no gate.
// This module classifies two kinds of text with ONE rule:
//   • a policy's USING / WITH CHECK expression (the deparsed text in docs/rls/policies.snapshot.json), each part on its own;
//   • the body of a function (its LATEST definition in supabase/migrations).
//
// ROLE GATE   = the text reads the roles column and tests it (`roles @> / && / <@ / ANY (…) / unnest(…)` or a role literal beside it),
//               or it calls a function that is itself a role gate (is_admin_tier, is_admin, is_admin_or_supervisor,
//               is_sa_supervisor_or_admin, has_admin_tier_role, get_my_roles, is_inspection_supervisor, …: the set is seeded below and
//               CLOSED over the repo's functions, so a wrapper of a gate is a gate).
// ACTIVE CHECK = is_active_user(), `status = 'active'` (the column `status`, `<alias>.status` or the variable `v_status`; `review_status` /
//               `v_new_status` do not count), or: EVERY gate in the text is a call to a role-gate function whose own body carries an active check (the
//               helpers that now require active: is_admin_tier, is_admin, is_admin_or_supervisor, is_sa_supervisor_or_admin).
//               An active-aware helper call covers only itself: `is_admin_tier() OR <raw roles test>` is still a hit, because the raw
//               branch grants without the helper's active check. A raw roles read or a non-active gate (has_admin_tier_role(text[]) is
//               pure, no profiles read) needs a DIRECT is_active_user() / `status = 'active'` in the same text.
//               Function bodies only (#2702), two more spellings, each narrower than the line above: (a) the body's first statement is the whole
//               statement `PERFORM <helper>(…);` (no FROM / WHERE) and that helper's own first IF is `IF … NOT is_active_user() … THEN RAISE EXCEPTION`
//               (a raising helper: one whole top-level OR operand is the test, no AND, no loop or CASE statement before the IF, no EXCEPTION WHEN
//               handler; a helper that returns false, or a PERFORM that is not the first statement, does not cover); (c) a roles read that only picks an
//               audit label — `CASE WHEN EXISTS (SELECT 1 FROM profiles p WHERE p.id = … AND '<role>' = ANY (p.roles)) THEN '<role>' … ELSE '<role>' END`
//               as a VALUE inside an INSERT INTO audit_log — is not a role gate at all. An inline `<status var> IS DISTINCT FROM 'active'` refusal is
//               NOT read (#2702 owner decision): a text lint cannot prove the variable is the caller's row, read before the write, on every path.
// A text that is a role gate with no active check is a HIT. Hits that existed when the lint landed live in docs/rls/active-gate-baseline.json
// (ratchet: it may only shrink). Opt out a function in place with `-- active-gate-ok: <name> — <why>` in its migration (reason mandatory).
//
// Known blind spots (same family as the admin-tier lint): ANY `status = 'active'` (or is_active_user()) anywhere in a text counts as its
// active check, even when it constrains some other table, another branch of an OR or a different row than the one whose roles are read
// (e.g. `e.status = 'active' AND roles @> …`): the lint cannot prove WHICH account the comparison is about, so such a text passes and a
// reviewer must still read it; policies a migration builds at replay time from the live catalog are covered by
// the policy snapshot, not by the function scan; functions created inside DO bodies / EXECUTE strings are not indexed; a gate hidden
// behind dynamic SQL is invisible. The policy side reads the replay snapshot, so it sees the catalog as it really is.
import { stripSqlComments } from './admin-tier-matchers.mjs'

// Role literals that can appear in profiles.roles (types/auth.ts ROLE_VALUES + the retired ones).
export const ROLE_LITERALS = ['admin', 'super_admin', 'department_manager', 'supervisor', 'sa', 'guard', 'discipline_officer']
// Functions that gate on roles, whether or not the repo defines them (so a body we cannot parse still counts as a gate).
export const SEED_GATE_FUNCTIONS = [
  'is_admin_tier', 'is_admin', 'is_admin_or_supervisor', 'is_sa_supervisor_or_admin',
  'has_admin_tier_role', 'get_my_roles', 'is_inspection_supervisor',
]

const ROLE_LITERAL_RE = new RegExp(`'(?:${ROLE_LITERALS.join('|')})'`)

/** Copies the text but empties every single-quoted string ('admin' -> ''), so words inside strings never match as identifiers. */
export function blankStrings(text) {
  return String(text).replace(/'(?:[^']|'')*'/g, "''")
}

/** Names of the functions a text calls (`public.name(` and `name(`), lower-cased; strings are blanked first. */
export function calledNames(text) {
  const out = new Set()
  for (const m of blankStrings(text).matchAll(/(?<![\w.])(?:[a-z_][a-z0-9_]*\s*\.\s*)?([a-z_][a-z0-9_]*)\s*\(/gi)) out.add(m[1].toLowerCase())
  return out
}

/** The text reads roles and tests them (not merely returns the column). */
export function readsRolesAsGate(text) {
  const bare = blankStrings(text)
  if (!/\broles\b/i.test(bare)) return false
  return /@>|&&|<@/.test(bare) || /\bANY\s*\(/i.test(bare) || /\bunnest\s*\(/i.test(bare) || ROLE_LITERAL_RE.test(text)
}

/**
 * `status = 'active'` in any spelling (bare or alias-qualified `status`, the plpgsql variable `v_status` that holds a profile's status,
 * ::text cast, parentheses, <>, IS DISTINCT FROM) or `status IN ('active')`. The identifier must be exactly `status` or `v_status`:
 * `review_status`, `v_new_status` and the like are other columns/variables and do not count.
 */
export function hasStatusActive(text) {
  return /\b(?:v_)?status\b\s*(?:::\s*\w+\s*)?\)?\s*(?:=|<>|!=|IS\s+(?:NOT\s+)?DISTINCT\s+FROM)\s*'active'/i.test(text)
    || /\b(?:v_)?status\b\s+(?:NOT\s+)?IN\s*\(\s*'active'\s*\)/i.test(text)
}

export const callsIsActiveUser = (text) => /\bis_active_user\s*\(/i.test(text)

// ---------------------------------------------------------------------------------------------------------------------------------------
// #2702: refusal forms for FUNCTION bodies (see the header). Every rule fails closed: a spelling it cannot read leaves the function a hit.
// ---------------------------------------------------------------------------------------------------------------------------------------
const IDENT = '[a-z_][a-z0-9_]*'
const ROLE_LABEL_CASE_RE = new RegExp(
  `(?<=[,(]\\s*)CASE(?:\\s+WHEN\\s+EXISTS\\s*\\(\\s*SELECT\\s+1\\s+FROM\\s+(?:public\\s*\\.\\s*)?profiles\\s+(${IDENT})\\s+WHERE\\s+\\1\\.id\\s*=\\s*(?:${IDENT}|\\(\\s*SELECT\\s+auth\\.uid\\(\\s*\\)(?:\\s+AS\\s+${IDENT})?\\s*\\)|auth\\.uid\\(\\s*\\))\\s+AND\\s+'[a-z_]+'\\s*=\\s*ANY\\s*\\(\\s*\\1\\.roles\\s*\\)\\s*\\)\\s+THEN\\s+'[a-z_]+')+\\s+ELSE\\s+'[a-z_]+'\\s+END(?=\\s*[,)])`, 'gi')

/**
 * Blanks the roles reads that only choose an audit label: the CASE shape in ROLE_LABEL_CASE_RE, and only as a value of an
 * `INSERT INTO [public.]audit_log …;` (preceded by `,` / `(` and followed by `,` / `)`, so a CASE used as a WHERE / comparison operand stays).
 * Everything else in the text is left for the normal rules, so a real roles gate beside the label is still seen.
 */
export function stripAuditRoleLabels(text) {
  return String(text).replace(/\bINSERT\s+INTO\s+(?:public\s*\.\s*)?audit_log\b[^;]*/gi, (stmt) => stmt.replace(ROLE_LABEL_CASE_RE, (m, _alias, off, whole) => (isInsertValue(whole.slice(0, off)) ? "'audit_label'" : m)))
}

/** Is the position right after `prefix` a VALUE of the insert (VALUES list or SELECT list), not inside a WHERE / HAVING / JOIN / ON / FROM … condition? */
function isInsertValue(prefix) {
  let t = blankStrings(prefix)
  for (let prev = null; prev !== t;) { prev = t; t = t.replace(/\([^()]*\)/g, ' GRP ') } // closed groups (a sub-select in the list) are skipped; open ones stay
  return /\b(?:VALUES|SELECT)\b/i.test(t) && !/\b(?:WHERE|HAVING|JOIN|ON|FROM|USING|GROUP|ORDER|LIMIT|RETURNING|CONFLICT)\b/i.test(t)
}

/** Strings -> blank, is_active_user() -> ACTIVEFN, then every parenthesised group -> GRP. */
function topLevel(cond) {
  let t = blankStrings(cond)
  t = t.replace(/\(\s*(?:SELECT\s+)?(?:public\s*\.\s*)?is_active_user\s*\(\s*\)\s*\)/gi, ' ACTIVEFN ')
       .replace(/(?:public\s*\.\s*)?is_active_user\s*\(\s*\)/gi, ' ACTIVEFN ')
  for (let prev = null; prev !== t;) { prev = t; t = t.replace(/\([^()]*\)/g, ' GRP ') }
  return t
}

/** Is an IF or LOOP block still open at `pos`? (counts IF / END IF and LOOP / END LOOP in the string-blanked prefix; ELSIF is not an IF token) */
function insideOpenBlock(body, pos) {
  const prefix = blankStrings(body.slice(0, pos))
  const open = (kw) => {
    const closes = (prefix.match(new RegExp(`\\bEND\\s+${kw}\\b`, 'gi')) ?? []).length
    const opens = (prefix.replace(new RegExp(`\\bEND\\s+${kw}\\b`, 'gi'), '').match(new RegExp(`\\b${kw}\\b`, 'gi')) ?? []).length
    return opens - closes
  }
  return open('IF') > 0 || open('LOOP') > 0
}

/** The `IF <cond> THEN RAISE EXCEPTION` statements: [{ cond, at }] (ELSIF and conditions spanning a `;` are not seen). */
function raisingIfs(body) {
  const out = []
  for (const m of body.matchAll(/\bIF\b((?:(?!\bTHEN\b)[^;])*?)\bTHEN\s+RAISE\s+EXCEPTION\b/gi)) out.push({ cond: m[1], at: m.index })
  return out
}

/**
 * Does this IF condition refuse whenever the account is inactive? Top-level OR chain only: no AND, and ONE WHOLE OR operand is
 * `NOT is_active_user()` (so `NOT NOT is_active_user()` and `NOT is_active_user() = p_flag` are not refusals).
 */
function condRefusesInactive(cond) {
  const t = topLevel(cond)
  if (/\bAND\b/i.test(t)) return false
  return t.split(/\bOR\b/i).some((o) => /^NOT\s+ACTIVEFN$/i.test(o.trim().replace(/\s+/g, ' ')))
}

/** Rule (a), the helper side: the helper's FIRST IF refuses inactive accounts with RAISE EXCEPTION, and nothing in it can swallow the raise. */
function raisesForInactive(body) {
  if (/\bEXCEPTION\s+WHEN\b/i.test(body)) return false
  const first = /\bIF\b/i.exec(body)
  if (!first) return false
  // The IF must run on every call: not inside a loop (a loop over an empty set never reaches it) nor after a CASE statement.
  if (insideOpenBlock(body, first.index)) return false
  if (/\bEND\s+CASE\b/i.test(body) && /\bCASE\b/i.test(body.slice(0, first.index))) return false
  const ifs = raisingIfs(body).filter((r) => r.at === first.index)
  return ifs.length === 1 && condRefusesInactive(ifs[0].cond)
}

/** Rule (a), the caller side: the name of the helper in `BEGIN PERFORM [public.]helper(<balanced args>);` as the whole first statement of the body, else null. */
function firstStatementPerform(rawBody) {
  const body = blankStrings(rawBody)
  const begin = /\bBEGIN\b/i.exec(body)
  if (!begin) return null
  const re = new RegExp(`\\bBEGIN\\s+PERFORM\\s+(?:public\\s*\\.\\s*)?(${IDENT})\\s*\\(`, 'iy')
  re.lastIndex = begin.index
  const m = re.exec(body)
  if (!m) return null
  let depth = 1
  let i = re.lastIndex
  for (; i < body.length && depth > 0; i++) {
    if (body[i] === '(') depth++
    else if (body[i] === ')') depth--
  }
  // Nothing may follow the closing paren but the semicolon: `PERFORM h(x) FROM … WHERE …` may run the helper zero times.
  return depth === 0 && /^\s*;/.test(body.slice(i)) ? m[1].toLowerCase() : null
}

/** Function names (any arity) whose EVERY definition in the index raises for an inactive account (rule (a), helper side). */
export function raisingHelperNames(index) {
  const verdict = new Map()
  for (const d of index.values()) verdict.set(d.name, (verdict.get(d.name) ?? true) && raisesForInactive(d.body))
  return new Set([...verdict].filter(([, ok]) => ok).map(([n]) => n))
}

/** Rule (a) for one function body. `raising` = raisingHelperNames(index). */
export function functionRefusesInactive(body, raising, selfName = null) {
  if (/\bEXCEPTION\s+WHEN\b/i.test(body)) return false
  const helper = firstStatementPerform(body)
  return helper !== null && helper !== selfName && raising.has(helper)
}

/** The latest definition of every function: Map of `name/arity` -> { name, arity, body, file, optedOut }. */
export function newFunctionIndex() { return new Map() }

function argCount(sqlFromOpenParen) {
  // sqlFromOpenParen starts right AFTER the "(" that opens the argument list; returns the arity and nothing else.
  let depth = 1
  let commas = 0
  let any = false
  for (const c of sqlFromOpenParen) {
    if (c === '(') depth++
    else if (c === ')') { depth--; if (depth === 0) break }
    else if (c === ',' && depth === 1) commas++
    if (depth >= 1 && !/\s/.test(c) && c !== ')') any = true
  }
  return any ? commas + 1 : 0
}

/** Every `CREATE [OR REPLACE] FUNCTION [schema.]name(args) … AS $tag$ body $tag$` in one migration, comments stripped. */
export function extractFunctions(sql) {
  const s = stripSqlComments(sql)
  const out = []
  const re = /\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:("?[a-z_][a-z0-9_]*"?)\s*\.\s*)?("?[a-z_][a-z0-9_]*"?)\s*\(([^;]*?)(?:\bAS\s+(?:(\$(?:[a-z_][a-z0-9_]*)?\$)([\s\S]*?)\4|'((?:[^']|'')*)')|\bBEGIN\s+ATOMIC\b([\s\S]*?);\s*END\b)/gi
  for (const m of s.matchAll(re)) {
    out.push({
      schema: (m[1] ?? 'public').replace(/"/g, '').toLowerCase(),
      name: m[2].replace(/"/g, '').toLowerCase(),
      arity: argCount(m[3]),
      body: m[5] ?? m[7] ?? (m[6] ?? '').replace(/''/g, "'"),
      pos: m.index,
    })
  }
  return out
}

/** `DROP FUNCTION [IF EXISTS] [schema.]name(args)[, …]` -> [{ schema, name, arity }]. */
export function extractDroppedFunctions(sql) {
  return droppedFunctionsAt(sql).map(({ pos, ...d }) => d)
}

/** Same as extractDroppedFunctions, each with the source position of its DROP statement (to order it against the CREATEs). */
function droppedFunctionsAt(sql) {
  const s = stripSqlComments(sql)
  const out = []
  for (const stmt of s.matchAll(/\bDROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?([^;]*)/gi)) {
    for (const m of stmt[1].matchAll(/(?:("?[a-z_][a-z0-9_]*"?)\s*\.\s*)?("?[a-z_][a-z0-9_]*"?)\s*\(([^()]*)\)/gi)) {
      out.push({ schema: (m[1] ?? 'public').replace(/"/g, '').toLowerCase(), name: m[2].replace(/"/g, '').toLowerCase(), arity: argCount(`${m[3]})`), pos: stmt.index })
    }
  }
  return out
}

/** `-- active-gate-ok: <function> — <why>` opt-outs in one migration file. */
export function parseActiveGateOptOuts(sql) {
  const objects = new Set()
  const problems = []
  for (const m of sql.matchAll(/--\s*active-gate-ok:\s*(.*)$/gm)) {
    const [obj, ...why] = m[1].split(' — ')
    const reason = why.join(' — ').trim()
    const name = obj.trim().replace(/^"|"$/g, '').toLowerCase()
    if (!name || !reason) problems.push(`opt-out "${m[0].trim()}" needs "<function> — <reason>": a reason is mandatory`)
    else objects.add(name)
  }
  return { objects, problems }
}

/**
 * Adds one migration (in replay order) to the index: a later definition replaces an earlier one, a DROP removes it. Inside one file the
 * CREATEs and DROPs are applied in SOURCE order (by position), so DROP-then-CREATE keeps the function and CREATE-then-DROP removes it.
 */
export function indexMigration(index, file, sql) {
  const { objects: optedOut } = parseActiveGateOptOuts(sql)
  const events = [
    ...extractFunctions(sql).map((d) => ({ kind: 'create', d })),
    ...droppedFunctionsAt(sql).map((d) => ({ kind: 'drop', d })),
  ].sort((a, b) => a.d.pos - b.d.pos)
  for (const { kind, d } of events) {
    if (d.schema !== 'public') continue
    const key = `${d.name}/${d.arity}`
    if (kind === 'create') index.set(key, { name: d.name, arity: d.arity, body: d.body, file, optedOut: optedOut.has(d.name) })
    else index.delete(key)
  }
}

/**
 * Closes the gate / active sets over the index. Returns { gate:Set<name>, active:Set<name> } (names, any arity):
 *   gate   = seeds + functions whose body is a role gate, or that call a gate function
 *   active = gate functions whose body has an active check (directly, or by calling an active gate function)
 */
export function closeSets(index) {
  const defs = [...index.values()]
  const gate = new Set(SEED_GATE_FUNCTIONS)
  const active = new Set()
  const directActive = (d) => hasStatusActive(d.body) || callsIsActiveUser(d.body)
  // Phase 1: the gate set, to a fixpoint (it only grows).
  for (let changed = true; changed;) {
    changed = false
    for (const d of defs) {
      if (gate.has(d.name)) continue
      const callsGate = [...calledNames(d.body)].some((c) => c !== d.name && gate.has(c))
      if (readsRolesAsGate(stripAuditRoleLabels(d.body)) || callsGate) { gate.add(d.name); changed = true }
    }
  }
  // Phase 2, over the FINAL gate set: a gate function is active when its body carries a direct active check, or when it reads no raw
  // roles and EVERY gate it calls is itself active (an active helper never covers a raw roles read or a non-active gate beside it).
  // Computed after phase 1 so a gate discovered late cannot leave an earlier "active" verdict standing.
  for (let changed = true; changed;) {
    changed = false
    for (const d of defs) {
      if (!gate.has(d.name) || active.has(d.name)) continue
      if (directActive(d) || helpersCoverGates(stripAuditRoleLabels(d.body), { gate, active }, d.name)) { active.add(d.name); changed = true }
    }
  }
  return { gate, active, raising: raisingHelperNames(index) }
}

/** No raw roles read, at least one gate call, and every gate called (other than `selfName`) is active-aware. */
function helpersCoverGates(text, { gate, active }, selfName = null) {
  if (readsRolesAsGate(text)) return false
  const gateCalls = [...calledNames(text)].filter((c) => c !== selfName && gate.has(c))
  return gateCalls.length > 0 && gateCalls.every((c) => active.has(c))
}

/** Is this text (policy expression or function body) a role gate, and does it carry an active check? */
export function classifyText(rawText, { gate, active, raising = new Set() }, selfName = null) {
  const text = stripAuditRoleLabels(rawText)
  const calls = [...calledNames(text)].filter((c) => c !== selfName)
  const isGate = readsRolesAsGate(text) || calls.some((c) => gate.has(c))
  const hasActive = hasStatusActive(text) || callsIsActiveUser(text) || helpersCoverGates(text, { gate, active }, selfName)
    || (selfName !== null && functionRefusesInactive(rawText, raising, selfName))
  return { isGate, hasActive }
}

/** The hits of the policy snapshot: one per (policy, part) that is a role gate with no active check. */
export function policyHits(policies, sets) {
  const hits = []
  for (const p of policies) {
    for (const [part, text] of [['using', p.using], ['check', p.check]]) {
      if (!text) continue
      const { isGate, hasActive } = classifyText(text, sets)
      if (isGate && !hasActive) hits.push({ schema: p.schema, table: p.table, name: p.name, cmd: p.cmd, part })
    }
  }
  return hits
}

/** The hits among the indexed functions: a role gate with no active check, minus the opted-out ones. */
export function functionHits(index, sets) {
  const hits = []
  for (const d of index.values()) {
    if (d.optedOut) continue
    const { isGate, hasActive } = classifyText(d.body, sets, d.name)
    if (isGate && !hasActive) hits.push({ schema: 'public', name: d.name, arity: d.arity, file: d.file })
  }
  return hits
}

export const policyKey = (h) => `${h.schema}|${h.table}|${h.name}|${h.cmd}|${h.part}`
export const functionKey = (h) => `${h.schema}.${h.name}/${h.arity}`
// A function baseline entry is pinned to the migration that holds its reviewed (latest) definition: a later CREATE OR REPLACE moves the
// hit to another file, so it no longer matches (R4-B1) and must be fixed or opted out in place.
export const functionBaselineKey = (h) => `${functionKey(h)}@${h.file}`

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
export const sortPolicyHits = (hits) => [...hits].sort((a, b) => cmp(policyKey(a), policyKey(b)))
export const sortFunctionHits = (hits) => [...hits].sort((a, b) => cmp(functionKey(a), functionKey(b)))

/**
 * The ratchet: current hits against the baseline. `added` = a hit the baseline does not list (new gap: fix it, or for a function opt out
 * in place with a reason); `stale` = a baseline entry that is no longer a hit (the baseline must shrink in the same PR).
 */
export function ratchet(current, baseline, keyOf) {
  const base = new Set(baseline.map(keyOf))
  const now = new Set(current.map(keyOf))
  return {
    added: current.filter((h) => !base.has(keyOf(h))),
    stale: baseline.filter((h) => !now.has(keyOf(h))),
  }
}
