#!/usr/bin/env node
// scripts/check-status-write-call-sites.mjs  —  `npm run lint:status-write-sites`
//
// #2648 (K3): the status-change record stamps a status / store change 'deployment_editor' or 'system' only when the writer is a Deployment editor or "the system" (no JWT, or
// the service key itself). That is sound only while NO service-role path writes an employee's status or store on behalf of a restricted user. The DB side is kept true by the
// pgTAP catalog sets (the status / store writer functions, the ones service_role may EXECUTE, the claim-setting functions). This is the APP side: every call site in app/ and lib/
// of a catalog status / store writer RPC, and every `.from('employees')` update / upsert with a `status` or `detachment_id` key (or an argument it cannot read), whatever client
// it runs on (created here, injected, or returned by a helper), must be listed in scripts/status-write-call-sites.json as
//     { file, writer, count, class: 'user-client' | 'verified-system', why }
// A new, moved or duplicated site (the count differs) fails; so does a listed site that no longer exists. 'user-client' is a REVIEWED claim ("the signed-in user's client, so the
// stamp is that user"), not machine-proven: this guard proves only that the set is unchanged. Owner scripts are not scanned.
//
// Parsed with the TypeScript compiler API (like check-use-server-exports.mjs), so a comment or a string never matches.
// Anti-blindness: every run self-tests the matcher on fixtures (an injected client's update, a helper-returned client's update, a catalog RPC, decoys that must NOT match), and
// fails with exit 2 if fewer files than FLOORS were scanned or the listed AWOL sweep / cron route entries are missing.
// Exit 0 clean, 1 findings, 2 the guard itself is broken / blind.
//
// Usage: node scripts/check-status-write-call-sites.mjs [--print]    (--print lists the sites found, as JSON, for updating the allowlist)
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

export const WRITER_RPCS = new Set([
  'gm_file_movement', 'gm_commit_transition', 'gm_review_movement', 'gm_commit_revert_checked', 'gm_revert_movement', 'gm_cancel_loan_safely', 'gm_return_borrowed', 'gm_revert_request_restoring_guard',
  'gm_file_movement', 'gm_commit_transition', 'gm_review_movement', 'gm_commit_revert_checked', 'gm_cancel_loan_safely', 'gm_return_borrowed', 'gm_revert_request_restoring_guard', 'gm_revert_request_bound',
  'gm_restore_guard_after_request_revert', 'bulk_apply_guard_movement', 'bulk_undo_guard_movement', 'bulk_undo_guard_movement_rows', 'hr_apply_employee_posting',
  'materialize_one_request', 'cron_materialize_due_requests', 'cron_return_due_borrowed', 'apply_awol_unverified', 'revert_awol_unverified', '_reseed_employees_run', 'merge_detachment',
])
const STATUS_KEYS = new Set(['status', 'detachment_id'])
export const FLOORS = { files: 3000 }
const SEARCH_DIRS = ['app', 'lib', 'components', 'hooks']
const SOURCE_FILE = /\.[cm]?[jt]sx?$/
const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/
const ALLOWLIST = 'scripts/status-write-call-sites.json'
// entries the guard itself relies on being present (the two verified-system classes): a deleted entry must not silently pass
const REQUIRED_ENTRIES = [/awol-sweep\.ts$/, /guard-requests-materialize\/route\.ts$/]

