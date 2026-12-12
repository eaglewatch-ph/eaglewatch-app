#!/usr/bin/env node
// scripts/check-rls-admin-tier.mjs — `npm run lint:rls-admin-tier`
//
// The admin-tier ratchet, repo side. In every migration at or after LINT_BASELINE (PR 1 of the
// admin-tier RLS rewrite) it fails:
//   • a CREATE/ALTER POLICY that checks the 'admin' literal without the tier,
//   • a policy calling a function whose LATEST definition in the whole history checks 'admin' without
//     the tier (transitive: a wrapper of a legacy function is legacy),
//   • a policy calling is_admin_tier()/is_admin()/is_admin_or_supervisor() outside (SELECT …),
//   • a new function whose body checks 'admin' without the tier, or calls a legacy function.
// Policies inside DO bodies and EXECUTE strings are scanned too. Opt out in place with
// `-- admin-tier-ok: <policy or function name> — <why>` (reason mandatory).
// What it cannot see: policies a migration builds at REPLAY time from the live catalog (the
// 20260509140000 generator). For those, the catalog audit (scripts/audit-rls-admin-tier.mjs) and the
// policy snapshot (docs/rls/) are the guards. See docs/rls/README.md.
import fs from 'node:fs'
import path from 'node:path'
import {
  LINT_BASELINE, stripSqlComments, adminLiteralIsLegacy, calledFunctionNames, legacyFunctionNames,
  classifyPredicate, unwrappedHelperCalls, extractPolicyStatements, extractFunctionDefinitions, parseOptOuts,
} from './lib/admin-tier-matchers.mjs'

const dirArg = process.argv.indexOf('--dir')
if (dirArg > -1 && !process.argv[dirArg + 1]) {
  console.error('usage: node scripts/check-rls-admin-tier.mjs [--dir <migrations folder>]')
  process.exit(2)
}
const DIR = dirArg > -1 ? process.argv[dirArg + 1] : path.join(process.cwd(), 'supabase', 'migrations')
// Index EVERY migration (000_bootstrap…, 001_foundation… define handle_new_user and other functions that
// are never redefined later), in replay order; only the ≥ LINT_BASELINE ones are scanned.
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()

const bodies = new Map() // latest definition wins: replay order
const scanned = []
for (const file of files) {
  const sql = fs.readFileSync(path.join(DIR, file), 'utf8')
  const defs = extractFunctionDefinitions(sql).filter((d) => d.schema === 'public')
  for (const d of defs) bodies.set(d.name, d.body)
  if (/^\d{14}_/.test(file) && file.slice(0, 14) >= LINT_BASELINE) scanned.push({ file, sql, defs })
}

// Blindness floor: the index must hold the history, and it must know is_admin.
const problems = []
if (bodies.size < 100 || !bodies.has('is_admin')) {
  problems.push(`function index looks blind (${bodies.size} functions, is_admin ${bodies.has('is_admin') ? 'found' : 'missing'})`)
}
const legacy = legacyFunctionNames(bodies)

for (const { file, sql, defs } of scanned) {
  const { objects: optedOut, problems: optProblems } = parseOptOuts(sql)
  for (const p of optProblems) problems.push(`${file}: ${p}`)
  for (const pol of extractPolicyStatements(sql)) {
    // Wrapping has no opt-out: a bare helper call is a 20x per-row cost, never a judgement call.
    for (const fn of unwrappedHelperCalls(pol.text)) problems.push(`${file}: policy "${pol.name}" on ${pol.table} calls ${fn}() outside (SELECT …) (206 ms vs 9 ms measured)`)
    if (optedOut.has(pol.name)) continue
    for (const [part, text] of [['USING', pol.using], ['WITH CHECK', pol.check]]) {
      for (const reason of classifyPredicate(text, legacy)) problems.push(`${file}: policy "${pol.name}" on ${pol.table} ${part} ${reason}`)
    }
  }
  for (const d of defs) {
    if (optedOut.has(d.name)) continue
    const body = stripSqlComments(d.body)
    if (adminLiteralIsLegacy(body)) problems.push(`${file}: function ${d.name}() checks the 'admin' literal without the tier (use has_admin_tier_role(roles) or is_admin_tier())`)
    for (const called of calledFunctionNames(body)) {
      if (called !== d.name && legacy.has(called)) problems.push(`${file}: function ${d.name}() calls ${called}(), whose body checks 'admin' without the tier`)
    }
  }
}

if (problems.length > 0) {
  console.error('check-rls-admin-tier: FAIL\n')
  for (const p of problems) console.error(`  • ${p}`)
  console.error(`\n${problems.length} problem(s). Gate on (SELECT public.is_admin_tier()); see docs/rls/README.md.`)
  process.exit(1)
}
console.log(`check-rls-admin-tier: OK (${scanned.length} files scanned, ${bodies.size} functions indexed)`)