// every call site in one source text: [{ writer, line }]
export function findSites(text, fileName = 'x.ts') {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, /\.[cm]?tsx$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const out = []
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const strArg = (n) => (n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null)
  // does the receiver chain of a call hold `.from('employees')`?
  const fromEmployees = (expr) => {
    let e = expr
    while (e) {
      if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
        if (e.expression.name.text === 'from' && strArg(e.arguments[0]) === 'employees') return true
        e = e.expression.expression
      } else if (ts.isPropertyAccessExpression(e) || ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e) || ts.isAsExpression(e)) {
        e = e.expression
      } else if (ts.isAwaitExpression(e)) {
        e = e.expression
      } else break
    }
    return false
  }
  const readable = (arg) => {
    // a literal object: only its keys matter; anything else (a variable, a spread) cannot be read, so it counts
    if (!arg) return { hit: false }
    if (!ts.isObjectLiteralExpression(arg)) return { hit: true }
    for (const p of arg.properties) {
      if (ts.isSpreadAssignment(p)) return { hit: true }
      const k = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null
      if (k === null || STATUS_KEYS.has(k)) return { hit: true }
    }
    return { hit: false }
  }
  const visit = (n) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const m = n.expression.name.text
      if ((m === 'update' || m === 'upsert') && fromEmployees(n.expression.expression)) {
        // an upsert array: every element counts (any hit, a spread or a non-literal element is unreadable)
        const args = m === 'upsert' && n.arguments[0] && ts.isArrayLiteralExpression(n.arguments[0]) ? [...n.arguments[0].elements] : [n.arguments[0]]
        if (args.some((a) => readable(a).hit)) out.push({ writer: `employees.${m}`, line: lineOf(n) })
      }
    }
    // a `.from('employees')` whose result is not consumed by a chained call (`const from = sb.from('employees')`, handed to a helper): the update on the saved reference cannot be followed
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'from' && strArg(n.arguments[0]) === 'employees') {
      let up = n
      while (up.parent && (ts.isParenthesizedExpression(up.parent) || ts.isAsExpression(up.parent) || ts.isNonNullExpression(up.parent) || ts.isAwaitExpression(up.parent))) up = up.parent
      if (!(up.parent && ts.isPropertyAccessExpression(up.parent) && up.parent.expression === up)) out.push({ writer: 'employees.ref', line: lineOf(n) })
    }
    // a catalog writer's name as a string anywhere (`.rpc('x')`, but also a `commitRpc: 'x'` handed to a helper that calls `.rpc(name)`): comments never match
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && WRITER_RPCS.has(n.text)) out.push({ writer: n.text, line: lineOf(n) })
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

const FIXTURE_HITS = [
  ["async function h(client) { await client.from('employees').update({ status: 'on_duty' }).eq('id', 1) }", ['employees.update']],                         // an injected client
  ["const c = getClient(); await c.from('employees').upsert([{ id: 1, detachment_id: null }])", ['employees.upsert']],                            // a helper-returned client
  ["await sb.rpc('hr_apply_employee_posting', { p_employee_id: 1 })", ['hr_apply_employee_posting']],                                              // a catalog RPC
  ["run({ commitRpc: 'gm_cancel_loan_safely' })", ['gm_cancel_loan_safely']],                                                                      // the name handed to a helper
  ["await sb.from('employees').update(patch).eq('id', 1)", ['employees.update']],                                                                  // an argument it cannot read
  ["await sb.from('employees').update({ ...patch, full_name: 'x' })", ['employees.update']],                                                       // a spread
  ["const from = sb.from('employees'); await from.update({ status: 'on_duty' }).eq('id', 1)", ['employees.ref']],                                  // R1-B4: a saved table reference
  ["await sb.from('employees').upsert([{ id: 1, full_name: 'x' }, { id: 2, status: 'on_duty' }])", ['employees.upsert']],                          // R1-F2: a hit past the first element
  ["await sb.from('employees').upsert([{ id: 1, full_name: 'x' }, ...rows])", ['employees.upsert']],                                               // R1-F2: a spread element
]
const FIXTURE_DECOYS = [
  "await sb.from('employees').update({ full_name: 'x' }).eq('id', 1)",                                                                             // another column
  "await sb.from('guard_requests').update({ status: 'approved' })",                                                                                // another table
  "await sb.rpc('some_other_rpc', {})",
  "await sb.from('employees').upsert([{ id: 1, full_name: 'x' }, { id: 2, full_name: 'y' }])",                                                     // every element readable, none names a status key
  "const q = (sb.from('employees') as any).select('id').eq('id', 1)",                                                              // a wrapped but consumed table reference
  "// await sb.rpc('gm_file_movement', {}) and .from('employees').update({ status: 1 })\nconst s = \"sb.rpc('gm_file_movement')\"",              // a comment and a string
]

function selfTest() {
  const bad = []
  for (const [src, want] of FIXTURE_HITS) {
    const got = findSites(src).map((s) => s.writer)
    if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`fixture ${JSON.stringify(src)}: found ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`)
  }
  for (const src of FIXTURE_DECOYS) {
    const got = findSites(src)
    if (got.length) bad.push(`decoy ${JSON.stringify(src)} must not match, found ${JSON.stringify(got)}`)
  }
  // the comparison itself must be able to fail: a new site, a duplicated site and a vanished entry are each a problem; an exact match is none
  const ent = { file: 'a.ts', writer: 'employees.update', count: 1, class: 'user-client', why: 'x' }
  if (compare([], [ent]).length !== 1) bad.push('a listed site that vanished must be reported')
  if (compare([{ file: 'a.ts', writer: 'employees.update' }], []).length !== 1) bad.push('a new site must be reported')
  if (compare([{ file: 'a.ts', writer: 'employees.update' }, { file: 'a.ts', writer: 'employees.update' }], [ent]).length !== 1) bad.push('a duplicated site must be reported')
  if (compare([{ file: 'a.ts', writer: 'employees.update' }], [ent]).length !== 0) bad.push('an exact match must pass')
  // R2-B2: a saved table reference can never be allowlisted (a later write through the binding would stay invisible): an `employees.ref` entry is refused even when the count matches
  const refEnt = { file: 'a.ts', writer: 'employees.ref', count: 1, class: 'user-client', why: 'x' }
  if (compare([{ file: 'a.ts', writer: 'employees.ref' }], [refEnt]).length < 1) bad.push('an employees.ref allowlist entry must be refused')
  return bad
}

// the findings of a scan against an allowlist: [{ file, writer, found, listed }] where the counts differ
export function compare(found, allow) {
  const key = (e) => `${e.file}\u0000${e.writer}`
  const counts = new Map()
  for (const s of found) counts.set(key(s), (counts.get(key(s)) ?? 0) + 1)
  const listed = new Map(allow.map((e) => [key(e), e]))
  const problems = []
  for (const [k, n] of counts) {
    const e = listed.get(k)
    const [file, writer] = k.split('\u0000')
    if (!e) problems.push(`${file}: ${writer} is not in ${ALLOWLIST} (a new or moved status / store write site: review it and add { file, writer, count: ${n}, class, why })`)
    else if (e.count !== n) problems.push(`${file}: ${writer} found ${n} time(s), ${ALLOWLIST} says ${e.count}`)
  }
  for (const [k, e] of listed) if (!counts.has(k)) problems.push(`${e.file}: ${e.writer} is listed in ${ALLOWLIST} but no longer exists there (remove or re-point the entry)`)
  for (const e of allow) if (e.writer === 'employees.ref') problems.push(`${e.file}: ${e.writer} cannot be listed in ${ALLOWLIST}: a saved \`.from('employees')\` reference hides what is later called on it, so use a direct chain`)
  for (const e of allow) if (!['user-client', 'verified-system'].includes(e.class) || !String(e.why ?? '').trim()) problems.push(`${e.file}: ${e.writer} needs a class (user-client | verified-system) and a why`)
  return problems
}

function main(argv) {
  const bad = selfTest()
  if (bad.length) { console.error(`lint:status-write-sites: the matcher is broken:\n  ${bad.join('\n  ')}`); return 2 }
  const files = execFileSync('git', ['ls-files', ...SEARCH_DIRS], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter((f) => SOURCE_FILE.test(f) && !TEST_FILE.test(f))
  if (files.length < FLOORS.files) { console.error(`lint:status-write-sites: only ${files.length} files scanned (floor ${FLOORS.files}): the guard is blind`); return 2 }
  const found = []
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    if (!/gm_|_unverified|hr_apply|bulk_|materialize|return_due|_reseed|merge_detachment|['"]employees['"]/.test(text)) continue
    for (const s of findSites(text, f)) found.push({ file: f, writer: s.writer, line: s.line })
  }
  if (argv.includes('--print')) {
    const counts = new Map()
    for (const s of found) counts.set(`${s.file}\u0000${s.writer}`, (counts.get(`${s.file}\u0000${s.writer}`) ?? 0) + 1)
    console.log(JSON.stringify([...counts].map(([k, count]) => { const [file, writer] = k.split('\u0000'); return { file, writer, count } }), null, 2))
    return 0
  }
  const allow = JSON.parse(readFileSync(ALLOWLIST, 'utf8'))
  for (const re of REQUIRED_ENTRIES) {
    if (!allow.some((e) => re.test(e.file) && e.class === 'verified-system')) { console.error(`lint:status-write-sites: ${ALLOWLIST} has no verified-system entry for ${re}: the guard is blind to it`); return 2 }
  }
  const problems = compare(found, allow)
  if (problems.length) { console.error(`lint:status-write-sites: ${problems.length} problem(s):\n  ${problems.join('\n  ')}`); return 1 }
  console.log(`lint:status-write-sites: ${found.length} site(s) in ${new Set(found.map((s) => s.file)).size} file(s), all listed (${files.length} files scanned)`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
